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
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	qqTokenURL         = "https://bots.qq.com/app/getAppAccessToken"
	qqAPIBase          = "https://api.sgroup.qq.com"
	qqIntentC2C        = 1 << 25
	qqOpDispatch       = 0
	qqOpHeartbeat      = 1
	qqOpIdentify       = 2
	qqOpReconnect      = 7
	qqOpInvalidSession = 9
	qqOpHello          = 10
	qqOpHeartbeatACK   = 11
)

type qqAdapter struct{}

func init() { registerAdapter(PlatformQQ, qqAdapter{}) }

var qqHTTP = &http.Client{Timeout: 30 * time.Second}

var qqTokens = struct {
	sync.Mutex
	cache map[string]cachedToken
}{cache: map[string]cachedToken{}}

// qqAccessToken 换 AppAccessToken（有效期 7200 秒量级，提前刷新）。
func qqAccessToken(ctx context.Context, b Bot) (string, error) {
	key := b.AppID + "\x00" + b.Secret
	qqTokens.Lock()
	if t, ok := qqTokens.cache[key]; ok && time.Now().Before(t.exp) {
		qqTokens.Unlock()
		return t.token, nil
	}
	qqTokens.Unlock()

	raw, _ := json.Marshal(map[string]string{"appId": b.AppID, "clientSecret": b.Secret})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, qqTokenURL, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := qqHTTP.Do(req)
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

func (qqAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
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
			return nil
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
					"intents": qqIntentC2C,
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
			in, ok := qqInboundOf("", frame.T, frame.D)
			if !ok {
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

// qqInboundOf 把一条 dispatch 事件折成 Inbound。群聊正文带 `<@!id>` 需要去掉。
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
	}
	if err := json.Unmarshal(d, &ev); err != nil || ev.ID == "" {
		return Inbound{}, false
	}
	in := Inbound{BotID: botID, MsgID: ev.ID, At: parseTime(ev.Timestamp), Text: strings.TrimSpace(ev.Content)}
	switch eventType {
	case "GROUP_AT_MESSAGE_CREATE":
		in.Kind = "group"
		in.ChatID = ev.GroupOpenID
		in.Text = stripQQMention(in.Text)
	case "C2C_MESSAGE_CREATE":
		in.Kind = "single"
		in.ChatID = ev.Author.UserOpenID
	default:
		return Inbound{}, false
	}
	if in.ChatID == "" || in.Text == "" {
		return Inbound{}, false
	}
	return in, true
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
	var out struct {
		ID string `json:"id"`
	}
	if err := qqDo(ctx, http.MethodPost, qqAPIBase+path, token, qqMessageBody(text, replyTo), &out); err != nil {
		return "", err
	}
	return out.ID, nil
}

// qqMessageBody 拼发送体。带 msg_id = **被动回复**：不需要单独申请主动消息配额，
// 也不受「用户可能关掉主动推送」影响。窗口是 60 分钟、每条消息最多 5 次。
//
// 单独一个函数是为了能直接断言「msg_id 有没有带上」：那个字段掉了不会报错，
// 只会在群里静默发不出去（主动消息没有额度时平台回 4xx，而我们只写日志）。
func qqMessageBody(text, replyTo string) map[string]any {
	body := map[string]any{"content": text, "msg_type": 0}
	if replyTo != "" {
		body["msg_id"] = replyTo
	}
	return body
}

// qqDo 发一个 OpenAPI 请求（Authorization: "QQBot <token>"）。
func qqDo(ctx context.Context, method, url, token string, in any, out any) error {
	var rdr io.Reader
	if in != nil {
		raw, _ := json.Marshal(in)
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, rdr)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "QQBot "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := qqHTTP.Do(req)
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
