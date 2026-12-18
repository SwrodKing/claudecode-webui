// Telegram Bot API 适配器（非 MTProto，官方 HTTPS Bot API）。
//
// 与钉钉 / 飞书 / QQ 最大的不同：**没有长连接**。收消息靠 getUpdates 长轮询——
// 我们发一个挂住的 HTTPS 请求，服务端有消息或等到 timeout（25 秒）才回。对
// supervisor 来说它仍然是「Run 阻塞到断开」那一条契约，只是断开换成了网络错误。
//
// 为什么用长轮询而不是 Webhook：NAS 部署没有稳定的公网 HTTPS 入口（webhook 只认
// 443/80/88/8443 且要有效证书），而长轮询是**纯出站**，与内置搜索 / MCP 探测走
// 同一条代理链路（见 proxy.go）。两种方式互斥——设了 webhook 就不能轮询，反之亦然。
//
// 协议要点：
//   - 所有请求都是 `POST https://api.telegram.org/bot<token>/<method>`，JSON 进出；
//   - 响应信封 `{ok, result, error_code, description, parameters:{retry_after}}`，
//     **HTTP 200 之外也可能是 ok:false**，一律按 error_code 判；
//   - 凭据是一整串 `<bot_id>:<secret>`，界面只填一个「Bot Token」，后端拆成
//     AppID（bot id）+ Secret（后半段），见 normalizeTelegramToken；
//   - 长轮询的 offset 是 `update_id + 1`，只在内存里记：Telegram 只保留 24 小时
//     更新，重启后重放的那一批由 Store.MarkSeen（同样 24 小时）挡住，不会重复投递。
package bot

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// telegramBaseURL 是 API 根地址（测试可以覆盖成 httptest 的地址）。
var telegramBaseURL = "https://api.telegram.org"

// tgPollTimeout 是长轮询挂起的秒数。Telegram 允许 1-50；取 25 是为了让「代理半死」
// 能被 35 秒的 ResponseHeaderTimeout 兜住（50 的话两者会打架）。
const tgPollTimeout = 25

// telegramMaxText 是单条消息的长度上限（按 UTF-16 code unit 算，超过整条拒收）。
const telegramMaxText = 4096

// telegramHTTP 发普通请求（发消息 / 取文件 / getMe）。
var telegramHTTP = &http.Client{Timeout: 30 * time.Second, Transport: proxyTransport()}

// telegramPoll 专用于长轮询：整体超时要比 tgPollTimeout 宽，否则每次都在服务端
// 回包前被客户端掐断，表现成「每 30 秒断一次」。
var telegramPoll = &http.Client{Timeout: 40 * time.Second, Transport: proxyTransport()}

type telegramAdapter struct{}

func init() { registerAdapter(PlatformTelegram, telegramAdapter{}) }

// ---------- 凭据 ----------

// telegramToken 拼出 API 用的完整 token。
//
// 界面上只有一个「Bot Token」输入框（用户从 @BotFather 拿到的是整串
// `123456:ABC-DEF…`），Store 在保存时把它拆成 AppID（数字部分，用于卡片展示与
// 唯一性检查）与 Secret（后半段）。这里拼回去。
func telegramToken(b Bot) string {
	if b.AppID != "" && b.Secret != "" {
		return b.AppID + ":" + b.Secret
	}
	if strings.Contains(b.Secret, ":") {
		return b.Secret
	}
	return ""
}

// splitTelegramToken 把整串 token 拆成 bot id 与密钥。
func splitTelegramToken(s string) (id, secret string, ok bool) {
	s = strings.TrimSpace(s)
	i := strings.IndexByte(s, ':')
	if i <= 0 || i == len(s)-1 {
		return "", "", false
	}
	id, secret = s[:i], s[i+1:]
	for _, r := range id {
		if r < '0' || r > '9' {
			return "", "", false
		}
	}
	return id, secret, true
}

// normalizeTelegramToken 在保存前把整串 token 拆成 AppID + Secret。
//
// 无论新建还是修改都先试一次：用户在编辑框里重新粘了一整串 token 时，Secret 里
// 会同时带前缀，不拆的话拼出来的 token 变成 `123456:123456:ABC…`，平台一律 401。
func normalizeTelegramToken(b *Bot) {
	if b.Platform != PlatformTelegram {
		return
	}
	if id, sec, ok := splitTelegramToken(b.Secret); ok {
		b.AppID, b.Secret = id, sec
	}
}

// ---------- 协议结构 ----------

// tgUpdate 是一条更新。**至多只有一个载荷字段非空**（Telegram 的约定）。
type tgUpdate struct {
	UpdateID      int64            `json:"update_id"`
	Message       *tgMessage       `json:"message"`
	CallbackQuery *tgCallbackQuery `json:"callback_query"`
}

type tgUser struct {
	ID        int64  `json:"id"`
	IsBot     bool   `json:"is_bot"`
	FirstName string `json:"first_name"`
	LastName  string `json:"last_name"`
	Username  string `json:"username"`
}

type tgChat struct {
	ID    int64  `json:"id"`
	Type  string `json:"type"` // private / group / supergroup / channel
	Title string `json:"title"`
	// FirstName / LastName 是单聊里对方的昵称（群聊没有）。
	FirstName string `json:"first_name"`
	LastName  string `json:"last_name"`
}

type tgPhotoSize struct {
	FileID   string `json:"file_id"`
	FileSize int    `json:"file_size"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
}

type tgDocument struct {
	FileID   string `json:"file_id"`
	FileName string `json:"file_name"`
	MimeType string `json:"mime_type"`
	FileSize int    `json:"file_size"`
}

// tgMessage 是一条消息（只解我们用得到的字段）。
//
// 不支持的载荷（贴纸 / 语音 / 视频 / 位置…）用空结构占位：**只要知道「有这么一个
// 字段」就够了**——正文与媒体都空时，它是那条消息唯一的内容，必须折成一句人话，
// 否则整条被当成「没有内容」丢掉（「发了贴纸机器人一声不吭」就是这么来的）。
type tgMessage struct {
	MessageID int64         `json:"message_id"`
	From      *tgUser       `json:"from"`
	Chat      tgChat        `json:"chat"`
	Date      int64         `json:"date"`
	Text      string        `json:"text"`
	Caption   string        `json:"caption"`
	Photo     []tgPhotoSize `json:"photo"`
	Document  *tgDocument   `json:"document"`
	// ReplyTo 是被回复的那条消息（判断「回复机器人」与后续引用上下文用）。
	ReplyTo *tgMessage `json:"reply_to_message"`
	// ThreadID 是 Telegram 话题（forum topic）里的主题 id。
	ThreadID int64 `json:"message_thread_id"`

	Sticker   json.RawMessage `json:"sticker"`
	Voice     json.RawMessage `json:"voice"`
	Video     json.RawMessage `json:"video"`
	VideoNote json.RawMessage `json:"video_note"`
	Audio     json.RawMessage `json:"audio"`
	Animation json.RawMessage `json:"animation"`
	Location  json.RawMessage `json:"location"`
	Contact   json.RawMessage `json:"contact"`
	Poll      json.RawMessage `json:"poll"`
}

type tgCallbackQuery struct {
	ID      string     `json:"id"`
	From    *tgUser    `json:"from"`
	Message *tgMessage `json:"message"`
	Data    string     `json:"data"`
}

// tgAPIError 是 Bot API 的 `{ok:false}` 响应。
type tgAPIError struct {
	Code        int
	Description string
	// RetryAfter 只在 429 时有（秒）。
	RetryAfter int
}

func (e *tgAPIError) Error() string {
	return fmt.Sprintf("bot/telegram: %s（error_code=%d）", e.Description, e.Code)
}

// tgEnvelope 是所有响应的通用信封。
type tgEnvelope struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
	Parameters  struct {
		RetryAfter int `json:"retry_after"`
	} `json:"parameters"`
}

// ---------- HTTP ----------

// telegramCall 发一个 Bot API 请求。
//
// 走 `doRetry`（见 retry.go）：请求还没写出时的传输失败自动重试，已写出的不重发
// ——三家平台都没有幂等键，重发可能让同一条消息出现两次。
//
// **429（rate limit）单独重试**：被限流意味着这条请求没有被受理（平台没收到、
// 没发出去），等 `retry_after` 秒后重发是安全的——不会造成重复消息。Telegram
// 单聊约 1 msg/s，`supervisor.sendReply` 会把长回答切段连发，很容易撞上。
// 最多试 telegramRetryAttempts 次；再失败就把 429 交回去（轮询循环另有等待逻辑）。
func telegramCall(ctx context.Context, client *http.Client, token, method string, in any, out any) error {
	var lastErr error
	for attempt := 1; attempt <= telegramRetryAttempts; attempt++ {
		err := telegramCallOnce(ctx, client, token, method, in, out)
		if err == nil {
			return nil
		}
		lastErr = err
		var ae *tgAPIError
		if !errors.As(err, &ae) || ae.Code != 429 || attempt == telegramRetryAttempts {
			return err
		}
		wait := time.Duration(ae.RetryAfter) * time.Second
		if wait <= 0 {
			wait = time.Second
		}
		// 上限 60 秒：调用方的 ctx（sendReply 是 60 秒）会被 sleepCtx 打断，
		// 但别让一个超大的 retry_after 把整条回复链路挂死。
		if wait > 60*time.Second {
			wait = 60 * time.Second
		}
		if !sleepCtx(ctx, wait) {
			return ctx.Err()
		}
	}
	return lastErr
}

// telegramRetryAttempts 是一次调用最多试几次（含首次）。与 doRetry 的 3 一致。
const telegramRetryAttempts = 3

func telegramCallOnce(ctx context.Context, client *http.Client, token, method string, in any, out any) error {
	var raw []byte
	if in != nil {
		var err error
		if raw, err = json.Marshal(in); err != nil {
			return err
		}
	}
	url := telegramBaseURL + "/bot" + token + "/" + method
	resp, err := doRetry(ctx, client, func(ctx context.Context) (*http.Request, error) {
		var rdr io.Reader
		if raw != nil {
			rdr = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, rdr)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/telegram: %s: %w", method, scrubTelegramToken(err, token))
	}
	defer resp.Body.Close()
	return telegramReadResult(resp, token, method, out)
}

// telegramReadResult 解析一次 API 响应信封（JSON 调用与 multipart 上传共用）。
func telegramReadResult(resp *http.Response, token, method string, out any) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var env tgEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		// 非 JSON 响应（代理返回的 HTML 错误页之类）：带上状态码与截断的正文，
		// 否则排障时只看到「解析失败」。
		return withAuth(fmt.Errorf("bot/telegram: %s 响应无法解析（%s）: %s", method, resp.Status, truncate(scrubToken(string(body), token), 200)), resp.StatusCode)
	}
	if !env.OK {
		code := env.ErrorCode
		if code == 0 {
			code = resp.StatusCode
		}
		ae := &tgAPIError{Code: code, Description: firstNonEmpty(env.Description, "平台返回错误"), RetryAfter: env.Parameters.RetryAfter}
		if code == 401 || code == 403 {
			return fmt.Errorf("%w: %w", ErrAuth, ae)
		}
		return ae
	}
	if out != nil && len(env.Result) > 0 {
		if err := json.Unmarshal(env.Result, out); err != nil {
			return fmt.Errorf("bot/telegram: 解析 %s 响应: %w", method, err)
		}
	}
	return nil
}

// telegramMultipartCall 发一次 multipart/form-data 请求（媒体上传用）。
// 429 的等待与重试策略与 telegramCall 一致；body 在内存里，每次重试重建 reader。
func telegramMultipartCall(ctx context.Context, client *http.Client, token, method, contentType string, body []byte, out any) error {
	url := telegramBaseURL + "/bot" + token + "/" + method
	var lastErr error
	for attempt := 1; attempt <= telegramRetryAttempts; attempt++ {
		err := func() error {
			resp, err := doRetry(ctx, client, func(ctx context.Context) (*http.Request, error) {
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
				if err != nil {
					return nil, err
				}
				req.Header.Set("Content-Type", contentType)
				return req, nil
			})
			if err != nil {
				return fmt.Errorf("bot/telegram: %s: %w", method, scrubTelegramToken(err, token))
			}
			defer resp.Body.Close()
			return telegramReadResult(resp, token, method, out)
		}()
		if err == nil {
			return nil
		}
		lastErr = err
		var ae *tgAPIError
		if !errors.As(err, &ae) || ae.Code != 429 || attempt == telegramRetryAttempts {
			return err
		}
		wait := time.Duration(ae.RetryAfter) * time.Second
		if wait <= 0 {
			wait = time.Second
		}
		if wait > 60*time.Second {
			wait = 60 * time.Second
		}
		if !sleepCtx(ctx, wait) {
			return ctx.Err()
		}
	}
	return lastErr
}

// scrubTelegramToken 从错误里抹掉 Bot Token。
//
// **token 就写在 URL 里**（`https://api.telegram.org/bot<token>/getMe`），而
// `*url.Error` 的 Error() 会把整个 URL 带出来；这个错误会进 `LastError` 并被
// BOT 页原样显示（实测截图里能看到整串 `bot<id>:<secret>`）。按「密钥绝不回传
// 浏览器」那条规矩（见 public.go 的包注释），出站错误在离开适配器之前就要洗掉。
func scrubTelegramToken(err error, token string) error {
	if err == nil || token == "" {
		return err
	}
	// 保留错误链（errors.Is/As 仍要能认出 ErrAuth 与 *url.Error）。
	msg := strings.ReplaceAll(err.Error(), token, "***")
	if msg == err.Error() {
		return err
	}
	return scrubError{msg: msg, err: err}
}

// scrubError 是「文本被洗过、但错误链保留」的包装。
type scrubError struct {
	msg string
	err error
}

func (e scrubError) Error() string { return e.msg }
func (e scrubError) Unwrap() error { return e.err }

// scrubToken 是给字符串用的同一件事（响应正文里偶尔也会回显 URL）。
func scrubToken(s, token string) string {
	if token == "" {
		return s
	}
	return strings.ReplaceAll(s, token, "***")
}

// ---------- 长轮询 ----------

func (a telegramAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, nil, onState)
}

// RunWithActions 是带卡片按钮回调的版本（见 ActionAdapter）。
func (a telegramAdapter) RunWithActions(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, onAction, onState)
}

func (telegramAdapter) run(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	token := telegramToken(b)
	if token == "" {
		return noCredentials(PlatformTelegram)
	}
	onState(StateConnecting, "")
	// 先 getMe：token 不对时这里就回 401，比让 getUpdates 一直转圈好查得多，
	// 而且**顺手拿到机器人自己的 username**——群里要按它剥掉 `@botname`。
	var me tgUser
	if err := telegramCall(ctx, telegramHTTP, token, "getMe", nil, &me); err != nil {
		return err
	}
	onState(StateOnline, "")

	offset := int64(0)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		ups, err := telegramGetUpdates(ctx, token, offset)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// 429 不是故障：平台要我们等一会儿（retry_after 秒）。等完接着轮询，
			// 别把它变成一次「断开重连」——那会把状态条在界面上闪一下。
			var ae *tgAPIError
			if errors.As(err, &ae) && ae.Code == 429 {
				if !sleepCtx(ctx, time.Duration(max(ae.RetryAfter, 1))*time.Second) {
					return ctx.Err()
				}
				continue
			}
			return err
		}
		for i := range ups {
			u := ups[i]
			// **offset 要在分派之前推进**：解不出来的更新同样要确认掉，否则每次
			// 轮询都会把它重新拉回来，卡住后面所有消息。
			if u.UpdateID >= offset {
				offset = u.UpdateID + 1
			}
			if u.CallbackQuery != nil {
				telegramDispatchCallback(ctx, b, token, u.CallbackQuery, onAction)
				continue
			}
			if u.Message == nil {
				continue
			}
			if u.Message.From != nil && u.Message.From.IsBot {
				continue
			}
			in, ok := telegramInboundOf(b.ID, me.Username, *u.Message)
			if ok {
				// 群里没有 @ 机器人 / 没回复机器人的消息：仍然交给 supervisor 归档，
				// 但标成 Unaddressed（不投递模型、不回复）。
				if in.Kind == "group" && !telegramShouldHandle(b, me, *u.Message) {
					in.Unaddressed = true
				}
				onMsg(in)
				continue
			}
			// 认得出是消息却解不出内容：**留痕**（与另外三个平台同一条教训——
			// 形状对不上时不报错，日志一片安静就只能靠猜）。
			log.Printf("机器人收到 Telegram 消息但解不出内容（bot=%s msg=%d）: %s",
				b.ID, u.Message.MessageID, truncate(tgMessageSummary(*u.Message), 600))
		}
	}
}

// sleepCtx 睡 d，期间 ctx 取消就返回 false。
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func telegramGetUpdates(ctx context.Context, token string, offset int64) ([]tgUpdate, error) {
	body := map[string]any{
		"timeout": tgPollTimeout,
		// 只订这两类：消息与按钮点击。不订的话 chat_member / reaction 之类的噪音
		// 也会把队列塞满，而我们一条都用不上。
		"allowed_updates": []string{"message", "callback_query"},
	}
	if offset > 0 {
		body["offset"] = offset
	}
	var ups []tgUpdate
	if err := telegramCall(ctx, telegramPoll, token, "getUpdates", body, &ups); err != nil {
		return nil, err
	}
	return ups, nil
}

// telegramDispatchCallback 处理一次按钮点击。
//
// **先答再处理**：answerCallbackQuery 不回，客户端会一直转圈（Telegram 给 10 秒）。
// 回执放 goroutine 里，不挡轮询循环；真正的审批回包由 onAction 走完整链路。
func telegramDispatchCallback(ctx context.Context, b Bot, token string, cq *tgCallbackQuery, onAction func(Action)) {
	if cq.ID == "" {
		return
	}
	act, ok := telegramActionOf(b.ID, *cq)
	go func() {
		ackCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		_ = telegramAnswerCallback(ackCtx, token, cq.ID, "")
	}()
	if !ok || onAction == nil {
		// 不是我们发的按钮（或载荷认不出）：只回执、不猜结论。
		return
	}
	go onAction(act)
}

func telegramAnswerCallback(ctx context.Context, token, id, text string) error {
	body := map[string]any{"callback_query_id": id}
	if text != "" {
		body["text"] = truncate(text, 200) // 平台上限 200 字符
	}
	return telegramCall(ctx, telegramHTTP, token, "answerCallbackQuery", body, nil)
}

// ---------- 入站解析 ----------

// telegramInboundOf 把一条消息折成 Inbound。
//
// 正文与媒体都空时返回 false（调用方会打一行留痕日志）：那是我们**认得出**的消息
// 类型但解不出内容。已知的「没有正文」类型（贴纸 / 语音 / 视频…）在这里就折成一句
// 人话当正文，让这一轮照常跑起来——静默丢掉是最难查的一类故障。
func telegramInboundOf(botID, username string, m tgMessage) (Inbound, bool) {
	if m.MessageID == 0 || m.Chat.ID == 0 {
		return Inbound{}, false
	}
	kind := telegramKind(m.Chat.Type)
	if kind == "" {
		// 频道（channel）不是聊天：我们不处理，也不该把它的消息投进对话。
		return Inbound{}, false
	}
	text := firstNonEmpty(m.Text, m.Caption)
	text = stripTelegramMention(text, username)
	text = strings.TrimSpace(text)

	media := telegramMediaOf(m)
	if text == "" && len(media) == 0 {
		text = telegramPlaceholderOf(m)
	}
	// **纯媒体消息（Text 空、Media 非空）是合法的**：只发一张图正是最常见的用法。
	if text == "" && len(media) == 0 {
		return Inbound{}, false
	}
	sender := ""
	if m.From != nil {
		sender = strconv.FormatInt(m.From.ID, 10)
	}
	// 话题（forum topic）按 `chatID:threadID` 作为绑定键：不同 Topic 各自一条对话，
	// 回包也要带 message_thread_id 才落回原 Topic（见 splitTelegramTarget）。
	chatID := strconv.FormatInt(m.Chat.ID, 10)
	if m.ThreadID > 0 {
		chatID += ":" + strconv.FormatInt(m.ThreadID, 10)
	}
	return Inbound{
		BotID:    botID,
		ChatID:   chatID,
		Kind:     kind,
		SenderID: sender,
		Title:    telegramTitleOf(m.Chat),
		MsgID:    strconv.FormatInt(m.MessageID, 10),
		Text:     text,
		Media:    media,
		At:       time.Unix(m.Date, 0),
	}, true
}

// telegramShouldHandle 判断一条更新是否该交给 supervisor。
//
// 私聊全部处理；群聊默认（GroupMode 为空/mention）只处理 **@ 机器人 或 回复机器人**
// 的消息——以前 ccweb 是来什么处理什么，靠 Telegram 隐私模式在平台侧挡；一旦机器人被
// 设为管理员或关了隐私模式，群里每句话都会触发模型（而且 qps 很快吃满）。配置里
// 显式选 all 才放开。其他机器人的消息一律跳过，避免互相触发。
func telegramShouldHandle(b Bot, me tgUser, m tgMessage) bool {
	if m.From != nil && m.From.IsBot {
		return false
	}
	if telegramKind(m.Chat.Type) != "group" {
		return true
	}
	if strings.TrimSpace(b.Access.GroupMode) == GroupModeAll {
		return true
	}
	if m.ReplyTo != nil && m.ReplyTo.From != nil && me.ID != 0 && m.ReplyTo.From.ID == me.ID {
		return true
	}
	if strings.TrimSpace(me.Username) == "" {
		return false
	}
	text := firstNonEmpty(m.Text, m.Caption)
	return telegramMentionRe(me.Username).MatchString(text)
}

// telegramTypingKeepalive 是 sendChatAction("typing") 的续期间隔：Telegram 的输入
// 状态约 5 秒自动过期，4 秒续一次即可（测试可调小）。
var telegramTypingKeepalive = 4 * time.Second

// StartTyping 实现 TypingAdapter：等待模型回答期间发 sendChatAction("typing")。
// 话题群要带 message_thread_id，否则输入状态会落到主话题里。
func (telegramAdapter) StartTyping(b Bot, target SendTarget, _, _ string) func() {
	token := telegramToken(b)
	chat, threadID := splitTelegramTarget(target.ChatID)
	if token == "" || chat == "" {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		send := func() {
			body := map[string]any{"chat_id": chat, "action": "typing"}
			if threadID > 0 {
				body["message_thread_id"] = threadID
			}
			callCtx, callCancel := context.WithTimeout(ctx, 10*time.Second)
			defer callCancel()
			_ = telegramCall(callCtx, telegramHTTP, token, "sendChatAction", body, nil)
		}
		send()
		ticker := time.NewTicker(telegramTypingKeepalive)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				send()
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(cancel) }
}

// splitTelegramTarget 把绑定键 `chatID[:threadID]` 拆回 Telegram 的 chat_id 与话题 id。
// Telegram 群聊 id 是负数，本身不含冒号；只有我们加上的话题后缀带冒号。
func splitTelegramTarget(raw string) (chatID string, threadID int64) {
	raw = strings.TrimSpace(raw)
	if i := strings.LastIndexByte(raw, ':'); i > 0 {
		if n, err := strconv.ParseInt(raw[i+1:], 10, 64); err == nil && n > 0 {
			return raw[:i], n
		}
	}
	return raw, 0
}

// telegramKind 把 chat.type 折成 group / single；频道返回空串（表示「不处理」）。
func telegramKind(chatType string) string {
	switch chatType {
	case "private":
		return "single"
	case "group", "supergroup":
		return "group"
	}
	return ""
}

// telegramTitleOf 取聊天名：群聊用群名，单聊用对方昵称。
func telegramTitleOf(c tgChat) string {
	if strings.TrimSpace(c.Title) != "" {
		return c.Title
	}
	return strings.TrimSpace(strings.TrimSpace(c.FirstName) + " " + strings.TrimSpace(c.LastName))
}

// stripTelegramMention 去掉正文里对机器人的 @ 提及。
//
// 群聊开了隐私模式（默认）时，我们只会收到 @ 机器人 / 命令 / 回复它的消息，而
// 正文里那串 `@botname` 是**字面量**（不像钉钉是单独的前缀标记）。不剥的话模型
// 看到的是「@mybot 帮我看看」——它多半也能懂，但把 mention 当正文传给模型会让
// 「命令有没有生效」变得难判断（`/clear@mybot` 尤其明显）。
//
// username 为空（getMe 没拿到）时原样返回，不猜。
//
// 正则按 username 缓存：每条消息都 `regexp.MustCompile` 一次没必要（每条群消息都
// 走这里）。username 在连接生命周期里不变，换连接时 supervisor 会重建 run。
var (
	tgMentionMu    sync.Mutex
	tgMentionUser  string
	tgMentionRe    *regexp.Regexp
	tgMultiSpaceRe = regexp.MustCompile(`[ \t]{2,}`)
)

func telegramMentionRe(username string) *regexp.Regexp {
	tgMentionMu.Lock()
	defer tgMentionMu.Unlock()
	if tgMentionRe != nil && tgMentionUser == username {
		return tgMentionRe
	}
	tgMentionUser = username
	tgMentionRe = regexp.MustCompile(`(?i)@` + regexp.QuoteMeta(username) + `\b`)
	return tgMentionRe
}

func stripTelegramMention(text, username string) string {
	if username == "" || text == "" {
		return text
	}
	re := telegramMentionRe(username)
	if !re.MatchString(text) {
		return text
	}
	out := re.ReplaceAllString(text, "")
	// 去掉 mention 后可能留下连续空白（「hey  do X」）。
	out = tgMultiSpaceRe.ReplaceAllString(out, " ")
	return strings.TrimSpace(out)
}

// tgMediaFile 是 Telegram 上「带 file_id 的媒体」共通的形状。
//
// `voice` / `video` / `video_note` / `audio` 的 JSON 形状与 `document` 相同
// （file_id + 可能带 file_name / mime_type / file_size），只取这几个字段就够。
type tgMediaFile struct {
	FileID   string `json:"file_id"`
	FileName string `json:"file_name"`
	MimeType string `json:"mime_type"`
}

// telegramMediaOf 把图片 / 文件 / 语音 / 视频…折成待取的媒体。
//
// 图片：`photo[]` 是同一张图的多个尺寸，**取最大的那个**（最后一个，平台按尺寸
// 升序给）。其余都按 file 收（对齐 dsh：`file` / `audio` / `video` 一视同仁地落盘
// 成只读副本）——不再「暂不支持语音 / 视频」，模型拿到路径自己处理。
func telegramMediaOf(m tgMessage) []Media {
	var out []Media
	if len(m.Photo) > 0 {
		largest := m.Photo[len(m.Photo)-1]
		if largest.FileID != "" {
			out = append(out, Media{
				Kind:      MediaImage,
				Name:      "image.jpg",
				MediaType: "image/jpeg",
				FileID:    largest.FileID,
			})
		}
	}
	if m.Document != nil && m.Document.FileID != "" {
		out = append(out, Media{
			Kind:      MediaFile,
			Name:      firstNonEmpty(m.Document.FileName, "file"),
			MediaType: m.Document.MimeType,
			FileID:    m.Document.FileID,
		})
	}
	// 语音 / 视频 / 音频 / 动态图：与 document 同一形状（`file_id`），按 file 收。
	for _, extra := range []struct {
		raw  json.RawMessage
		name string
	}{
		{m.Voice, "voice.ogg"},
		{m.Video, "video.mp4"},
		{m.VideoNote, "video-note.mp4"},
		{m.Audio, "audio.mp3"},
		{m.Animation, "animation.mp4"},
	} {
		if len(extra.raw) == 0 {
			continue
		}
		var f tgMediaFile
		if err := json.Unmarshal(extra.raw, &f); err != nil || f.FileID == "" {
			continue
		}
		out = append(out, Media{
			Kind:      MediaFile,
			Name:      firstNonEmpty(f.FileName, extra.name),
			MediaType: f.MimeType,
			FileID:    f.FileID,
		})
	}
	return out
}

// telegramPlaceholderOf 给「没有正文也没有可取的媒体」的消息一句人话。
//
// 这些类型我们没有进对话的路（语音 / 视频 / 贴纸…），但**必须让这一轮跑起来**：
// 返回空串的话消息会被当成「没有内容」丢掉，用户看到的就是「发了条语音机器人
// 一声不吭」。与钉钉「拿不到下载码也回一句占位」是同一条教训。
func telegramPlaceholderOf(m tgMessage) string {
	switch {
	case len(m.Sticker) > 0:
		return "[贴纸]（暂不支持在对话里查看）"
	case len(m.Location) > 0:
		return "[位置]（暂不支持在对话里查看）"
	case len(m.Contact) > 0:
		return "[联系人]（暂不支持在对话里查看）"
	case len(m.Poll) > 0:
		return "[投票]（暂不支持在对话里查看）"
	}
	return ""
}

// tgMessageSummary 是解不出内容时的留痕摘要（只列有值的字段，别把整条 dump 出去）。
func tgMessageSummary(m tgMessage) string {
	b, _ := json.Marshal(map[string]any{
		"message_id": m.MessageID,
		"chat":       m.Chat.ID,
		"chat_type":  m.Chat.Type,
		"text":       truncate(m.Text, 80),
		"caption":    truncate(m.Caption, 80),
	})
	return string(b)
}

// ---------- 入站媒体 ----------

// FetchMedia 取回一个 Telegram 媒体文件。
//
// 两步：getFile 换 file_path，再 GET `https://api.telegram.org/file/bot<token>/<path>`。
// **云端 Bot API 的下载上限是 20MB**（要更大文件得自托管本地 Bot API Server）；
// 我们自己的默认闸是 10MB（`DefaultMaxInboundBytes`，可配），所以这里按它给
// limit；真正的判定仍然只在 `toAttachment` 一处。
func (telegramAdapter) FetchMedia(ctx context.Context, b Bot, m Media, limit int) ([]byte, string, error) {
	if m.FileID == "" {
		return nil, "", fmt.Errorf("缺少 file_id")
	}
	token := telegramToken(b)
	if token == "" {
		return nil, "", fmt.Errorf("缺少 Bot Token")
	}
	var f struct {
		FilePath string `json:"file_path"`
	}
	if err := telegramCall(ctx, telegramHTTP, token, "getFile", map[string]any{"file_id": m.FileID}, &f); err != nil {
		return nil, "", err
	}
	if f.FilePath == "" {
		return nil, "", fmt.Errorf("平台没有给出文件路径（文件可能超过 20MB）")
	}
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	// 下载 URL 里带着 Bot Token，网络错误（超时 / TLS）的 `*url.Error` 会把整条
	// URL 带进错误文本；上层会把它拼进对话正文与转录，必须在离开适配器前洗掉。
	data, mediaType, err := downloadMediaWith(ctx, telegramHTTP, telegramBaseURL+"/file/bot"+token+"/"+f.FilePath, nil, limit)
	if err != nil {
		return nil, "", scrubTelegramToken(err, token)
	}
	return data, mediaType, nil
}

// ---------- 发送 ----------

// Send 发一条消息。
//
// **不做 reply_parameters 之外的花样**：replyTo 是触发这一轮的那条用户消息，
// 带上它让回答挂在那条下面（群里尤其重要）。解析不成数字就不带——那不是消息 id。
func (telegramAdapter) Send(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	token := telegramToken(b)
	if token == "" {
		return "", fmt.Errorf("bot/telegram: 缺少 Bot Token")
	}
	chatID, threadID := splitTelegramTarget(target.ChatID)
	body := map[string]any{
		"chat_id":    chatID,
		"text":       telegramClip(telegramHTML(text)),
		"parse_mode": "HTML",
	}
	if threadID > 0 {
		body["message_thread_id"] = threadID
	}
	if mid, ok := telegramReplyTo(replyTo); ok {
		body["reply_parameters"] = map[string]any{"message_id": mid, "allow_sending_without_reply": true}
	}
	var out tgMessage
	err := telegramCall(ctx, telegramHTTP, token, "sendMessage", body, &out)
	if err != nil && isTelegramParseError(err) {
		// HTML 解析失败（我们转义漏了、或模型输出里带了怪东西）：**退回纯文本重发**。
		// 不退回的话整条回答被拒收，用户看到的是「模型答完了、机器人没反应」。
		delete(body, "parse_mode")
		body["text"] = telegramClip(text)
		err = telegramCall(ctx, telegramHTTP, token, "sendMessage", body, &out)
	}
	if err != nil {
		return "", err
	}
	return strconv.FormatInt(out.MessageID, 10), nil
}

// SendMedia 实现 MediaAdapter：把图片 / 文件作为一条独立消息发出。
//
// Telegram 的媒体上传是 multipart（不是 JSON）：PNG / JPEG 走 sendPhoto，其余
// （或超过 10MB 的图片）走 sendDocument。replyTo 同样挂 reply_parameters。
func (telegramAdapter) SendMedia(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error) {
	token := telegramToken(b)
	if token == "" {
		return "", fmt.Errorf("bot/telegram: 缺少 Bot Token")
	}
	if len(media.Data) == 0 {
		return "", errors.New("bot/telegram: 媒体内容为空")
	}
	if strings.TrimSpace(target.ChatID) == "" {
		return "", errors.New("bot/telegram: 缺少 chat_id")
	}
	method, field := "sendDocument", "document"
	if (media.MediaType == "image/png" || media.MediaType == "image/jpeg") && len(media.Data) <= 10<<20 {
		method, field = "sendPhoto", "photo"
	}

	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	chatID, threadID := splitTelegramTarget(target.ChatID)
	if err := w.WriteField("chat_id", chatID); err != nil {
		return "", err
	}
	if threadID > 0 {
		if err := w.WriteField("message_thread_id", strconv.FormatInt(threadID, 10)); err != nil {
			return "", err
		}
	}
	if mid, ok := telegramReplyTo(replyTo); ok {
		if raw, err := json.Marshal(map[string]any{"message_id": mid, "allow_sending_without_reply": true}); err == nil {
			if err := w.WriteField("reply_parameters", string(raw)); err != nil {
				return "", err
			}
		}
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = field
	}
	name = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\r", "", "\n", "").Replace(name)
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, field, name))
	mt := strings.TrimSpace(media.MediaType)
	if mt == "" {
		mt = "application/octet-stream"
	}
	h.Set("Content-Type", mt)
	part, err := w.CreatePart(h)
	if err != nil {
		return "", err
	}
	if _, err := part.Write(media.Data); err != nil {
		return "", err
	}
	if err := w.Close(); err != nil {
		return "", err
	}

	var out struct {
		MessageID int64 `json:"message_id"`
	}
	if err := telegramMultipartCall(ctx, telegramHTTP, token, method, w.FormDataContentType(), buf.Bytes(), &out); err != nil {
		return "", err
	}
	return strconv.FormatInt(out.MessageID, 10), nil
}

// telegramReplyTo 把 replyTo 解析成消息 id；不是纯数字就返回 false。
func telegramReplyTo(replyTo string) (int64, bool) {
	n, err := strconv.ParseInt(strings.TrimSpace(replyTo), 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// isTelegramParseError 判断是不是「HTML / Markdown 解析失败」。
func isTelegramParseError(err error) bool {
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "can't parse entities") || strings.Contains(msg, "unsupported start tag")
}

// telegramClip 按 UTF-16 截断到单条消息上限。
//
// **单位是 UTF-16 code unit，不是 rune**：Telegram 的 4096 上限按 UTF-16 算
// （与 JS 的 String.length 同口径），一个 emoji 占 2 个单元。按 rune 数会少算
// 一半——emoji 多的长回复被平台拒成 `MESSAGE_TOO_LONG`，整条发不出去。
func telegramClip(text string) string {
	return telegramClipTo(text, telegramMaxText)
}

// telegramClipTo 与 telegramClip 相同，但允许指定上限（卡片要把标题的额度扣掉）。
func telegramClipTo(text string, max int) string {
	const suffix = "\n\n…（完整回答见 Web 端）"
	if max <= 0 {
		max = telegramMaxText
	}
	if utf16Len(text) <= max {
		return text
	}
	keep := max - utf16Len(suffix)
	if keep < 0 {
		keep = 0
	}
	return truncateUTF16(text, keep) + suffix
}

// utf16Len 返回字符串的 UTF-16 code unit 数（代理对按 2 计）。
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// truncateUTF16 把 s 截到不超过 max 个 UTF-16 code unit。
//
// 按 rune 边界切：不会把代理对劈成两半（半个 emoji 是无效 UTF-8，发出去也是乱码）。
func truncateUTF16(s string, max int) string {
	if max <= 0 {
		return ""
	}
	n := 0
	for i, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if n+w > max {
			return s[:i]
		}
		n += w
	}
	return s
}

// telegramHTML 把模型输出转成 Telegram 的 HTML 子集。
//
// 先整体转义，再把三种最常见的 markdown 结构换成本地标签：代码块、行内代码、
// 加粗。**不追求完整 markdown**：Telegram 的 MarkdownV2 对未转义字符直接 400 整条
// 拒收，而模型输出里 `_ . ! ( )` 满地都是——宁可少渲染一点，也不要整条发不出去。
func telegramHTML(text string) string {
	esc := html.EscapeString(text)
	lines := strings.Split(esc, "\n")
	var b strings.Builder
	inCode := false
	for _, ln := range lines {
		if strings.HasPrefix(strings.TrimSpace(ln), "```") {
			if inCode {
				b.WriteString("</pre>\n")
			} else {
				b.WriteString("<pre>\n")
			}
			inCode = !inCode
			continue
		}
		if inCode {
			b.WriteString(ln)
			b.WriteString("\n")
			continue
		}
		b.WriteString(telegramInlineHTML(ln))
		b.WriteString("\n")
	}
	// 围栏没闭合（模型写一半停了）：补上，否则 Telegram 判 HTML 不合法拒收。
	if inCode {
		b.WriteString("</pre>")
	}
	return strings.TrimRight(b.String(), "\n")
}

var (
	tgInlineCodeRe = regexp.MustCompile("`([^`\\n]+)`")
	tgBoldRe       = regexp.MustCompile(`\*\*([^*\n]+)\*\*`)
)

// telegramInlineHTML 处理一行里的行内代码与加粗。
//
// 先代码后加粗：`**` 包住代码的情况（`**`a`**`）少见，反过来会把 <code> 里的
// 星号当加粗标记拆开。
func telegramInlineHTML(line string) string {
	line = tgInlineCodeRe.ReplaceAllString(line, "<code>$1</code>")
	line = tgBoldRe.ReplaceAllString(line, "<b>$1</b>")
	return line
}

// ---------- 卡片与审批 ----------

// SendCard 发一条带内联键盘的消息。
func (telegramAdapter) SendCard(ctx context.Context, b Bot, target SendTarget, card Card, replyTo string) (string, error) {
	token := telegramToken(b)
	if token == "" {
		return "", fmt.Errorf("bot/telegram: 缺少 Bot Token")
	}
	chatID, threadID := splitTelegramTarget(target.ChatID)
	body := map[string]any{
		"chat_id":    chatID,
		"text":       telegramClip(telegramCardHTML(card)),
		"parse_mode": "HTML",
	}
	if threadID > 0 {
		body["message_thread_id"] = threadID
	}
	if kb := telegramInlineKeyboard(card.Buttons); kb != nil {
		body["reply_markup"] = map[string]any{"inline_keyboard": kb}
	}
	if mid, ok := telegramReplyTo(replyTo); ok {
		body["reply_parameters"] = map[string]any{"message_id": mid, "allow_sending_without_reply": true}
	}
	var out tgMessage
	if err := telegramCall(ctx, telegramHTTP, token, "sendMessage", body, &out); err != nil {
		return "", err
	}
	return strconv.FormatInt(out.MessageID, 10), nil
}

// UpdateCard 把一张已经点过的卡片换成结论（按钮撤掉）。
//
// Telegram 能编辑自己发过的消息（`editMessageText`），所以不像 QQ 那样要撤回重发：
// `reply_markup.inline_keyboard` 给空数组就是把按钮摘掉。
func (telegramAdapter) UpdateCard(ctx context.Context, b Bot, target SendTarget, messageID, _ string, card Card) error {
	token := telegramToken(b)
	if token == "" {
		return fmt.Errorf("bot/telegram: 缺少 Bot Token")
	}
	mid, err := strconv.ParseInt(strings.TrimSpace(messageID), 10, 64)
	if err != nil || mid <= 0 {
		// 没有消息 id 就编辑不了（老卡片 / 不是我们发的）。
		return fmt.Errorf("bot/telegram: 消息 id 无效 %q", messageID)
	}
	chatID, _ := splitTelegramTarget(target.ChatID)
	body := map[string]any{
		"chat_id":    chatID,
		"message_id": mid,
		"text":       telegramClip(telegramCardHTML(card)),
		"parse_mode": "HTML",
		"reply_markup": map[string]any{
			"inline_keyboard": []any{},
		},
	}
	return telegramCall(ctx, telegramHTTP, token, "editMessageText", body, nil)
}

// telegramCardHTML 拼卡片的正文（标题加粗 + 正文按 HTML 转义）。
func telegramCardHTML(card Card) string {
	out := ""
	if card.Title != "" {
		out = "<b>" + html.EscapeString(card.Title) + "</b>\n"
	}
	return out + telegramHTML(card.Body)
}

// telegramInlineKeyboard 把按钮排成内联键盘。
//
// 排版：≤2 个按钮（允许 / 拒绝）放同一行；更多的（模型提问的选项）**一个一行**
// ——手机上一行塞 5 个选项，每个按钮只剩几个字的宽度。
func telegramInlineKeyboard(buttons []CardButton) []any {
	if len(buttons) == 0 {
		return nil
	}
	rows := make([]any, 0, len(buttons))
	row := make([]any, 0, len(buttons))
	for _, btn := range buttons {
		row = append(row, map[string]any{
			"text":          truncateRunes(btn.Text, 32),
			"callback_data": telegramCallbackData(btn),
		})
		if len(buttons) > 2 {
			rows = append(rows, []any{row[0]})
			row = row[:0]
		}
	}
	if len(row) > 0 {
		rows = append(rows, row)
	}
	return rows
}

// tgCallbackPayload 是一次按钮点击要带回来的东西。
type tgCallbackPayload struct {
	SessionID string            `json:"s"`
	RequestID string            `json:"r"`
	Allow     bool              `json:"a"`
	Answers   map[string]string `json:"ans,omitempty"`
}

// telegramCallbackData 把按钮载荷编成 callback_data。
//
// **callback_data 上限 64 字节**，而 SessionID 是 36 字符的 UUID、RequestID 也不短，
// 再加上模型提问的 answers（问题原文），直接塞 JSON 必然超。所以存一份服务端映射，
// 按钮上只带一个 16 进制短 token（17 字节）。
//
// 映射表与 QQ 的 `qqSeqs` 同一个取舍：进程内、有界、重启即失——审批卡本来就
// 只在这次进程的生命周期里有效（supervisor 的 cards 表也在内存里）。
var tgCallbacks = struct {
	sync.Mutex
	m     map[string]tgCallbackPayload
	order []string
}{m: map[string]tgCallbackPayload{}}

const tgCallbackMax = 1024

func telegramCallbackData(btn CardButton) string {
	token := "c" + randomID() // 1 + 16 = 17 字节，远小于 64
	tgCallbacks.Lock()
	tgCallbacks.m[token] = tgCallbackPayload{
		SessionID: btn.SessionID,
		RequestID: btn.RequestID,
		Allow:     btn.Allow,
		Answers:   btn.Answers,
	}
	tgCallbacks.order = append(tgCallbacks.order, token)
	for len(tgCallbacks.order) > tgCallbackMax {
		old := tgCallbacks.order[0]
		tgCallbacks.order = tgCallbacks.order[1:]
		delete(tgCallbacks.m, old)
	}
	tgCallbacks.Unlock()
	return token
}

func lookupTelegramCallback(data string) (tgCallbackPayload, bool) {
	tgCallbacks.Lock()
	defer tgCallbacks.Unlock()
	p, ok := tgCallbacks.m[data]
	return p, ok
}

// telegramActionOf 把一次按钮点击折成 Action。
//
// 认不出载荷（不是我们发的按钮、映射表里没有）时返回 false：**绝不猜结论**——
// 猜错就是把一次来历不明的点击当成真实授权。
func telegramActionOf(botID string, cq tgCallbackQuery) (Action, bool) {
	if cq.Message == nil || cq.Data == "" {
		// inline_message_id 的情况（我们不发 inline 消息）没有 chat 可核对。
		return Action{}, false
	}
	p, ok := lookupTelegramCallback(cq.Data)
	if !ok {
		return Action{}, false
	}
	kind := telegramKind(cq.Message.Chat.Type)
	if kind == "" {
		return Action{}, false
	}
	sender := ""
	if cq.From != nil {
		sender = strconv.FormatInt(cq.From.ID, 10)
	}
	chatID := strconv.FormatInt(cq.Message.Chat.ID, 10)
	if cq.Message.ThreadID > 0 {
		chatID += ":" + strconv.FormatInt(cq.Message.ThreadID, 10)
	}
	return Action{
		BotID:     botID,
		ChatID:    chatID,
		Kind:      kind,
		SenderID:  sender,
		SessionID: p.SessionID,
		RequestID: p.RequestID,
		MessageID: strconv.FormatInt(cq.Message.MessageID, 10),
		// EventID 在这里是这次点击的 id（answerCallbackQuery 的凭据）。
		EventID: cq.ID,
		Allow:   p.Allow,
		Answers: p.Answers,
	}, true
}
