// QQ 官方机器人（QQ 开放平台 v2）的网关适配器。
//
// 收消息：先 `GET https://api.sgroup.qq.com/gateway` 拿 wss 地址（Authorization 用
// `QQBot <access_token>`），连上后服务端先发 OpCode 10 Hello（heartbeat_interval 毫秒），
// 客户端回 OpCode 2 Identify：{token:"QQBot <access_token>", intents: GROUP_AND_C2C_EVENT，
// shard:[0,1]}，随后按间隔发 OpCode 1 心跳。
// 事件：OpCode 0，t = GROUP_AT_MESSAGE_CREATE（群 @）或 C2C_MESSAGE_CREATE（单聊）。
// 发送：`POST /v2/groups/{group_openid}/messages` 或 `/v2/users/{user_openid}/messages`，
// body {content, msg_type:0, msg_id}。带 msg_id 是**被动回复**（60 分钟窗口、4/5 次），
// 不带就是主动消息（有频控与用户可关闭），所以能用被动就不用主动。
//
// intents 只开 GROUP_AND_C2C_EVENT（1<<25）：够收发单聊与群聊 @，不需要频道事件。
// 群聊消息文本里可能带 `<@!...>` 形式的 @，去掉。
package bot

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// qqTokenURL / qqAPIBase 做成变量是为了单测能替换成 httptest 地址。
var (
	qqTokenURL = "https://bots.qq.com/app/getAppAccessToken"
	qqAPIBase  = "https://api.sgroup.qq.com"
)

const (
	qqIntentC2C = 1 << 25
	// qqIntentInteraction 是消息按钮的点击事件（`INTERACTION_CREATE`）。
	//
	// **不开就收不到按钮回调**：界面上按钮照常渲染、点得下去，但平台不推事件，
	// 客户端一直转圈到超时。而 intents 没开时连接本身是成功的（不报错），
	// 所以这条要显式并进 Identify——漏了就是「审批卡永远没反应」。
	qqIntentInteraction = 1 << 26
	qqOpDispatch        = 0
	qqOpHeartbeat       = 1
	qqOpIdentify        = 2
	qqOpReconnect       = 7
	qqOpInvalidSession  = 9
	qqOpHello           = 10
	qqOpHeartbeatACK    = 11
)

// qqIntentsFor 返回这次连接要请求的事件位。
//
// 消息（1<<25）总是要的。**按钮位（1<<26）只在机器人开了「单聊里审批」时才加**。
//
// **不做「去掉按钮位降级」**：按官方口径，QQ 群/单聊机器人的消息按钮默认授予
// （后台里没有 intents 配置项，社区项目直接带 1<<26 用），「不授予」这一档在
// 实务上不存在。连不上就是普通连接失败——交给 supervisor 重连、把原因（含关闭码）
// 写进 LastError，不要自己换一组 intents 重试：以前那样写会让任何一次网络抖动
// 都误报成「平台拒绝了按钮事件订阅（INTERACTION）」。关闭码由 qqCloseError 保留。
func qqIntentsFor(b Bot) int {
	n := qqIntentC2C
	if b.Defaults.ApproveInChat {
		n |= qqIntentInteraction
	}
	return n
}

// qqIntents 是「所有能力都要」的位组合，只给测试与文档用。
const qqIntents = qqIntentC2C | qqIntentInteraction

type qqAdapter struct{}

func init() { registerAdapter(PlatformQQ, qqAdapter{}) }

var qqHTTP = &http.Client{Timeout: 30 * time.Second}

var qqTokens = struct {
	sync.Mutex
	cache map[string]cachedToken
}{cache: map[string]cachedToken{}}

// qqAccessToken 换 AppAccessToken（有效期 7200 秒量级，提前刷新）。
func qqAccessToken(ctx context.Context, b Bot) (string, error) {
	// 凭据可以是空的（先保存、再扫码绑定）：显式包 ErrAuth，supervisor 见到就不再
	// 重连（见 util.go 的 ErrAuth 注释）。不拦的话会拿空 appId 去换 token，被平台
	// 拒成 400 —— 那会被当成普通失败反复重试，界面上一直在「连接中」。
	if b.AppID == "" || b.Secret == "" {
		return "", noCredentials(PlatformQQ)
	}
	key := b.AppID + "\x00" + b.Secret
	qqTokens.Lock()
	if t, ok := qqTokens.cache[key]; ok && time.Now().Before(t.exp) {
		qqTokens.Unlock()
		return t.token, nil
	}
	qqTokens.Unlock()

	raw, _ := json.Marshal(map[string]string{"appId": b.AppID, "clientSecret": b.Secret})
	resp, err := doRetry(ctx, qqHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, qqTokenURL, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return "", fmt.Errorf("bot/qq: 换取 access_token: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return "", withAuth(fmt.Errorf("bot/qq: 换取 access_token 被拒（%s）: %s", resp.Status, truncate(string(body), 200)), resp.StatusCode)
	}
	var t struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   any    `json:"expires_in"` // 字符串 "7200" 或数字
	}
	if err := json.Unmarshal(body, &t); err != nil || t.AccessToken == "" {
		return "", fmt.Errorf("bot/qq: access_token 无法解析: %s", truncate(string(body), 200))
	}
	ttl := 7200 * time.Second
	switch v := t.ExpiresIn.(type) {
	case float64:
		if v > 0 {
			ttl = time.Duration(v) * time.Second
		}
	case string:
		if d, err := time.ParseDuration(v + "s"); err == nil && d > 0 {
			ttl = d
		}
	}
	exp := time.Now().Add(ttl - 2*time.Minute)
	qqTokens.Lock()
	qqTokens.cache[key] = cachedToken{token: t.AccessToken, exp: exp}
	qqTokens.Unlock()
	return t.AccessToken, nil
}

func (a qqAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, nil, onState)
}

// RunWithActions 是带按钮回调的版本（见 ActionAdapter）。
func (a qqAdapter) RunWithActions(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, onAction, onState)
}

func (qqAdapter) run(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	// 开了审批就始终带按钮位；连接失败就是失败，交给 supervisor 重连（见 qqIntentsFor）。
	return runQQ(ctx, b, onMsg, onAction, onState, qqIntentsFor(b))
}

// qqCloseError 把关闭帧的 payload 翻成错误。
//
// RFC 6455 §5.5：关闭帧为空（或只有一个字节）时没有关闭码，按正常断开处理
// （返回 nil，supervisor 会重连）。有码就把码与原因带进错误里：supervisor 会把
// 它写进 LastError 并在 BOT 页显示，排障时不用猜「断线到底为什么」。
func qqCloseError(payload []byte) error {
	if len(payload) < 2 {
		return nil
	}
	code := binary.BigEndian.Uint16(payload[:2])
	reason := strings.TrimSpace(string(payload[2:]))
	if reason == "" {
		return fmt.Errorf("bot/qq: 网关关闭（关闭码 %d）", code)
	}
	return fmt.Errorf("bot/qq: 网关关闭（关闭码 %d：%s）", code, truncate(reason, 200))
}

// runQQ 是真正的一次连接（intents 由调用方决定）。
func runQQ(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string), intents int) error {
	onState(StateConnecting, "")
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return err
	}
	var gw struct {
		URL string `json:"url"`
	}
	if err := qqDo(ctx, http.MethodGet, qqAPIBase+"/gateway", token, nil, &gw); err != nil {
		return err
	}
	if gw.URL == "" {
		return fmt.Errorf("bot/qq: gateway 地址为空")
	}
	ws, err := dialWebSocket(gw.URL, 30*time.Second)
	if err != nil {
		return err
	}
	defer ws.Close()

	// 心跳要独立一条 goroutine：读循环会阻塞在 ReadMessage 上。
	hbCtx, hbCancel := context.WithCancel(ctx)
	defer hbCancel()
	heartbeat := func(interval time.Duration) {
		go func() {
			t := time.NewTicker(interval)
			defer t.Stop()
			for {
				select {
				case <-hbCtx.Done():
					return
				case <-t.C:
					raw, _ := json.Marshal(map[string]any{"op": qqOpHeartbeat, "d": nil})
					_ = ws.WriteText(raw)
				}
			}
		}()
	}

	// 探活：上面的应用层心跳只能证明「我们在往外发」，发得出去不等于收得回来
	// （链路单向黑洞时照样发得出去）。WebSocket ping/pong 才是双向确认。
	pong := make(chan struct{}, 1)
	go func() {
		if err := keepAlive(hbCtx, ws, 30*time.Second, 10*time.Second, pong); err != nil {
			// 关连接：读循环阻塞在 ReadMessage 上，不关它不会醒。
			_ = ws.Close()
		}
	}()
	// 停止时（Reload / Stop）也要把读循环踢下 ReadMessage：光取消 ctx 不关连接，
	// 得等到读超时才退出，而 Stop() 会一直等这条 goroutine。
	go func() {
		<-hbCtx.Done()
		_ = ws.Close()
	}()

	identified := false
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		ws.SetReadDeadline(time.Now().Add(120 * time.Second))
		op, payload, err := ws.ReadMessage(4 << 20)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("bot/qq: 读网关: %w", err)
		}
		switch op {
		case 0x1, 0x2:
		case wsPong:
			select {
			case pong <- struct{}{}:
			default:
			}
			continue
		case wsPing:
			_ = ws.WriteControl(wsPong, payload)
			continue
		case wsClose:
			// **关闭帧里的 code 不能丢**（官方文档「WebSocket 错误码」）：带上
			// 关闭码与原因，supervisor 会把它写进 LastError 重连并显示在 BOT 页；
			// 以前直接 return nil，断线原因一律是空，也认不出 4013/4014。
			return qqCloseError(payload)
		default:
			continue
		}
		var frame struct {
			Op int             `json:"op"`
			D  json.RawMessage `json:"d"`
			S  int             `json:"s"`
			T  string          `json:"t"`
		}
		if err := json.Unmarshal(payload, &frame); err != nil {
			continue
		}
		switch frame.Op {
		case qqOpHello:
			var hello struct {
				HeartbeatInterval int `json:"heartbeat_interval"`
			}
			_ = json.Unmarshal(frame.D, &hello)
			ms := hello.HeartbeatInterval
			if ms <= 0 {
				ms = 41250
			}
			raw, _ := json.Marshal(map[string]any{
				"op": qqOpIdentify,
				"d": map[string]any{
					"token":   "QQBot " + token,
					"intents": intents,
					"shard":   []int{0, 1},
				},
			})
			if err := ws.WriteText(raw); err != nil {
				return err
			}
			heartbeat(time.Duration(ms) * time.Millisecond)
		case qqOpDispatch:
			if frame.T == "READY" {
				identified = true
				onState(StateOnline, "")
				continue
			}
			if !identified && frame.T != "READY" {
				continue
			}
			// 按钮点击是另一条事件，载荷形状完全不同，先分流。
			if frame.T == "INTERACTION_CREATE" {
				if onAction == nil {
					continue
				}
				act, interactionID, ok := qqActionOf(b.ID, frame.D)
				if !ok {
					continue
				}
				// **先回执再处理**：平台给 3 秒，不回客户端会一直转圈。
				// 回执失败不阻断：点击本身还能照常生效（比丢掉这次点击好）。
				// 这里没有 logger（run 是无状态的），所以直接丢弃——真要排查
				// 回执问题，看的是「客户端转圈」这个现象本身。
				ackCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				_ = qqAckInteraction(ackCtx, b, interactionID)
				cancel()
				// 放到 goroutine 里：回包要写 stdin，不能卡住读循环。
				go onAction(act)
				continue
			}
			in, ok := qqInboundOf("", frame.T, frame.D)
			if !ok {
				// 认得出是消息事件却解不出内容：**留痕**。
				//
				// 静默丢弃是「发了图机器人一声不吭」那类故障的温床——解析形状对不上
				// （新的事件类型、附件换了字段名）时，日志里应该有一行原始载荷可查。
				// 只对消息事件打；其它 dispatch（READY、表情表态等）不管。
				if strings.HasSuffix(frame.T, "_MESSAGE_CREATE") {
					log.Printf("机器人收到 QQ %s 事件但解不出内容（bot=%s）: %s", frame.T, b.ID, truncate(string(frame.D), 600))
				}
				continue
			}
			onMsg(in)
		case qqOpReconnect:
			return nil
		case qqOpInvalidSession:
			// 换 access_token 也没用（token 被拒 / intents 没开）：标成凭据错误，
			// supervisor 不再重连，让用户去平台后台看。
			return fmt.Errorf("%w: bot/qq: 会话无效（token 或 intents 被拒）", ErrAuth)
		case qqOpHeartbeatACK:
			continue
		}
	}
}

// qqActionOf 解析一次按钮点击（`INTERACTION_CREATE`）。
//
// 只认 `type == 11`（消息按钮）：其它 type（快捷菜单 12、消息反馈、清空会话、
// 授权…）要么不需要回执、要么不是我们能处理的动作。**类型判错会把一次完全无关
// 的交互当成审批回给 CLI**，所以这里宁可什么都不做。
//
// 返回的 interactionID 用于回执（PUT /interactions/{id}）。
func qqActionOf(botID string, raw json.RawMessage) (Action, string, bool) {
	var ev struct {
		ID       string `json:"id"`
		Type     int    `json:"type"`
		ChatType int    `json:"chat_type"`
		Scene    string `json:"scene"`
		GroupID  string `json:"group_openid"`
		UserID   string `json:"user_openid"`
		MemberID string `json:"group_member_openid"`
		Data     struct {
			Resolved struct {
				ButtonID   string `json:"button_id"`
				ButtonData string `json:"button_data"`
				MessageID  string `json:"message_id"`
				UserID     string `json:"user_id"`
			} `json:"resolved"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil || ev.ID == "" {
		return Action{}, "", false
	}
	// 11 = 消息按钮。其余类型不是我们能处理的动作。
	if ev.Type != 11 {
		return Action{}, "", false
	}
	// data 是 `id:payload`：id 只用于区分同一键盘内的按钮，真正的内容全在 payload 里。
	// **不依赖 `button_id`**：平台对部分客户端会省略它，而且它只是我们自己的序号；
	// payload 一定随 `button_data` 原样回来。
	payload := ev.Data.Resolved.ButtonData
	if i := strings.IndexByte(payload, ':'); i >= 0 {
		payload = payload[i+1:]
	}
	var p qqButtonPayload
	if err := json.Unmarshal([]byte(payload), &p); err != nil {
		// 不是我们发的按钮（别人的键盘、或者 data 是别的形状）：不认，绝不猜结论。
		return Action{}, "", false
	}
	kind := "single"
	chatID := ev.UserID
	if ev.ChatType == 1 || ev.Scene == "group" {
		kind = "group"
		chatID = ev.GroupID
	}
	if chatID == "" {
		return Action{}, "", false
	}
	sender := firstNonEmpty(ev.MemberID, ev.UserID, ev.Data.Resolved.UserID)
	return Action{
		BotID:     botID,
		ChatID:    chatID,
		Kind:      kind,
		SenderID:  sender,
		SessionID: p.SessionID,
		RequestID: p.RequestID,
		MessageID: ev.Data.Resolved.MessageID,
		// 这次点击的事件 id：结论消息拿它做被动回复（见 Action.EventID）。
		EventID: ev.ID,
		Allow:   p.Allow,
		Answers: p.Answers,
	}, ev.ID, true
}

// qqAttachment 是一条附件（`attachments[]` 的元素，引用消息里的同构）。
type qqAttachment struct {
	URL         string `json:"url"`
	FileName    string `json:"filename"`
	ContentType string `json:"content_type"`
	Size        int    `json:"size"`
}

// qqElement 是 `msg_elements[]` 的一个元素（引用消息 / 聊天记录）。
//
// **递归**：`msg_elements` 里还能再套 `msg_elements`（嵌套引用）。
type qqElement struct {
	MsgIdx      string         `json:"msg_idx"`
	MessageType int            `json:"message_type"`
	Content     string         `json:"content"`
	Attachments []qqAttachment `json:"attachments"`
	MsgElements []qqElement    `json:"msg_elements"`
}

// qqInboundOf 把一条 dispatch 事件折成 Inbound。群聊正文带 `<@!id>` 需要去掉。
//
// 三种内容来源，**一个都不能漏**：
//   - 正文在 `content`（群聊要剥掉 `<@!id>`）；
//   - 图片 / 文件在 `attachments[]`（不在 `content` 里），所以「纯图片消息」的
//     `content` 是空串；
//   - **引用消息（`message_type=103`）的被引用内容在 `msg_elements[]`**，
//     而它自己的 `content` 往往只有一个空格。
//
// 第三种最容易漏：用户在群里引用一条消息、@机器人、**不额外打字**时，
// `content` 与 `attachments` 都是空的，只读 `content` 就会把整条判成「空消息」
// 丢掉——症状正是「引用 @ 机器人但不附带消息就不回复」。
func qqInboundOf(botID, eventType string, d json.RawMessage) (Inbound, bool) {
	var ev struct {
		ID          string `json:"id"`
		Content     string `json:"content"`
		Timestamp   string `json:"timestamp"`
		GroupOpenID string `json:"group_openid"`
		Author      struct {
			UserOpenID   string `json:"user_openid"`
			MemberOpenID string `json:"member_openid"`
			Username     string `json:"username"`
		} `json:"author"`
		Attachments []qqAttachment `json:"attachments"`
		MsgElements []qqElement    `json:"msg_elements"`
	}
	if err := json.Unmarshal(d, &ev); err != nil || ev.ID == "" {
		return Inbound{}, false
	}
	in := Inbound{
		BotID:    botID,
		MsgID:    ev.ID,
		At:       parseTime(ev.Timestamp),
		Text:     strings.TrimSpace(ev.Content),
		SenderID: firstNonEmpty(ev.Author.UserOpenID, ev.Author.MemberOpenID, ev.Author.Username),
	}
	switch eventType {
	case "GROUP_AT_MESSAGE_CREATE":
		in.Kind = "group"
		in.ChatID = ev.GroupOpenID
		in.Text = stripQQMention(in.Text)
	case "GROUP_MESSAGE_CREATE":
		// 群全量模式（平台开启「接收所有消息」后推送）：只归档，不触发模型。
		in.Kind = "group"
		in.ChatID = ev.GroupOpenID
		in.Unaddressed = true
		in.Text = strings.TrimSpace(qqMentionPlaceholderRE.ReplaceAllString(in.Text, ""))
	case "C2C_MESSAGE_CREATE":
		in.Kind = "single"
		in.ChatID = ev.Author.UserOpenID
	default:
		return Inbound{}, false
	}
	in.Media = qqAppendUniqueMedia(qqMediaOf(ev.Attachments), qqContentMedia(ev.Content))
	// 引用：把被引用的正文与附件一并带上（只认第一层，不递归展开更早的引用——
	// 那会让上下文无限膨胀，而且用户引用的就是那一条）。
	if len(ev.MsgElements) > 0 {
		quotedText, quotedMedia := qqQuoteOf(ev.MsgElements)
		in.Media = qqAppendUniqueMedia(in.Media, quotedMedia)
		if quotedText != "" {
			// 写成明确的引用上下文，别拼进正文：模型要能分清「用户现在问的」与「他引用的」。
			if in.Text == "" {
				in.Text = "（引用的消息：" + quotedText + "）"
			} else {
				in.Text = strings.TrimSpace(in.Text + "\n\n（引用的消息：" + quotedText + "）")
			}
		}
	}
	if in.ChatID == "" || (in.Text == "" && len(in.Media) == 0) {
		return Inbound{}, false
	}
	return in, true
}

// qqQuoteOf 解被引用的内容（`msg_elements[]`）。
//
// 元素形状与消息本体同构：正文在 `content`、附件在 `attachments`，而且**还能再嵌套**
// （引用一条本身就是引用的消息）。这里只取第一层——更早的引用不展开，理由同
// `qqInboundOf` 里的注释。
//
// `content` 在聊天记录（`message_type=102`）里可能是整段「=== 消息 N ===」的转储，
// 原样带进来即可：它是用户自己选中的那段内容。**转储里也会把附件渲染成
// `[附件N] 类型:图片 文件名:… URL:…` 文本，而不是 `attachments[]` 字段**；
// 只把它当正文的话模型只能看到一串 URL、看不到图（实测：引用一条聊天记录时
// 图片全丢）。所以这里同时从文本里把附件 URL 抠出来当媒体。
func qqQuoteOf(elements []qqElement) (string, []Media) {
	var (
		texts []string
		media []Media
	)
	for _, el := range elements {
		if s := strings.TrimSpace(el.Content); s != "" {
			texts = append(texts, s)
		}
		media = qqAppendUniqueMedia(media, qqMediaOf(el.Attachments))
		media = qqAppendUniqueMedia(media, qqContentMedia(el.Content))
		// 嵌套一层（引用里还带引用）：文字带上，附件也带上，但不再往下钻。
		if len(el.MsgElements) > 0 {
			nestedText, nestedMedia := qqQuoteOf(el.MsgElements)
			if nestedText != "" {
				texts = append(texts, nestedText)
			}
			media = qqAppendUniqueMedia(media, nestedMedia)
		}
	}
	return strings.Join(texts, "\n"), media
}

// QQ 聊天记录（`message_type=102`，以及引用消息里展开的聊天记录）把附件渲染成
// 一行文本，而不是放进结构化的 `attachments[]`：
//
//	[附件1] 类型:图片 文件名:96D8….png 尺寸:3418x4556 大小:4.0MB URL:https://…
//
// 不解析这一行的话，模型只拿到一段「这里有张图」的元数据文本，实际图片进不了
// 附件列表（「引用消息里的图片模型看不见」）。
var (
	qqDumpAttachRe = regexp.MustCompile(`^\s*\[附件\d+\]`)
	qqDumpTypeRe   = regexp.MustCompile(`类型:([^\s]+)`)
	qqDumpNameRe   = regexp.MustCompile(`文件名:(.*?)(?:\s+(?:尺寸|大小|URL):|$)`)
	qqDumpURLRe    = regexp.MustCompile(`URL:(https?://[^\s）)>]+)`)
)

// qqContentMedia 从 QQ 渲染的聊天记录文本里抠出附件（图片 / 文件）。
func qqContentMedia(text string) []Media {
	if !strings.Contains(text, "[附件") {
		return nil
	}
	var out []Media
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if !qqDumpAttachRe.MatchString(line) {
			continue
		}
		um := qqDumpURLRe.FindStringSubmatch(line)
		if len(um) < 2 {
			continue
		}
		url := strings.TrimRight(um[1], ".,;:!?，。；：！？）)]}\"'")
		if url == "" {
			continue
		}
		kind := MediaFile
		if tm := qqDumpTypeRe.FindStringSubmatch(line); len(tm) >= 2 && strings.Contains(tm[1], "图片") {
			kind = MediaImage
		}
		name := ""
		if nm := qqDumpNameRe.FindStringSubmatch(line); len(nm) >= 2 {
			name = strings.TrimSpace(nm[1])
		}
		if name == "" {
			if kind == MediaImage {
				name = "image"
			} else {
				name = "file"
			}
		}
		out = append(out, Media{Kind: kind, Name: name, URL: url})
	}
	return out
}

// qqAppendUniqueMedia 合并媒体列表并按 URL 去重：同一张图可能既有结构化
// `attachments[]`、又在聊天记录文本里出现一次，不能下载两遍。
func qqAppendUniqueMedia(dst, extra []Media) []Media {
	if len(extra) == 0 {
		return dst
	}
	seen := make(map[string]bool, len(dst)+len(extra))
	for _, m := range dst {
		if m.URL != "" {
			seen[m.URL] = true
		}
	}
	for _, m := range extra {
		if m.URL == "" || seen[m.URL] {
			continue
		}
		seen[m.URL] = true
		dst = append(dst, m)
	}
	return dst
}

// qqMediaOf 把 `attachments[]` 折成待取的媒体。
//
// `content_type` 的取值是**混合**的（官方「消息类型」与「富媒体」两篇文档）：
//   - 图片给 MIME：`image/png` / `image/jpeg` / `image/gif`；
//   - 语音给 `voice`（另有 `voice_wav_url` 指向转换后的 WAV）；
//   - 视频给 `video/mp4`；
//   - **群文件给裸的 `file`**（任意格式，官方上限 200MB）。
//
// 所以不能按「MIME 前缀」一刀切：`file` 没有 MIME 前缀，只挑 `image/` 会把用户
// 发来的文档整条丢掉——**引用一条文件消息时模型收不到**，正是这个原因。
//
// **除了图片，一切 content_type 都按 file 收**（对齐 dsh：语音 / 视频同样落成
// 只读副本，模型拿到路径自己处理）。`voice` / `video` 也给 URL，只是文件名/类型
// 要补一个默认值（平台不给 `filename`）。文件的实际类型由 `toAttachment` 按字节
// 嗅探定（`file` 这个值本身不含类型信息）。
func qqMediaOf(atts []qqAttachment) []Media {
	var out []Media
	for _, a := range atts {
		if a.URL == "" {
			continue
		}
		ct := strings.ToLower(strings.TrimSpace(a.ContentType))
		switch {
		case strings.HasPrefix(ct, "image/"):
			out = append(out, Media{
				Kind:      MediaImage,
				Name:      firstNonEmpty(a.FileName, "image"),
				MediaType: ct,
				URL:       a.URL,
			})
		case strings.HasPrefix(ct, "video/"):
			// 视频：`content_type` 就是 MIME；没有文件名时补一个。
			out = append(out, Media{
				Kind:      MediaFile,
				Name:      firstNonEmpty(a.FileName, "video.mp4"),
				MediaType: ct,
				URL:       a.URL,
			})
		default:
			// 其余一切（裸 `file`、`voice`…）：**MediaType 留空**，交给
			// `normalizeMediaType` 按字节嗅探定。`voice` 的值不是 MIME（QQ 的语音是
			// silk），不能当 `audio/wav` 报——名字也只留 `voice`，别编扩展名。
			name := "file"
			if ct == "voice" {
				name = "voice"
			}
			out = append(out, Media{
				Kind: MediaFile,
				Name: firstNonEmpty(a.FileName, name),
				URL:  a.URL,
			})
		}
	}
	return out
}

// FetchMedia 取回 QQ 消息里的一个附件。
//
// QQ 的 `attachments[].url` 是**预签名 CDN 地址**：鉴权全在 URL 自带的 `rkey`
// 查询参数里，**不需要也不应该带 `Authorization: QQBot …`**（社区实现一致；
// 带了不会更好，反而可能在换签名规则时被拒）。
func (qqAdapter) FetchMedia(ctx context.Context, b Bot, m Media, limit int) ([]byte, string, error) {
	if m.URL == "" {
		return nil, "", fmt.Errorf("缺少附件地址")
	}
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	return downloadMedia(ctx, m.URL, nil, limit)
}

// SendCard 发一条**带内联键盘**的消息（msg_type=2 的 markdown + keyboard）。
// QQ 的按钮挂在消息体上，不像飞书那样是一张独立的卡片消息，所以这里发的
// 「卡片」= 一段 markdown 正文 + 一排按钮。
//
// **必须走被动回复**（带 replyTo）：主动消息的额度极紧，而审批通知本来就只该
// 在用户刚说过话的那条下面回。
//
// 平台限制（写死在这，不猜）：
//   - 最多 5 行 × 每行 5 个按钮；
//   - 按钮 label 超过 10 个字会被截断（这里按 rune 截，留一个省略号）；
//   - `action.permission` **必须显式给** `{type:2}`（所有人可点）。留空不是
//     「谁都能点」而是「谁也不许点」——按钮渲染正常、点得下去，客户端回一句
//     「无权限操作」，没有任何错误码。这是最难查的一类失败。
//   - `unsupport_tips` 平台要求必填（老版本客户端不支持按钮时显示它）。
//
// StartTyping 实现 TypingAdapter：QQ 单聊发送 msg_type=6 的「输入中」状态（最长 60 秒，
// 群聊无此接口）。只发一次，避免额外占用被动回复次数。
func (qqAdapter) StartTyping(b Bot, target SendTarget, _, replyTo string) func() {
	chatID := strings.TrimSpace(target.ChatID)
	if target.Kind != "single" || chatID == "" || strings.TrimSpace(replyTo) == "" {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		token, err := qqAccessToken(ctx, b)
		if err != nil {
			return
		}
		body := map[string]any{
			"msg_type": 6,
			"input_notify": map[string]any{
				"input_type":   1,
				"input_second": 60,
			},
		}
		applyQQPassive(body, replyTo, target.Kind)
		var out struct {
			ID string `json:"id"`
		}
		if err := qqDo(ctx, http.MethodPost, qqAPIBase+"/v2/users/"+chatID+"/messages", token, body, &out); err != nil && ctx.Err() == nil {
			log.Printf("机器人 QQ 输入状态发送失败（%s）: %v", b.Label, err)
		}
	}()
	var once sync.Once
	return func() { once.Do(cancel) }
}

func (qqAdapter) SendCard(ctx context.Context, b Bot, target SendTarget, card Card, replyTo string) (string, error) {
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	path := "/v2/users/" + target.ChatID + "/messages"
	if target.Kind == "group" {
		path = "/v2/groups/" + target.ChatID + "/messages"
	}
	body := qqCardBody(card, replyTo, target.Kind)
	var out struct {
		ID string `json:"id"`
	}
	if err := qqDo(ctx, http.MethodPost, qqAPIBase+path, token, body, &out); err != nil {
		return "", err
	}
	return out.ID, nil
}

// qqCardBody 拼一条带键盘的消息体。
//
// 单独一个函数是为了能直接断言形状：键盘写错了平台只会回一个笼统的
// `40011000 请求数据异常`，从那个错误码看不出是哪一层错了
// （与 qqMessageBody 同一个理由）。
func qqCardBody(card Card, replyTo, kind string) map[string]any {
	body := map[string]any{
		"msg_type": 2, // 2 = markdown（键盘只能挂在 markdown 上）
		"markdown": map[string]any{"content": qqCardMarkdown(card)},
	}
	applyQQPassive(body, replyTo, kind)
	if len(card.Buttons) > 0 {
		row := make([]any, 0, len(card.Buttons))
		for i, btn := range card.Buttons {
			row = append(row, qqButton(btn, i))
		}
		body["keyboard"] = map[string]any{
			"content": map[string]any{"rows": []any{map[string]any{"buttons": row}}},
		}
	}
	return body
}

// applyQQPassive 给消息体挂上被动回复字段；**额度用尽时什么也不挂**（改发主动消息）。
//
// 这是 dsh 的同一条规则：窗口关了或次数用尽还硬带 msg_id，平台会拒掉整条消息
// （`304103` / `40034128`），而用户那边表现为「机器人不回我」。主动消息虽然
// 有自己的频控，但至少发得出去。
func applyQQPassive(body map[string]any, replyTo, kind string) {
	if replyTo == "" {
		return
	}
	window, budget := qqWindowFor(kind)
	seq, ok := nextQQSeq(replyTo, window, budget)
	if !ok {
		return
	}
	body["msg_id"] = replyTo
	body["msg_seq"] = seq
}

// qqSeqs 记「某个被动回复 id 用到了第几个 msg_seq」。
//
// 平台按 `(msg_id, msg_seq)` 判重：同一条消息的第二次回复必须换一个 seq，否则
// 被拒成 `40054005 消息被去重`。**seq 是 QQ 唯一的幂等原语**（它没有飞书那种
// `uuid`），所以这里要真的记着，不能每次从头算。
var qqSeqs = struct {
	sync.Mutex
	m map[string]qqSeqState
}{m: map[string]qqSeqState{}}

// qqSeqState 是「某个被动回复 id 用了几次、什么时候开始用的」。
//
// **必须记时间**：窗口是从用户发消息算起的（群聊 5 分钟 / 单聊 60 分钟），
// 光记次数的话，一条一小时前的群消息在我们这里「还有额度」，带上去就会被平台
// 拒成 `40034005 回复消息 msg_id 已过期`——整条消息发不出去，而用户看到的
// 只是「机器人不回我」。踩过：`nextQQSeq` 曾经把 window 参数 `_ = window` 丢掉，
// 等于从来没判过窗口。
type qqSeqState struct {
	used int
	at   time.Time
}

// 被动回复的窗口与额度（单聊与群聊不同，这是平台事实，不是我们可以调的）。
const (
	// qqSeqBase 是第一条被动回复的 seq。**从 2 起**：平台把 seq=1 当默认值，
	// 我们自己再从 1 数一遍就会撞上去重。
	qqSeqBase        = 2
	qqGroupWindow    = 5 * time.Minute
	qqC2CWindow      = 60 * time.Minute
	qqGroupReplies   = 5
	qqC2CReplies     = 4
	qqSeqMaxEntries  = 256
	qqPassiveOnlyTTL = 61 * time.Minute
)

// nextQQSeq 返回该 id 的下一个回复序号，以及是否还能走被动回复。
//
// 返回 ok=false 表示**窗口关了或额度用尽**：调用方要改发主动消息（不带该 id），
// 否则平台会把这条回复拒掉（`304103` 消息 id 已过期 / `40034128` 次数超限）。
//
// window 与 budget 由聊天类型决定（群聊 5 分钟 / 5 次，单聊 60 分钟 / 4 次）。
func nextQQSeq(id string, window time.Duration, budget int) (int, bool) {
	if id == "" {
		return 0, false
	}
	qqSeqs.Lock()
	defer qqSeqs.Unlock()
	st := qqSeqs.m[id]
	// **窗口过了就整份作废，且这次不能再走被动回复**。
	//
	// 平台按「用户发消息」那一刻算窗口（单聊 60 分钟、群聊 5 分钟），过期的 msg_id
	// 带上去会被拒成 `40034005`——**整条消息发不出去**，不只是这次回复失败。
	// 注意不能「清零后当首次」：清零只该让计数作废，窗口本身已经关了就回不来，
	// 必须让调用方改发主动消息。
	if !st.at.IsZero() && time.Since(st.at) > window {
		delete(qqSeqs.m, id)
		return 0, false
	}
	// 额度用尽：不能再走被动回复（多回一次会被平台拒）。
	if st.used >= budget {
		return 0, false
	}
	if st.at.IsZero() {
		st.at = time.Now()
	}
	st.used++
	qqSeqs.m[id] = st
	if len(qqSeqs.m) > qqSeqMaxEntries {
		for k := range qqSeqs.m {
			delete(qqSeqs.m, k)
			if len(qqSeqs.m) <= qqSeqMaxEntries {
				break
			}
		}
	}
	return qqSeqBase + st.used - 1, true
}

// qqWindowFor 返回这类聊天的被动回复窗口与额度。
func qqWindowFor(kind string) (time.Duration, int) {
	if kind == "group" {
		return qqGroupWindow, qqGroupReplies
	}
	return qqC2CWindow, qqC2CReplies
}

// qqCardMarkdown 拼正文（标题加粗 + 正文）。
func qqCardMarkdown(card Card) string {
	out := ""
	if card.Title != "" {
		out = "**" + card.Title + "**\n"
	}
	return out + card.Body
}

// qqButton 把一个按钮编成 QQ 的 keyboard 按钮。
//
// `data` 里带的是**按钮 id 加一段载荷**（`id:payload` 的形状），点回来时平台把整串
// 放进 `data.resolved.button_data`。载荷是 JSON，由调用方决定（审批结论 / 作答）。
//
// index 是按钮在这一行里的位置，**必须参与 id**：平台要求同一键盘内的按钮 id
// 唯一，而提问卡片的几个选项按钮 `Allow` 全是 true——只按结论生成 id 的话
// 它们会全部叫 `a`，重复 id 的键盘会被平台拒（或者点哪个都回来同一个 id）。
func qqButton(btn CardButton, index int) map[string]any {
	style := 1 // 1 = 蓝
	if btn.Danger {
		style = 3 // 3 = 红字
	}
	id := "b" + strconv.Itoa(index)
	payload, _ := json.Marshal(qqButtonPayload{
		SessionID: btn.SessionID,
		RequestID: btn.RequestID,
		Allow:     btn.Allow,
		// **Answers 必须写进 payload**：提问卡片点回来靠它把答案拼回
		// `updatedInput`。漏了它，按钮点得动、回执也正常，但模型拿不到答案。
		Answers: btn.Answers,
	})
	return map[string]any{
		"id": id,
		"render_data": map[string]any{
			"label":         truncateRunes(btn.Text, 10),
			"visited_label": truncateRunes(btn.Text, 10),
			"style":         style,
		},
		"action": map[string]any{
			// 1 = 回调（产生 INTERACTION_CREATE）；0 是打开网页，2 是填输入框。
			"type": 1,
			// **必须显式给**：留空 = 谁也不许点（见 SendCard 的注释）。
			"permission": map[string]any{"type": 2},
			"data":       id + ":" + string(payload),
			// 平台必填：老客户端不支持按钮时显示这句。
			"unsupport_tips": btn.Text + "（当前 QQ 版本不支持此按钮）",
		},
	}
}

// qqButtonPayload 是塞进按钮 data 的载荷（点回来时原样带回）。
type qqButtonPayload struct {
	SessionID string `json:"s"`
	RequestID string `json:"r"`
	Allow     bool   `json:"a"`
	// Answers 是模型提问的作答（只有 AskUserQuestion 的按钮才有）。
	Answers map[string]string `json:"ans,omitempty"`
}

// UpdateCard 把一张已经点过的卡片换成结论。
//
// **QQ 不支持编辑已发出的消息**：消息接口只有 POST（发送）与 DELETE（撤回），
// 没有 PATCH。所以这里做两件事：先撤回原卡片，再发一条纯文字结论。
//
// 只撤不发的话，用户点完按钮那条消息就凭空消失了——看不到「已允许」也看不到
// 要审批的是什么，比留着一个点不动的按钮还糟。
//
// 撤回失败（消息可能已超时、或不是本应用发的）不致命：**结论仍然要发出去**，
// 那才是用户等的东西；按钮点不动了只是难看。
func (qqAdapter) UpdateCard(ctx context.Context, b Bot, target SendTarget, messageID, eventID string, card Card) error {
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return err
	}
	base := "/v2/users/" + target.ChatID + "/messages"
	if target.Kind == "group" {
		base = "/v2/groups/" + target.ChatID + "/messages"
	}
	var delErr error
	if messageID != "" {
		delErr = qqDo(ctx, http.MethodDelete, qqAPIBase+base+"/"+messageID, token, nil, nil)
	}
	// 结论用纯文本发（不带键盘）：这条消息不需要再被点。
	_, sendErr := qqSendText(ctx, b, target, qqCardMarkdown(card), eventID)
	if sendErr != nil {
		return sendErr
	}
	return delErr
}

// qqSendText 发一条纯文本（不走键盘），用于结论这类「说完就完」的消息。
//
// replyTo 是**被动回复**的凭据：可以是事件 id（`INTERACTION_CREATE` 的 id）或
// 消息 id。不带的话就是主动消息——主动额度极紧（未认证 5/qps 且 30/qpm），
// 「点了没反应」多半是这条被频控吞了。
func qqSendText(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	path := "/v2/users/" + target.ChatID + "/messages"
	if target.Kind == "group" {
		path = "/v2/groups/" + target.ChatID + "/messages"
	}
	body := map[string]any{"content": text, "msg_type": 0}
	if replyTo != "" {
		// 平台把「事件回复」与「消息回复」分成两个字段；这里给的可能是事件 id，
		// 用 event_id 才不会被判成「msg_id 无效或越权」（40034024）。
		body["event_id"] = replyTo
	}
	var out struct {
		ID string `json:"id"`
	}
	if err := qqDo(ctx, http.MethodPost, qqAPIBase+path, token, body, &out); err != nil {
		return "", err
	}
	return out.ID, nil
}

// ackInteraction 回应一次按钮点击。
//
// **必须回**：不回的话客户端一直转圈到超时（平台给 3 秒）。code 0 = 成功。
// 同一个 interaction_id 只能回一次，超时后失效。
func qqAckInteraction(ctx context.Context, b Bot, interactionID string) error {
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return err
	}
	return qqDo(ctx, http.MethodPut, qqAPIBase+"/interactions/"+interactionID, token, map[string]any{"code": 0}, nil)
}

// truncateRunes 按字符（不是字节）截断，超长时补一个省略号。
func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}

// SendMedia 实现 MediaAdapter：QQ 的媒体不能内联在正文里，必须两步：
//  1. `POST /v2/{groups|users}/{id}/files` 上传字节（base64 的 `file_data`，`srv_send_msg:false`），
//     拿回只在当前聊天有效的 `file_info`；
//  2. 发一条 `msg_type: 7` 的独立消息，`media: {file_info}`。
//
// 字段形状对照 dsh 的 QQ 适配器（`vendor/im/adapter-qq/src/api.ts` 与 `prepare.ts`）。
// 上传返回的 `ttl` 是 `file_info` 的有效期；我们立刻发送，不需要缓存。
// 发消息同样走 `applyQQPassive`：被动回复窗口/额度内的消息带 `msg_id` + `msg_seq`，
// 额度用尽改发主动消息（平台可能拒绝，错误交给上层）。
// qqDirectUploadMaxBytes 是 QQ 富媒体「直接上传二进制」的硬上限；超过要走分片上传
// （upload_prepare → 逐片 PUT → upload_part_finish → /files 带 upload_id 合并）。
const qqDirectUploadMaxBytes = 5 << 20

// qqChunkHashBytes 是分片上传请求里的 md5_10m 覆盖的前缀长度（官方文档：约 10MB）。
const qqChunkHashBytes = 10_024_320

func (qqAdapter) SendMedia(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error) {
	if len(media.Data) == 0 {
		return "", errors.New("bot/qq: 媒体内容为空")
	}
	chatID := strings.TrimSpace(target.ChatID)
	if chatID == "" {
		return "", errors.New("bot/qq: 缺少目标会话")
	}
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	seg := "users"
	if target.Kind == "group" {
		seg = "groups"
	}
	base := qqAPIBase + "/v2/" + seg + "/" + chatID
	fileType := 4
	if strings.HasPrefix(media.MediaType, "image/") {
		fileType = 1
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = "file"
		if fileType == 1 {
			name = "image.png"
		}
	}
	fileInfo := ""
	if len(media.Data) > qqDirectUploadMaxBytes {
		fileInfo, err = qqUploadChunked(ctx, base, token, media.Data, fileType, name)
		if err != nil {
			return "", qqArtifactHint(err)
		}
	} else {
		var up struct {
			FileInfo string `json:"file_info"`
			TTL      int    `json:"ttl"`
		}
		if err := qqDo(ctx, http.MethodPost, base+"/files", token, map[string]any{
			"file_type":    fileType,
			"file_name":    name,
			"file_data":    base64.StdEncoding.EncodeToString(media.Data),
			"srv_send_msg": false,
		}, &up); err != nil {
			return "", qqArtifactHint(err)
		}
		fileInfo = strings.TrimSpace(up.FileInfo)
	}
	if fileInfo == "" {
		return "", errors.New("bot/qq: 上传媒体没有返回 file_info")
	}
	body := map[string]any{
		"msg_type": 7,
		"media":    map[string]any{"file_info": fileInfo},
	}
	applyQQPassive(body, replyTo, target.Kind)
	var out struct {
		ID string `json:"id"`
	}
	if err := qqDo(ctx, http.MethodPost, base+"/messages", token, body, &out); err != nil {
		return "", qqArtifactHint(err)
	}
	return out.ID, nil
}

// qqArtifactHint 给文件上传 / 发送里几个常见且用户能处理的错误码补一句人话。
func qqArtifactHint(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "40093002"):
		return fmt.Errorf("%w（QQ 今日文件发送容量已用完，请明天再试）", err)
	case strings.Contains(msg, "850031"):
		return fmt.Errorf("%w（文件超过 QQ 大小上限）", err)
	case strings.Contains(msg, "40093001"):
		return fmt.Errorf("%w（QQ 文件上传失败，请稍后重试）", err)
	}
	return err
}

// qqUploadChunked 走 QQ 的推荐大文件流程上传本地字节，返回 file_info。
func qqUploadChunked(ctx context.Context, base, token string, data []byte, fileType int, name string) (string, error) {
	md5Full := md5.Sum(data)
	md5Prefix := md5.Sum(data[:min(len(data), qqChunkHashBytes)])
	sha1Full := sha1.Sum(data)
	var prep struct {
		UploadID  string          `json:"upload_id"`
		BlockSize json.RawMessage `json:"block_size"`
		Parts     []struct {
			Index        int             `json:"index"`
			PresignedURL string          `json:"presigned_url"`
			BlockSize    json.RawMessage `json:"block_size"`
		} `json:"parts"`
	}
	if err := qqDo(ctx, http.MethodPost, base+"/upload_prepare", token, map[string]any{
		"file_type": fileType,
		"file_name": name,
		"file_size": strconv.Itoa(len(data)),
		"md5":       hex.EncodeToString(md5Full[:]),
		"sha1":      hex.EncodeToString(sha1Full[:]),
		"md5_10m":   hex.EncodeToString(md5Prefix[:]),
	}, &prep); err != nil {
		return "", err
	}
	if strings.TrimSpace(prep.UploadID) == "" || len(prep.Parts) == 0 {
		return "", errors.New("bot/qq: upload_prepare 没有返回 upload_id 或分片列表")
	}
	parts := prep.Parts
	sort.SliceStable(parts, func(i, j int) bool { return parts[i].Index < parts[j].Index })
	defaultBlock := rawInt64(prep.BlockSize)
	offset := 0
	for i, part := range parts {
		if strings.TrimSpace(part.PresignedURL) == "" {
			return "", fmt.Errorf("bot/qq: 第 %d 个分片没有 presigned_url", i)
		}
		size := rawInt64(part.BlockSize)
		if size <= 0 {
			size = defaultBlock
		}
		if size <= 0 {
			// 没给分片大小时按剩余均分不靠谱；交给剩余全部（单分片）兜底。
			size = int64(len(data) - offset)
		}
		if offset >= len(data) {
			return "", errors.New("bot/qq: 分片列表比文件内容还多")
		}
		end := offset + int(size)
		if end > len(data) {
			end = len(data)
		}
		chunk := data[offset:end]
		if err := qqPutPresigned(ctx, part.PresignedURL, chunk); err != nil {
			return "", err
		}
		partMD5 := md5.Sum(chunk)
		if err := qqDo(ctx, http.MethodPost, base+"/upload_part_finish", token, map[string]any{
			"upload_id":  prep.UploadID,
			"part_index": part.Index,
			"block_size": strconv.Itoa(len(chunk)),
			"md5":        hex.EncodeToString(partMD5[:]),
		}, nil); err != nil {
			return "", err
		}
		offset = end
	}
	if offset != len(data) {
		return "", errors.New("bot/qq: 分片大小之和与文件大小不一致")
	}
	var merged struct {
		FileInfo string `json:"file_info"`
	}
	if err := qqDo(ctx, http.MethodPost, base+"/files", token, map[string]any{
		"file_type":    fileType,
		"file_name":    name,
		"upload_id":    prep.UploadID,
		"srv_send_msg": false,
	}, &merged); err != nil {
		return "", err
	}
	return strings.TrimSpace(merged.FileInfo), nil
}

func qqPutPresigned(ctx context.Context, url string, chunk []byte) error {
	resp, err := doRetry(ctx, qqHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, url, bytes.NewReader(chunk))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/qq: 上传分片: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<10))
		return fmt.Errorf("bot/qq: 上传分片被拒（%s）: %s", resp.Status, truncate(string(body), 200))
	}
	return nil
}

// rawInt64 解析 JSON 里可能是数字也可能是字符串的整数字段（QQ 文档把部分大小写成 string）。
func rawInt64(raw json.RawMessage) int64 {
	if len(raw) == 0 {
		return 0
	}
	var n int64
	if err := json.Unmarshal(raw, &n); err == nil {
		return n
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		if n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64); err == nil {
			return n
		}
	}
	return 0
}

func (qqAdapter) Send(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	token, err := qqAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	path := "/v2/users/" + target.ChatID + "/messages"
	if target.Kind == "group" {
		path = "/v2/groups/" + target.ChatID + "/messages"
	}
	send := func(body map[string]any) (string, error) {
		var out struct {
			ID string `json:"id"`
		}
		if err := qqDo(ctx, http.MethodPost, qqAPIBase+path, token, body, &out); err != nil {
			return "", err
		}
		return out.ID, nil
	}

	// 回复优先用 Markdown（msg_type=2）；平台对这个消息模型不开放时回退纯文本。
	// 40034090 是 dsh-im 实测的「不支持 Markdown 消息模型」拒绝码；其它错误不重复
	// 撞一次（会被当成内容违规或额度问题）。
	sendText := func(content string) (string, map[string]any, error) {
		body := qqMarkdownBody(content, replyTo, target.Kind)
		id, err := send(body)
		if err == nil {
			return id, body, nil
		}
		if strings.Contains(err.Error(), "40034090") {
			body = qqMessageBody(content, replyTo, target.Kind)
			id, err = send(body)
			return id, body, err
		}
		return "", body, err
	}

	id, body, err := sendText(text)
	if err == nil {
		return id, nil
	}

	// **被拒之后要能救回来**，而不是整条丢掉。三条实测会丢掉整段回答的码：
	//   - `40054007` 消息长度超限（上限未公开，见 replyMax 的注释）；
	//   - `40054010` 不允许发送 URL（模型爱贴链接）；
	//   - `40034006` 消息内容违规。
	// 前两条我们**自己就能改**：超长再切一半、URL 剥掉重发。第三条改不了，
	// 交给下面的日志。
	if retryText, ok := qqSalvage(err, text); ok {
		if id, retryBody, retryErr := sendText(retryText); retryErr == nil {
			return id, nil
		} else {
			// 第二次也失败：把**原始**错误交回去（那才是平台真正的原因）。
			err = retryErr
			body = retryBody
		}
	}

	// 主动消息（没有 msg_id）失败时要**说清是哪一类**：平台把原因藏在错误码里，
	// 而这几个码的处置方式完全不同（有的是群主去手机 QQ 开开关，有的是等配额）。
	// 不翻译的话日志只有一串 `40034105`，用户只会看到「机器人不回我」，
	// 而那一轮其实在 Web 端跑得好好的。
	if _, passive := body["msg_id"]; !passive {
		return "", fmt.Errorf("%w（%s）", err, qqActiveSendHint(err))
	}
	return "", err
}

// qqSalvage 针对「我们自己能修」的拒收，给出一份可以重发的正文。
//
// 只处理两条，且都**必须真的改变了内容**才返回 ok=true——否则就是拿一模一样的
// 请求再撞一次墙（白白消耗被动回复次数）。
//
//   - `40054007` 长度超限：切掉一半。上限未公开，二分退让比猜一个数字可靠。
//   - `40054010` 不允许发送 URL：把链接剥成纯文本（保留可读性，模型写的
//     `[标题](https://…)` 变成 `标题`，裸 URL 直接删掉）。
//
// `40034006` 内容违规不在这里：那是审核判定，改写反而可能更糟——原样报出去，
// 让用户知道这条回答被平台拦了。
func qqSalvage(err error, text string) (string, bool) {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "40054007"):
		runes := []rune(text)
		if len(runes) < 2 {
			return "", false
		}
		half := len(runes) / 2
		out := strings.TrimSpace(string(runes[:half]))
		if out == "" || out == text {
			return "", false
		}
		return out + "\n\n…（回复过长被 QQ 拒收，已截断，完整回答见 Web 端）", true
	case strings.Contains(msg, "40054010"):
		out := stripURLs(text)
		if out == "" || out == text {
			return "", false
		}
		return out, true
	}
	return "", false
}

// stripURLs 去掉正文里的链接，保留可读的那部分文字。
//
// QQ 对含 URL 的消息直接拒收（`40054010`），而模型回答里贴链接很常见。
// 剥掉比整条丢掉好：用户至少能看到结论。
func stripURLs(text string) string {
	// markdown 链接 `[标题](地址)` → 标题
	md := regexp.MustCompile(`\[([^\]]*)\]\((?:https?|mailto):[^)]*\)`)
	text = md.ReplaceAllString(text, "$1")
	// 裸 URL
	raw := regexp.MustCompile(`(?:https?|ftp)://\S+`)
	text = raw.ReplaceAllString(text, "")
	return strings.TrimSpace(text)
}

// qqActiveSendHint 把「主动消息失败」的错误码翻成一句能照做的提示。
//
// 码值来自官方「发送群聊消息」的错误码表。**分群聊 / 单聊**是因为两边的开关
// 位置不同：单聊在机器人的私聊设置里，群聊只有**群主**能在**手机 QQ 的群设置 →
// 机器人**里开（管理员不行），而开放平台上那个「允许主动发消息」管的是单聊。
//
// 认不出码时不猜原因：把原始错误交回去，比给一句错的指路好。
func qqActiveSendHint(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "40034105"):
		return "主动消息无权限：群聊要在**手机 QQ 的群设置 → 机器人**里由群主开启「主动消息」" +
			"（管理员开不了，且需要最新版 QQ）；单聊在机器人的私聊设置里开「允许主动发送消息」"
	case strings.Contains(msg, "40034100"):
		return "主动消息超过频控（群聊 60/qpm、每群 1000 条/天）"
	case strings.Contains(msg, "40034101"), strings.Contains(msg, "40054003"):
		return "机器人不是群成员：先把它拉进群"
	case strings.Contains(msg, "40054002"):
		return "机器人被禁言"
	case strings.Contains(msg, "40054016"):
		return "机器人已下线"
	}
	return "主动消息发送失败（平台未给出可识别的原因）"
}

// qqMessageBody 拼发送体。带 msg_id = **被动回复**：不需要单独申请主动消息配额，
// 也不受「用户可能关掉主动推送」影响。窗口是 60 分钟、每条消息最多 5 次。
//
// 单独一个函数是为了能直接断言「msg_id 有没有带上」：那个字段掉了不会报错，
// 只会在群里静默发不出去（主动消息没有额度时平台回 4xx，而我们只写日志）。
func qqMessageBody(text, replyTo, kind string) map[string]any {
	body := map[string]any{"content": text, "msg_type": 0}
	applyQQPassive(body, replyTo, kind)
	return body
}

// qqMarkdownBody 拼 Markdown 发送体（msg_type=2）。QQ 客户端按 Markdown 渲染
// 代码块 / 列表 / 粗体；平台不支持时 Send 会回退 qqMessageBody（纯文本）。
func qqMarkdownBody(text, replyTo, kind string) map[string]any {
	body := map[string]any{
		"msg_type": 2,
		"markdown": map[string]any{"content": text},
	}
	applyQQPassive(body, replyTo, kind)
	return body
}

// qqDo 发一个 OpenAPI 请求（Authorization: "QQBot <token>"）。
//
// 走 `doRetry`：TLS 握手偶发失败（`tls: error decoding message`，请求还没写出）
// 时会自动重试一次，见 retry.go 的文件头。**请求体在每次尝试时重新构造**——
// 字节流只能读一次，复用同一个 Reader 的话第二次发出去的是空包。
func qqDo(ctx context.Context, method, url, token string, in any, out any) error {
	var raw []byte
	if in != nil {
		raw, _ = json.Marshal(in)
	}
	resp, err := doRetry(ctx, qqHTTP, func(ctx context.Context) (*http.Request, error) {
		var rdr io.Reader
		if raw != nil {
			rdr = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(ctx, method, url, rdr)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "QQBot "+token)
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/qq: %s %s: %w", method, url, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/qq: %s %s 被拒（%s）: %s", method, url, resp.Status, truncate(string(body), 300)), resp.StatusCode)
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("bot/qq: 解析响应: %w", err)
		}
	}
	return nil
}

var qqMentionPlaceholderRE = regexp.MustCompile(`<@!?[^>]+>`)

// stripQQMention 去掉群消息里的 `<@!123456>` / `<@123456>` 前缀。
func stripQQMention(s string) string {
	for {
		start := strings.Index(s, "<@")
		if start != 0 {
			break
		}
		end := strings.IndexByte(s, '>')
		if end < 0 {
			break
		}
		s = strings.TrimSpace(s[end+1:])
	}
	return s
}
