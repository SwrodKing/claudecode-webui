// 钉钉企业内部机器人的 Stream 模式适配器。
//
// 协议（open-dingtalk.github.io 的「协议描述」）分三步：
//  1. POST https://api.dingtalk.com/v1.0/gateway/connections/open
//     {clientId, clientSecret, subscriptions:[{topic:"/v1.0/im/bot/messages/get",type:"CALLBACK"},
//     {topic:"*",type:"EVENT"}]} → {endpoint, ticket}
//  2. 用 endpoint + "?ticket=..." 连 WebSocket，收到 {type:"SYSTEM", headers:{topic:"ping"},
//     data:"{\"opaque\":...}"} 时原样回一个 code:200 的 data{"opaque":同值}；
//     topic:"disconnect" 表示服务端要断开（回应后我们会收到 EOF，Run 返回 nil）。
//  3. CALLBACK 推送的 data 是**一个 JSON 字符串**，里面是机器人消息回调；
//     收到后回 ACK（code:200 + messageId 不再随 data 下发）。
//
// 发消息走 OpenAPI `POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend`
// （单聊）与 `/v1.0/robot/groupMessages/send`（群聊）。两者都需要 access_token：
// `POST https://api.dingtalk.com/v1.0/oauth2/accessToken` {appKey, appSecret}。
package bot

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// 接口地址；做成变量是为了单测能替换成 httptest 地址。
var (
	dingtalkGatewayOpen  = "https://api.dingtalk.com/v1.0/gateway/connections/open"
	dingtalkOAuth        = "https://api.dingtalk.com/v1.0/oauth2/accessToken"
	dingtalkGroupSend    = "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
	dingtalkOTOSend      = "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend"
	dingtalkFileDownload = "https://api.dingtalk.com/v1.0/robot/messageFiles/download"
	dingtalkMediaUpload  = "https://oapi.dingtalk.com/media/upload"
	dingtalkLegacyToken  = "https://oapi.dingtalk.com/gettoken"
)

const (
	dingtalkBotTopic = "/v1.0/im/bot/messages/get"
	// dingtalkMediaUploadMaxBytes 是 oapi media/upload 的硬上限（图片与文件都是 20MB）。
	dingtalkMediaUploadMaxBytes = 20 << 20
)

type dingtalkAdapter struct{}

func init() { registerAdapter(PlatformDingtalk, dingtalkAdapter{}) }

var dingtalkHTTP = &http.Client{Timeout: 30 * time.Second}

type dingtalkTicket struct {
	Endpoint string `json:"endpoint"`
	Ticket   string `json:"ticket"`
}

// dingtalkFrame 是 Stream 通道上的推送与响应共用的信封。
type dingtalkFrame struct {
	SpecVersion string            `json:"specVersion,omitempty"`
	Type        string            `json:"type,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	Data        string            `json:"data,omitempty"`
	Code        int               `json:"code,omitempty"`
	Message     string            `json:"message,omitempty"`
}

// dingtalkMessage 是 `/v1.0/im/bot/messages/get` 回调里的 data（只取用得到的字段）。
//
// 媒体（图片 / 文件 / 富文本 / 引用）**只记下载码**：字节要拿 access_token 去
// `POST /v1.0/robot/messageFiles/download` 换临时链接再下载（见 FetchMedia）。
type dingtalkMessage struct {
	ConversationID    string `json:"conversationId"`
	ConversationType  string `json:"conversationType"` // "1" 单聊，"2" 群聊
	ConversationTitle string `json:"conversationTitle"`
	MsgID             string `json:"msgId"`
	SenderNick        string `json:"senderNick"`
	// SenderStaffID 是发送人的 userId：**单聊回复唯一的寻址方式**（见 Send）。
	SenderStaffID string `json:"senderStaffId"`
	// SenderID 是部分事件（外部联系人 / 非企业成员）里才有的发送者 id，用于兜底
	// 让访问白名单能识别发送人；为空时以 SenderStaffID 为准。
	SenderID string `json:"senderId"`
	MsgType  string `json:"msgtype"`
	// RobotCode 是机器人编码，取媒体时要原样带上（平台按它核对下载码的归属）。
	RobotCode string       `json:"robotCode"`
	Text      dingtalkText `json:"text"`
	// DownloadCode 是图片 / 语音 / 视频 / 文件消息的临时下载码。
	DownloadCode string `json:"downloadCode"`
	// PictureDownloadCode 是图片消息的**另一个**下载码字段。
	//
	// 两个名字都真实存在，平台按场景给其中一个（实测与多个社区实现一致）：
	// 只认 `downloadCode` 时，图片消息会拿到空串，然后被当成「没有内容」整条丢掉——
	// 症状正是「单聊发图不能唤醒对话」，而日志一片安静。见 dingtalkDownloadCode。
	PictureDownloadCode string `json:"pictureDownloadCode"`
	// FileName 只在文件消息里有。
	FileName string `json:"fileName"`
	// Content 是富文本消息的载体：`{"richText":[{text|downloadCode, type}, …]}`。
	Content struct {
		RichText []dingtalkRichItem `json:"richText"`
	} `json:"content"`
	CreateAt int64 `json:"createAt"`
}

// dingtalkText 是 `text` 字段。它既是文本消息的正文载体，也是**引用回复**的载体。
type dingtalkText struct {
	Content string `json:"content"`
	// IsReplyMsg 表示这条是「引用某条消息」发出的（群里长按 → 引用 → @机器人）。
	IsReplyMsg bool `json:"isReplyMsg"`
	// RepliedMsg 是被引用的那条消息。
	//
	// **引用图片就藏在这里**：引用回复的 `msgtype` 是 `text`（正文是用户新打的那句话），
	// 被引用的图片在 `repliedMsg.content.downloadCode` 里。不读它的话，模型只能看到
	// 「这张图是什么问题」而没有图——用户以为发了图，实际只到了半句话。
	RepliedMsg *dingtalkRepliedMsg `json:"repliedMsg"`
}

// dingtalkRepliedMsg 是被引用的那条消息。
//
// 形状按被引用消息的 `msgType` 变（实测：picture 用 content.downloadCode /
// pictureDownloadCode；file 用 content.{fileName,downloadCode}；text 的 content
// 可能是字符串，也可能是 `{text}`；richText 的图片在 content.richText 里）。
// 这里用 RawMessage 接住，再按 msgType 分派——写死一种形状的话，
// 其它类型的引用会**静默变成空**。
type dingtalkRepliedMsg struct {
	MsgType    string          `json:"msgType"`
	MsgID      string          `json:"msgId"`
	SenderID   string          `json:"senderId"`
	SenderNick string          `json:"senderNick"`
	CreatedAt  int64           `json:"createdAt"`
	Content    json.RawMessage `json:"content"`
}

// dingtalkRichItem 是富文本（richText）里的一个节点。
type dingtalkRichItem struct {
	Text                string `json:"text"`
	DownloadCode        string `json:"downloadCode"`
	PictureDownloadCode string `json:"pictureDownloadCode"`
	Type                string `json:"type"`
}

// dingtalkMediaName 给没有 fileName 的语音 / 视频消息补一个默认名（钉钉不带文件名）。
func dingtalkMediaName(msgType string) string {
	switch msgType {
	case "audio", "voice":
		return "audio"
	case "video":
		return "video.mp4"
	}
	return "file"
}

// dingtalkDownloadCode 取一个媒体节点的下载码。
//
// **两个字段名都要认**：`downloadCode` 与 `pictureDownloadCode` 在不同场景下分别出现，
// 只认一个就是「图片消息整条收不到」。这是本文件里最容易踩空的一处——失败时不报错，
// 只是 `Media` 为空、消息被当成「没有内容」丢掉。
func dingtalkDownloadCode(a, b string) string {
	return firstNonEmpty(a, b)
}

// dingtalkContentOf 从回调里解出正文与媒体。
//
// 四种消息形状（见钉钉「接收消息的消息协议」）：
//   - `text`：`text.content`；**引用回复也是 text**，被引用的消息在 `text.repliedMsg`；
//   - `picture` / `file`：顶层下载码（文件另有 `fileName`）；
//   - `richText`：`content.richText[]`，每项要么是文字，要么是图片。
//
// 语音 / 视频的下载码也在这里出现，**按 file 收**（对齐 dsh：语音 / 视频同样落成
// 只读副本，模型拿到路径自己处理）。它们的形状与 `file` 一样（顶层 downloadCode），
// 只是没有 fileName——按消息类型补一个默认名。
func dingtalkContentOf(m dingtalkMessage) (string, []Media) {
	robotCode := firstNonEmpty(m.RobotCode, "")
	switch m.MsgType {
	case "", "text":
		text := trimLeadingAt(strings.TrimSpace(m.Text.Content))
		// 引用回复：正文是用户新打的那句，被引用的内容要一起带上，
		// 否则模型只看到「这张图是什么问题」而根本没有图。
		quotedText, quotedMedia := dingtalkRepliedOf(m.Text.RepliedMsg, robotCode)
		media := quotedMedia
		if quotedText != "" {
			// 引用内容写成一段明确的上下文，而不是拼进正文：模型要能分清
			// 「用户现在问的」与「他在引用的」。
			text = strings.TrimSpace(text + "\n\n（引用的消息：" + quotedText + "）")
		}
		// **兜底**：`msgtype` 缺失但顶层带了下载码，说明这其实是一条媒体消息
		// （平台文档把 `msgtype` 标成必填，但推送形态并不总带）。只按 text 解
		// 的话媒体会被悄悄丢掉，而正文恰好也是空——整条消息消失。
		if code := dingtalkDownloadCode(m.DownloadCode, m.PictureDownloadCode); code != "" {
			media = append(media, Media{Kind: MediaImage, Name: "image", DownloadCode: code, RobotCode: robotCode})
		}
		return text, media
	case "picture":
		code := dingtalkDownloadCode(m.DownloadCode, m.PictureDownloadCode)
		if code == "" {
			// **拿不到下载码也要让消息进对话**。
			//
			// 以前这里返回空 → 正文空、媒体空 → 被判「没有内容」整条丢掉，用户看到的
			// 就是「单聊只发图片，机器人不回复」。占位文案让这一轮照常跑起来：
			// 模型至少知道「他发了一张图，但我们拿不到」，可以回一句让用户重发或改用文字。
			// 回归：TestDingtalkPictureWithoutDownloadCodeStillDelivers。
			return "[图片]（钉钉没有给出这张图的下载码，无法读取内容）", nil
		}
		return "", []Media{{Kind: MediaImage, Name: "image", DownloadCode: code, RobotCode: robotCode}}
	case "file", "audio", "voice", "video":
		if m.DownloadCode == "" {
			return "", nil
		}
		return "", []Media{{
			Kind: MediaFile, Name: firstNonEmpty(m.FileName, dingtalkMediaName(m.MsgType)),
			DownloadCode: m.DownloadCode, RobotCode: robotCode,
		}}
	case "richText":
		var (
			paras []string
			media []Media
		)
		for _, item := range m.Content.RichText {
			if code := dingtalkDownloadCode(item.DownloadCode, item.PictureDownloadCode); code != "" {
				// 富文本里只有 picture 会被收：其余类型没有进对话的路（见上面的注释）。
				if item.Type == "picture" {
					media = append(media, Media{Kind: MediaImage, Name: "image", DownloadCode: code, RobotCode: robotCode})
				}
				continue
			}
			if s := strings.TrimSpace(item.Text); s != "" {
				paras = append(paras, s)
			}
		}
		return trimLeadingAt(strings.Join(paras, "\n")), media
	}
	return "", nil
}

// dingtalkRepliedOf 解被引用的那条消息，返回它的可读描述与媒体。
//
// `repliedMsg.content` 的形状按 `msgType` 变，**不能写死一种**：
//   - `picture`：`{downloadCode}` 或 `{pictureDownloadCode}`；
//   - `file`：`{fileName, downloadCode}`；
//   - `text`：字符串，或 `{text}`（版本差异）；
//   - `richText`：`{richText:[…]}`，图片段带下载码；
//   - 其它：任意 JSON，退化成一段截断的摘要。
//
// 引用里的图片同样要取（用户的用法就是「引用一张图 + 问一句」），所以这里返回
// Media 而不是一句 `[图片]` 占位——占位的话模型看不到图，等于没引用。
func dingtalkRepliedOf(r *dingtalkRepliedMsg, robotCode string) (string, []Media) {
	if r == nil || strings.TrimSpace(r.MsgType) == "" {
		return "", nil
	}
	switch r.MsgType {
	case "picture":
		var c struct {
			DownloadCode        string `json:"downloadCode"`
			PictureDownloadCode string `json:"pictureDownloadCode"`
		}
		_ = json.Unmarshal(r.Content, &c)
		if code := dingtalkDownloadCode(c.DownloadCode, c.PictureDownloadCode); code != "" {
			return "", []Media{{Kind: MediaImage, Name: "image", DownloadCode: code, RobotCode: robotCode}}
		}
		return "一张图片", nil
	case "file":
		var c struct {
			FileName     string `json:"fileName"`
			DownloadCode string `json:"downloadCode"`
		}
		_ = json.Unmarshal(r.Content, &c)
		name := firstNonEmpty(c.FileName, "文件")
		if c.DownloadCode != "" {
			return "", []Media{{Kind: MediaFile, Name: name, DownloadCode: c.DownloadCode, RobotCode: robotCode}}
		}
		return name, nil
	case "richText":
		var c struct {
			RichText []dingtalkRichItem `json:"richText"`
		}
		_ = json.Unmarshal(r.Content, &c)
		var (
			paras []string
			media []Media
		)
		for _, item := range c.RichText {
			if code := dingtalkDownloadCode(item.DownloadCode, item.PictureDownloadCode); code != "" {
				if item.Type == "picture" {
					media = append(media, Media{Kind: MediaImage, Name: "image", DownloadCode: code, RobotCode: robotCode})
				}
				continue
			}
			if s := strings.TrimSpace(item.Text); s != "" {
				paras = append(paras, s)
			}
		}
		return strings.Join(paras, " "), media
	case "text":
		// 两种形态都见过：裸字符串，或 `{"text":"…"}`。
		var s string
		if err := json.Unmarshal(r.Content, &s); err == nil {
			return strings.TrimSpace(s), nil
		}
		var o struct {
			Text string `json:"text"`
		}
		_ = json.Unmarshal(r.Content, &o)
		return strings.TrimSpace(o.Text), nil
	}
	// 认不出的类型：给一段摘要而不是丢掉整条引用（用户至少要能看到「他引用了什么」）。
	return truncate(string(r.Content), 120), nil
}

func (dingtalkAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
	// 凭据可以是空的（先保存、再扫码绑定）：显式包 ErrAuth，supervisor 见到就不再
	// 重连——否则会拿空 clientId 去注册连接，被平台拒成 400 后反复重试。
	if b.AppID == "" || b.Secret == "" {
		return noCredentials(PlatformDingtalk)
	}
	onState(StateConnecting, "")
	body := map[string]any{
		"clientId":     b.AppID,
		"clientSecret": b.Secret,
		"subscriptions": []map[string]string{
			{"topic": "*", "type": "EVENT"},
			{"topic": dingtalkBotTopic, "type": "CALLBACK"},
		},
		"ua": "ccweb-dsh-bot/1.0",
	}
	raw, _ := json.Marshal(body)
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, dingtalkGatewayOpen, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/dingtalk: 注册连接: %w", err)
	}
	defer resp.Body.Close()
	ticketBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return withAuth(fmt.Errorf("bot/dingtalk: 注册连接被拒（%s）: %s", resp.Status, truncate(string(ticketBody), 200)), resp.StatusCode)
	}
	var tk dingtalkTicket
	if err := json.Unmarshal(ticketBody, &tk); err != nil || tk.Endpoint == "" || tk.Ticket == "" {
		return fmt.Errorf("bot/dingtalk: 连接凭证无法解析: %s", truncate(string(ticketBody), 200))
	}
	sep := "?"
	if strings.Contains(tk.Endpoint, "?") {
		sep = "&"
	}
	ws, err := dialWebSocket(tk.Endpoint+sep+"ticket="+tk.Ticket, 30*time.Second)
	if err != nil {
		return err
	}
	defer ws.Close()
	onState(StateOnline, "")

	// 探活：钉钉的 `SYSTEM/ping` 是服务端下发的，客户端只能被动回；链路静默黑洞时
	// 读循环会一直阻塞在 ReadMessage 上（直到内核 TCP 超时），界面却还写着「已连接」。
	// 自己每 30 秒发一次 ping、10 秒内要看到 pong，超时就断开让 supervisor 重连。
	kaCtx, kaCancel := context.WithCancel(ctx)
	defer kaCancel()
	pong := make(chan struct{}, 1)
	go func() {
		if err := keepAlive(kaCtx, ws, 30*time.Second, 10*time.Second, pong); err != nil {
			// 关连接而不是只取消 ctx：读循环阻塞在 ReadMessage 上，不关它不会醒。
			_ = ws.Close()
		}
	}()
	// 停止时（Reload / Stop）也要把读循环从 ReadMessage 上踢下来：光取消 ctx
	// 不关连接，就得等到读超时才退出，而 Stop() 会一直等这条 goroutine。
	go func() {
		<-kaCtx.Done()
		_ = ws.Close()
	}()

	// 连接上的读循环：每条推送处理完立即回 ACK（fire-and-forget 也不受影响）。
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		// 读超时要比探活宽松：服务端可能长时间没有推送（群里没人说话），
		// 那不代表连接死了——判活交给 ping/pong，这里只兜「内核层面也没动静」。
		ws.SetReadDeadline(time.Now().Add(3 * time.Minute))
		op, payload, err := ws.ReadMessage(1 << 20)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("bot/dingtalk: 读推送: %w", err)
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
			return nil
		default:
			continue
		}
		var frame dingtalkFrame
		if err := json.Unmarshal(payload, &frame); err != nil {
			continue
		}
		topic := frame.Headers["topic"]
		switch {
		case frame.Type == "SYSTEM" && topic == "ping":
			var ping struct {
				Opaque string `json:"opaque"`
			}
			_ = json.Unmarshal([]byte(frame.Data), &ping)
			data, _ := json.Marshal(map[string]string{"opaque": ping.Opaque})
			ack := dingtalkFrame{Code: 200, Headers: map[string]string{"contentType": "application/json", "messageId": frame.Headers["messageId"]}, Message: "OK", Data: string(data)}
			raw, _ := json.Marshal(ack)
			_ = ws.WriteText(raw)
			continue
		case frame.Type == "SYSTEM" && topic == "disconnect":
			// 平台要断：回应后等它关 TCP，这里直接返回 nil，让 supervisor 重连。
			return nil
		case frame.Type == "CALLBACK" && topic == dingtalkBotTopic:
			var m dingtalkMessage
			if err := json.Unmarshal([]byte(frame.Data), &m); err != nil || m.MsgID == "" {
				continue
			}
			kind := dingtalkKind(m.ConversationType)
			text, media := dingtalkContentOf(m)
			if text != "" || len(media) > 0 {
				onMsg(Inbound{
					ChatID:   m.ConversationID,
					Kind:     kind,
					SenderID: firstNonEmpty(m.SenderStaffID, m.SenderID),
					Title:    firstNonEmpty(m.ConversationTitle, m.SenderNick),
					MsgID:    m.MsgID,
					Text:     text,
					Media:    media,
					At:       time.UnixMilli(m.CreateAt),
				})
			} else if m.MsgType != "" && m.MsgType != "text" {
				// 非文本消息却解不出任何内容：**这是异常，必须留痕**。
				//
				// 以前这条路径是完全静默的——用户发图、机器人一声不吭、日志也干净，
				// 只能靠猜。这里打一行原始载荷（截断），排障时一眼能看出是
				// 「下载码在别的字段名里」还是「这个类型我们根本不认」。
				//
				// 只在解不出来时打：正常消息不进日志（约定 9）。
				log.Printf("机器人收到钉钉 %s 消息但解不出内容（bot=%s msg=%s）: %s",
					m.MsgType, b.ID, m.MsgID, truncate(frame.Data, 600))
			}
			data, _ := json.Marshal(map[string]any{"response": nil})
			ack := dingtalkFrame{Code: 200, Headers: map[string]string{"contentType": "application/json", "messageId": frame.Headers["messageId"]}, Message: "OK", Data: string(data)}
			raw, _ := json.Marshal(ack)
			_ = ws.WriteText(raw)
		}
	}
}

// FetchMedia 取回钉钉消息里的一个媒体文件。
//
// 两步，缺一不可：
//  1. `POST /v1.0/robot/messageFiles/download` {downloadCode, robotCode} →
//     `{downloadUrl}`（临时链接，**不是**文件本身）；
//  2. GET 那个 downloadUrl 拿字节。
//
// `robotCode` 取消息体里的那个，不拿 AppID 顶替：平台按它核对「这个 downloadCode
// 是不是这个机器人收到的」，对不上报 `invalidParameter.robotCode.auth`——那个码
// 看不出是哪一层错了。只有消息体里确实没有（自定义机器人）时才回落到 AppID。
//
// 返回的 downloadUrl 文件名是 `xxx.file`（平台不保留扩展名，文档明说要开发者自己
// 换），所以类型判定一律靠响应头与字节嗅探，不靠文件名。
func (dingtalkAdapter) FetchMedia(ctx context.Context, b Bot, m Media, limit int) ([]byte, string, error) {
	if m.DownloadCode == "" {
		return nil, "", fmt.Errorf("缺少 downloadCode")
	}
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return nil, "", err
	}
	robotCode := firstNonEmpty(m.RobotCode, b.AppID)
	raw, _ := json.Marshal(map[string]string{"downloadCode": m.DownloadCode, "robotCode": robotCode})
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, dingtalkFileDownload, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-acs-dingtalk-access-token", token)
		return req, nil
	})
	if err != nil {
		return nil, "", fmt.Errorf("bot/dingtalk: 换下载链接: %w", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return nil, "", withAuth(fmt.Errorf("bot/dingtalk: 换下载链接被拒（%s）: %s", resp.Status, truncate(string(out), 200)), resp.StatusCode)
	}
	var link struct {
		DownloadURL string `json:"downloadUrl"`
	}
	if err := json.Unmarshal(out, &link); err != nil || link.DownloadURL == "" {
		return nil, "", fmt.Errorf("bot/dingtalk: 下载链接无法解析: %s", truncate(string(out), 200))
	}
	// 临时链接是预签名的，**不要再带 x-acs-dingtalk-access-token**：
	// 它在 OSS 那边是未知头，某些情况下会被当成签名冲突。
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	return downloadMedia(ctx, link.DownloadURL, nil, limit)
}

// Send 用机器人身份往聊天发一条 markdown 消息。
// replyTo 用不上：钉钉的回调是 fire-and-forget，发消息按会话定位，没有「被动回复」
// 这个概念（也就没有被动回复才有的配额限制）。
//
// **单聊与群聊不是同一个接口**，而且寻址方式也不同：
//   - 群聊 `groupMessages/send` 认 `openConversationId`，同时要求 robotCode 已经是
//     这个群里的机器人；
//   - 单聊 `oToMessages/batchSend` 认 **userIds**（人的 userId），不认 conversationId。
//
// 以前两者都走 groupMessages/send + conversationId，群聊没事，单聊每条都被平台拒成
// `resource.not.found: robot 不存在`——用户看到的就是「面板里有消息，钉钉那边机器人
// 一声不吭」。见坑库 bots.md。
func (dingtalkAdapter) Send(ctx context.Context, b Bot, target SendTarget, text, _ string) (string, error) {
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	msgParam := mustJSON(map[string]string{"title": "Claude Code", "text": dingtalkMarkdown(text)})
	url, body, err := dingtalkSendRequest(b, target, msgParam)
	if err != nil {
		return "", err
	}
	out, err := dingtalkPost(ctx, url, token, body)
	if err != nil {
		return "", err
	}
	if target.Kind == "single" {
		if err := dingtalkCheckOTO(out, target.UserID); err != nil {
			return "", err
		}
	}
	return out.ProcessQueryKey, nil
}

// SendMedia 实现 MediaAdapter：钉钉的图片不能内联在 markdown 里，需要两步：
//  1. `POST https://oapi.dingtalk.com/media/upload?access_token=…&type=image`
//     上传本地图片（multipart 字段名 `media`），拿回 `media_id`；
//  2. 用机器人消息接口发 `msgKey=sampleImageMsg`，`msgParam={"photoURL":"<media_id>"}`
//     （`photoURL` 也可以填公网 URL，但我们的图片在工作区里，只能走 media_id）。
//
// 单聊/群聊路由复用 dingtalkSendRequestWithKey（单聊必须走 oToMessages/batchSend +
// userIds，群聊走 groupMessages/send + openConversationId）。
//
// **新旧两套 token 不通用**：oapi 的 media/upload 文档要求用旧版 gettoken 的
// access_token，而机器人发送接口用新版 oauth2/accessToken。这里上传优先取旧版
// token，取不到或上传报鉴权错误时再退回新版 token 重试一次；发送始终用新版 token。
func (dingtalkAdapter) SendMedia(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, _ string) (string, error) {
	isImage := strings.HasPrefix(strings.TrimSpace(media.MediaType), "image/")
	kind := "图片"
	uploadType := "image"
	if !isImage {
		kind = "文件"
		uploadType = "file"
	}
	if len(media.Data) == 0 {
		return "", fmt.Errorf("bot/dingtalk: %s内容为空", kind)
	}
	if len(media.Data) > dingtalkMediaUploadMaxBytes {
		return "", fmt.Errorf("bot/dingtalk: %s超过钉钉媒体上传上限（%d MB）", kind, dingtalkMediaUploadMaxBytes>>20)
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		if isImage {
			name = "image.png"
		} else {
			name = "file"
		}
	}
	sendToken, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	uploadToken, legacyErr := dingtalkLegacyAccessToken(ctx, b)
	if legacyErr != nil {
		uploadToken = sendToken
	}
	mediaID, err := dingtalkUploadMediaAs(ctx, uploadToken, media, uploadType, name)
	if err != nil && uploadToken != sendToken && isDingtalkAuthFailure(err) {
		if id2, err2 := dingtalkUploadMediaAs(ctx, sendToken, media, uploadType, name); err2 == nil {
			mediaID, err = id2, nil
		}
	}
	if err != nil {
		return "", err
	}
	var msgKey string
	var msgParam string
	if isImage {
		msgKey = "sampleImageMsg"
		msgParam = mustJSON(map[string]string{"photoURL": mediaID})
	} else {
		msgKey = "sampleFile"
		msgParam = mustJSON(map[string]string{
			"mediaId":  mediaID,
			"fileName": name,
			"fileType": strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), "."),
		})
	}
	url, body, err := dingtalkSendRequestWithKey(b, target, msgKey, msgParam)
	if err != nil {
		return "", err
	}
	out, err := dingtalkPost(ctx, url, sendToken, body)
	if err != nil {
		return "", err
	}
	if target.Kind == "single" {
		if err := dingtalkCheckOTO(out, target.UserID); err != nil {
			return "", err
		}
	}
	return out.ProcessQueryKey, nil
}

// dingtalkLegacyAccessToken 取旧版 oapi 的 access_token（GET /gettoken）。
//
// 与新版 oauth2/accessToken 分开缓存：两者不通用，混用会得到 40014（token 无效）。
// secret 在 query 里，错误文本必须洗掉它再返回。
func dingtalkLegacyAccessToken(ctx context.Context, b Bot) (string, error) {
	if b.AppID == "" || b.Secret == "" {
		return "", noCredentials(PlatformDingtalk)
	}
	key := "legacy\x00" + b.AppID + "\x00" + b.Secret
	dingtalkTokens.Lock()
	if t, ok := dingtalkTokens.cache[key]; ok && time.Now().Before(t.exp) {
		dingtalkTokens.Unlock()
		return t.token, nil
	}
	dingtalkTokens.Unlock()

	q := url.Values{}
	q.Set("appkey", b.AppID)
	q.Set("appsecret", b.Secret)
	u := dingtalkLegacyToken + "?" + q.Encode()
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	})
	if err != nil {
		return "", fmt.Errorf("bot/dingtalk: 换取旧版 access_token: %s", scrubToken(err.Error(), b.Secret))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return "", withAuth(fmt.Errorf("bot/dingtalk: 换取旧版 access_token 被拒（%s）: %s", resp.Status, truncate(scrubToken(string(body), b.Secret), 200)), resp.StatusCode)
	}
	var t struct {
		ErrCode     int    `json:"errcode"`
		ErrMsg      string `json:"errmsg"`
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &t); err != nil || t.AccessToken == "" {
		return "", fmt.Errorf("bot/dingtalk: 旧版 access_token 无法解析: %s", truncate(scrubToken(string(body), b.Secret), 200))
	}
	if t.ErrCode != 0 {
		return "", fmt.Errorf("bot/dingtalk: 旧版 access_token 被拒（%d: %s）", t.ErrCode, t.ErrMsg)
	}
	ttl := time.Duration(t.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = time.Hour
	}
	exp := time.Now().Add(ttl - 2*time.Minute)
	dingtalkTokens.Lock()
	dingtalkTokens.cache[key] = cachedToken{token: t.AccessToken, exp: exp}
	dingtalkTokens.Unlock()
	return t.AccessToken, nil
}

// dingtalkUploadMedia 用 oapi media/upload 上传一张图片，返回 media_id。
func dingtalkUploadMedia(ctx context.Context, token string, media OutboundMedia) (string, error) {
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = "image.png"
	}
	return dingtalkUploadMediaAs(ctx, token, media, "image", name)
}

// dingtalkUploadMediaAs 上传图片或文件，返回 media_id。uploadType 是 oapi 的
// `type=` 参数（image / file）；文件消息随后用 `sampleFile` 发送。
func dingtalkUploadMediaAs(ctx context.Context, token string, media OutboundMedia, uploadType, name string) (string, error) {
	if token == "" {
		return "", fmt.Errorf("bot/dingtalk: 缺少 access_token")
	}
	kind := "图片"
	if uploadType == "file" {
		kind = "文件"
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	name = strings.TrimSpace(name)
	if name == "" {
		if uploadType == "file" {
			name = "file"
		} else {
			name = "image.png"
		}
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="media"; filename="%s"`, strings.ReplaceAll(strings.ReplaceAll(name, `"`, `\"`), "\r", "")))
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
	endpoint := dingtalkMediaUpload + "?access_token=" + url.QueryEscape(token) + "&type=" + url.QueryEscape(uploadType)
	bodyBytes := buf.Bytes()
	contentType := w.FormDataContentType()
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		return req, nil
	})
	if err != nil {
		return "", fmt.Errorf("bot/dingtalk: 上传%s: %s", kind, scrubToken(err.Error(), token))
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return "", withAuth(fmt.Errorf("bot/dingtalk: 上传%s被拒（%s）: %s", kind, resp.Status, truncate(scrubToken(string(out), token), 200)), resp.StatusCode)
	}
	var r struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		MediaID string `json:"media_id"`
		Type    string `json:"type"`
	}
	if err := json.Unmarshal(out, &r); err != nil {
		return "", fmt.Errorf("bot/dingtalk: 上传%s响应无法解析: %s", kind, truncate(scrubToken(string(out), token), 200))
	}
	if r.ErrCode != 0 {
		return "", fmt.Errorf("bot/dingtalk: 上传%s被拒（%d: %s）", kind, r.ErrCode, r.ErrMsg)
	}
	if strings.TrimSpace(r.MediaID) == "" {
		return "", fmt.Errorf("bot/dingtalk: 上传%s没有返回 media_id: %s", kind, truncate(scrubToken(string(out), token), 200))
	}
	return r.MediaID, nil
}

func isDingtalkAuthFailure(err error) bool {
	msg := err.Error()
	for _, needle := range []string{"40001", "40014", "41001", "42001", "401", "403"} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}

// dingtalkSendRequest 决定「这条消息发到哪个接口、带什么请求体」。
//
// 单独一个纯函数是为了能直接断言路由：单聊走成 groupMessages/send 不会报参数错，
// 只会被平台拒成 `resource.not.found: robot 不存在`，日志里像一次网络抖动，
// 用户那边是「机器人一声不吭」。与 qqMessageBody 同一个理由。
func dingtalkSendRequest(b Bot, target SendTarget, msgParam string) (string, map[string]any, error) {
	return dingtalkSendRequestWithKey(b, target, "sampleMarkdown", msgParam)
}

// dingtalkSendRequestWithKey 同上，但由调用方决定 msgKey（文本 / 图片等模板）。
func dingtalkSendRequestWithKey(b Bot, target SendTarget, msgKey, msgParam string) (string, map[string]any, error) {
	if target.Kind == "single" {
		// 单聊只能按人的 userId 寻址：回调里的 conversationId 是单聊会话 id，
		// 交给 groupMessages/send 会被拒（robotCode 不属于那个「群」）。
		if target.UserID == "" {
			return "", nil, fmt.Errorf("bot/dingtalk: 单聊回复缺少发送人的 userId（senderStaffId）——钉钉只在机器人发布上线后下发该字段，请先在平台后台发布机器人")
		}
		return dingtalkOTOSend, map[string]any{
			"robotCode": b.AppID,
			"userIds":   []string{target.UserID},
			"msgKey":    msgKey,
			"msgParam":  msgParam,
		}, nil
	}
	return dingtalkGroupSend, map[string]any{
		"robotCode":          b.AppID,
		"openConversationId": target.ChatID,
		"msgKey":             msgKey,
		"msgParam":           msgParam,
	}, nil
}

// dingtalkCheckOTO 检查单聊发送有没有被「软拒」。
//
// 200 也可能一条都没发出去：无效的 userId 进 invalidStaffIdList，被限流的进
// flowControlledStaffIdList。不检查就是「日志一片安静、用户那边什么也没有」。
func dingtalkCheckOTO(out dingtalkSendResult, userID string) error {
	for _, id := range out.InvalidStaffIDList {
		if id == userID {
			return fmt.Errorf("bot/dingtalk: 单聊发送未被受理（userId=%s 无效，检查发送人是否在机器人所在企业内）", id)
		}
	}
	for _, id := range out.FlowControlledStaffIDList {
		if id == userID {
			return fmt.Errorf("bot/dingtalk: 单聊消息被平台限流（userId=%s）", id)
		}
	}
	return nil
}

// dingtalkSendResult 是两个发送接口共同的响应字段。
type dingtalkSendResult struct {
	ProcessQueryKey           string   `json:"processQueryKey"`
	InvalidStaffIDList        []string `json:"invalidStaffIdList"`
	FlowControlledStaffIDList []string `json:"flowControlledStaffIdList"`
}

// dingtalkPost 发一个带 access_token 的 OpenAPI POST（两个发送接口共用）。
//
// 走 `doRetry`（见 retry.go）：TLS 握手阶段就失败的请求会自动重试，已经写出去的
// 不重发（钉钉没有幂等键，重发可能让同一条消息出现两次）。
func dingtalkPost(ctx context.Context, url, token string, body map[string]any) (dingtalkSendResult, error) {
	raw, _ := json.Marshal(body)
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-acs-dingtalk-access-token", token)
		return req, nil
	})
	if err != nil {
		return dingtalkSendResult{}, fmt.Errorf("bot/dingtalk: 发送: %w", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return dingtalkSendResult{}, fmt.Errorf("bot/dingtalk: 发送被拒（%s）: %s", resp.Status, truncate(string(out), 200))
	}
	var sent dingtalkSendResult
	_ = json.Unmarshal(out, &sent)
	return sent, nil
}

var dingtalkTokens = struct {
	sync.Mutex
	cache map[string]cachedToken
}{cache: map[string]cachedToken{}}

type cachedToken struct {
	token string
	exp   time.Time
}

func dingtalkAccessToken(ctx context.Context, b Bot) (string, error) {
	// 凭据可以是空的（先保存、再扫码绑定）：显式包 ErrAuth，supervisor 见到就不再重连。
	if b.AppID == "" || b.Secret == "" {
		return "", noCredentials(PlatformDingtalk)
	}
	key := b.AppID + "\x00" + b.Secret
	dingtalkTokens.Lock()
	if t, ok := dingtalkTokens.cache[key]; ok && time.Now().Before(t.exp) {
		dingtalkTokens.Unlock()
		return t.token, nil
	}
	dingtalkTokens.Unlock()

	raw, _ := json.Marshal(map[string]string{"appKey": b.AppID, "appSecret": b.Secret})
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, dingtalkOAuth, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return "", fmt.Errorf("bot/dingtalk: 换取 access_token: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return "", withAuth(fmt.Errorf("bot/dingtalk: 换取 access_token 被拒（%s）: %s", resp.Status, truncate(string(body), 200)), resp.StatusCode)
	}
	var t struct {
		AccessToken string `json:"accessToken"`
		ExpireIn    int    `json:"expireIn"`
	}
	if err := json.Unmarshal(body, &t); err != nil || t.AccessToken == "" {
		return "", fmt.Errorf("bot/dingtalk: access_token 无法解析: %s", truncate(string(body), 200))
	}
	ttl := time.Duration(t.ExpireIn) * time.Second
	if ttl <= 0 {
		ttl = time.Hour
	}
	// 提前 2 分钟过期：发送途中过期会让用户看到一次「发不出去」，而重试的成本更高。
	exp := time.Now().Add(ttl - 2*time.Minute)
	dingtalkTokens.Lock()
	dingtalkTokens.cache[key] = cachedToken{token: t.AccessToken, exp: exp}
	dingtalkTokens.Unlock()
	return t.AccessToken, nil
}

// dingtalkMarkdown 把模型输出包成钉钉 markdown。钉钉的 markdown 只支持子集，
// 这里不重写正文：标题与表格在钉钉那边会被降级显示，但代码块能正常渲染。
func dingtalkMarkdown(text string) string {
	return text
}

// dingtalkKind 把回调里的 conversationType 折成 group / single。
//
// 只有 "2" 是群聊，其余（含空串）按单聊：判错会把群消息当单聊发回去，钉钉那边
// 直接报参数错，用户看到的是「机器人不回复」。
func dingtalkKind(conversationType string) string {
	if conversationType == "2" {
		return "group"
	}
	return "single"
}

func trimLeadingAt(s string) string {
	if !strings.HasPrefix(s, "@") {
		return s
	}
	if i := strings.IndexAny(s, " 　"); i >= 0 {
		return strings.TrimSpace(s[i+1:])
	}
	return s
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
