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
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	dingtalkGatewayOpen = "https://api.dingtalk.com/v1.0/gateway/connections/open"
	dingtalkOAuth       = "https://api.dingtalk.com/v1.0/oauth2/accessToken"
	dingtalkGroupSend   = "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
	dingtalkOTOSend     = "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend"
	dingtalkBotTopic    = "/v1.0/im/bot/messages/get"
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
type dingtalkMessage struct {
	ConversationID    string `json:"conversationId"`
	ConversationType  string `json:"conversationType"` // "1" 单聊，"2" 群聊
	ConversationTitle string `json:"conversationTitle"`
	MsgID             string `json:"msgId"`
	SenderNick        string `json:"senderNick"`
	// SenderStaffID 是发送人的 userId：**单聊回复唯一的寻址方式**（见 Send）。
	SenderStaffID string `json:"senderStaffId"`
	MsgType       string `json:"msgtype"`
	Text          struct {
		Content string `json:"content"`
	} `json:"text"`
	CreateAt int64 `json:"createAt"`
}

func (dingtalkAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, dingtalkGatewayOpen, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := dingtalkHTTP.Do(req)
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
			text := strings.TrimSpace(m.Text.Content)
			// 群聊消息在平台侧已经要求 @机器人，但正文里可能仍带 @名字 前缀，
			// 去掉首个 @xxx（协议不保证，按「有就去」处理）。
			text = trimLeadingAt(text)
			if text != "" {
				onMsg(Inbound{
					ChatID:   m.ConversationID,
					Kind:     kind,
					SenderID: m.SenderStaffID,
					Title:    firstNonEmpty(m.ConversationTitle, m.SenderNick),
					MsgID:    m.MsgID,
					Text:     text,
					At:       time.UnixMilli(m.CreateAt),
				})
			}
			data, _ := json.Marshal(map[string]any{"response": nil})
			ack := dingtalkFrame{Code: 200, Headers: map[string]string{"contentType": "application/json", "messageId": frame.Headers["messageId"]}, Message: "OK", Data: string(data)}
			raw, _ := json.Marshal(ack)
			_ = ws.WriteText(raw)
		}
	}
}

// Send 用机器人身份往聊天发一条 markdown 消息。
//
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

// dingtalkSendRequest 决定「这条消息发到哪个接口、带什么请求体」。
//
// 单独一个纯函数是为了能直接断言路由：单聊走成 groupMessages/send 不会报参数错，
// 只会被平台拒成 `resource.not.found: robot 不存在`，日志里像一次网络抖动，
// 用户那边是「机器人一声不吭」。与 qqMessageBody 同一个理由。
func dingtalkSendRequest(b Bot, target SendTarget, msgParam string) (string, map[string]any, error) {
	if target.Kind == "single" {
		// 单聊只能按人的 userId 寻址：回调里的 conversationId 是单聊会话 id，
		// 交给 groupMessages/send 会被拒（robotCode 不属于那个「群」）。
		if target.UserID == "" {
			return "", nil, fmt.Errorf("bot/dingtalk: 单聊回复缺少发送人的 userId（senderStaffId）——钉钉只在机器人发布上线后下发该字段，请先在平台后台发布机器人")
		}
		return dingtalkOTOSend, map[string]any{
			"robotCode": b.AppID,
			"userIds":   []string{target.UserID},
			"msgKey":    "sampleMarkdown",
			"msgParam":  msgParam,
		}, nil
	}
	return dingtalkGroupSend, map[string]any{
		"robotCode":          b.AppID,
		"openConversationId": target.ChatID,
		"msgKey":             "sampleMarkdown",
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
func dingtalkPost(ctx context.Context, url, token string, body map[string]any) (dingtalkSendResult, error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return dingtalkSendResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-acs-dingtalk-access-token", token)
	resp, err := dingtalkHTTP.Do(req)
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
	key := b.AppID + "\x00" + b.Secret
	dingtalkTokens.Lock()
	if t, ok := dingtalkTokens.cache[key]; ok && time.Now().Before(t.exp) {
		dingtalkTokens.Unlock()
		return t.token, nil
	}
	dingtalkTokens.Unlock()

	raw, _ := json.Marshal(map[string]string{"appKey": b.AppID, "appSecret": b.Secret})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, dingtalkOAuth, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := dingtalkHTTP.Do(req)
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
