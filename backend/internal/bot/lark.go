// 飞书 / Lark 企业自建机器人的长连接适配器。
//
// 与钉钉 Stream、QQ 网关并列的第三条出站长连接：**都不需要公网回调地址**，
// 这是 NAS 部署形态下唯一可行的接法。
//
// 协议分三步：
//  1. POST {open}/callback/ws/endpoint {AppID, AppSecret} → {code, data:{URL, ClientConfig:{PingInterval}}}；
//     URL 里带 `service_id` 查询参数，之后每一帧都要原样带回该值。
//  2. 连上 WSS 后收发的是 **protobuf 二进制帧**（不是 JSON 信封，见 pbbp2.go）：
//     method=0 是心跳控制帧（headers.type = ping / pong），method=1 是事件数据帧
//     （headers.type = event / card，载荷是 JSON 字符串）。每帧都要在 3 秒内回 ACK：
//     原帧回写 + 追加 `biz_rt: 0` + 换成响应载荷。
//  3. 一条大事件可能拆成多帧，`message_id` / `sum` / `seq` 三个头负责重组。
//
// 发消息走 OpenAPI：
//   - 回复某条消息：POST {open}/open-apis/im/v1/messages/{message_id}/reply；
//   - 新发一条：POST {open}/open-apis/im/v1/messages?receive_id_type=chat_id。
//
// 两个域名（feishu / lark）背后是同一套 API，只有主机名不同，由机器人配置的
// domain 决定——**不做成全局设置**：同一个人可能同时接国内版与海外版两个租户。
//
// 审批卡片：`card.action.trigger` 走同一条长连接（配置里要开「卡片回调」）。
// 平台给点击的回包窗口只有 3 秒，所以**先 ACK 再处理**：ACK 里带一句 toast，
// 真正的审批回包在 goroutine 里走 supervisor → 网关 → 会话。
package bot

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// 平台 id 与两个域名。
const (
	// LarkDomainFeishu / LarkDomainLark 是同一个平台的两个主机（国内版 / 国际版）。
	LarkDomainFeishu = "feishu"
	LarkDomainLark   = "lark"
)

type larkAdapter struct{}

func init() { registerAdapter(PlatformLark, larkAdapter{}) }

var larkHTTP = &http.Client{Timeout: 30 * time.Second}

// larkBase 返回 OpenAPI 根地址（不带尾斜杠）。
func larkBase(domain string) string {
	if domain == LarkDomainLark {
		return "https://open.larksuite.com"
	}
	return "https://open.feishu.cn"
}

// larkDomain 收敛配置里的域名：认不出的按国内版（那是绝大多数部署）。
func larkDomain(b Bot) string {
	if b.Domain == LarkDomainLark {
		return LarkDomainLark
	}
	return LarkDomainFeishu
}

// larkEnvelope 是 OpenAPI 的通用响应信封。**飞书的错误也走 200**：`code != 0`
// 才是失败，HTTP 码只表示传输层。
type larkEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

// larkCall 发一个带 tenant_access_token 的 OpenAPI 请求。
//
// 走 `doRetry`（见 retry.go）：请求还没写出时的传输失败自动重试，已写出的不重试。
func larkCall(ctx context.Context, method, url, token string, in any, out any) error {
	var raw []byte
	if in != nil {
		var err error
		if raw, err = json.Marshal(in); err != nil {
			return err
		}
	}
	resp, err := doRetry(ctx, larkHTTP, func(ctx context.Context) (*http.Request, error) {
		var rdr io.Reader
		if raw != nil {
			rdr = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(ctx, method, url, rdr)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/lark: %s %s: %w", method, url, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/lark: %s %s 被拒（%s）: %s", method, url, resp.Status, truncate(string(body), 300)), resp.StatusCode)
	}
	var env larkEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return fmt.Errorf("bot/lark: 解析响应: %w（%s）", err, truncate(string(body), 200))
	}
	if env.Code != 0 {
		// 凭据类错误（app id / secret 不对、应用没开权限）也在这里：重试一万次都不会好，
		// 必须显式包 ErrAuth，让 supervisor 停下重连（见坑库 bots.md）。
		return withLarkAuth(fmt.Errorf("bot/lark: %s（code=%d）", firstNonEmpty(env.Msg, "平台返回错误"), env.Code), env.Code)
	}
	if out != nil {
		if len(env.Data) > 0 && string(env.Data) != "null" {
			if err := json.Unmarshal(env.Data, out); err != nil {
				return fmt.Errorf("bot/lark: 解析 data: %w", err)
			}
		} else if err := json.Unmarshal(body, out); err != nil {
			// 少数接口（tenant_access_token/internal）把结果放在顶层、没有 data：
			// 不回落到整份 body 的话，换 token 永远解析出空串。
			return fmt.Errorf("bot/lark: 解析响应: %w", err)
		}
	}
	return nil
}

// larkMultipartCall 发一个 multipart/form-data 的 OpenAPI 请求（上传图片用）。
func larkMultipartCall(ctx context.Context, url, token, contentType string, payload []byte, out any) error {
	resp, err := doRetry(ctx, larkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/lark: 上传 %s: %w", url, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/lark: 上传被拒（%s）: %s", resp.Status, truncate(string(body), 300)), resp.StatusCode)
	}
	var env larkEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return fmt.Errorf("bot/lark: 解析上传响应: %w（%s）", err, truncate(string(body), 200))
	}
	if env.Code != 0 {
		return withLarkAuth(fmt.Errorf("bot/lark: 上传被拒（%s，code=%d）", firstNonEmpty(env.Msg, "平台返回错误"), env.Code), env.Code)
	}
	if out != nil && len(env.Data) > 0 && string(env.Data) != "null" {
		if err := json.Unmarshal(env.Data, out); err != nil {
			return fmt.Errorf("bot/lark: 解析上传 data: %w", err)
		}
	}
	return nil
}

// larkAuthCodes 是「这份凭据本身不对」的错误码。
//
// 飞书把凭据错误放在 200 响应的 code 里，按文本判断不可靠（msg 会变），按码判断
// 才是稳定契约。10014 = app secret 无效，10003 = app id 无效，10015 / 10001 =
// 应用不存在或未开通。与 supervisor.isFatalAuth 的分工：这里负责把码翻成 ErrAuth。
func larkAuthCode(code int) bool {
	switch code {
	case 10001, 10003, 10014, 10015, 99991663, 99991664:
		return true
	}
	return false
}

func withLarkAuth(err error, code int) error {
	if larkAuthCode(code) {
		return fmt.Errorf("%w: %w", ErrAuth, err)
	}
	return err
}

// --- access token -----------------------------------------------------------

var larkTokens = struct {
	sync.Mutex
	cache map[string]cachedToken
}{cache: map[string]cachedToken{}}

// larkAccessToken 换 tenant_access_token（有效期 7200 秒量级）。
//
// 缓存键带上域名：同一个 AppID 在国内版与国际版是两个租户，串用会拿到对方的 token。
func larkAccessToken(ctx context.Context, b Bot) (string, error) {
	key := larkDomain(b) + "\x00" + b.AppID + "\x00" + b.Secret
	larkTokens.Lock()
	if t, ok := larkTokens.cache[key]; ok && time.Now().Before(t.exp) {
		larkTokens.Unlock()
		return t.token, nil
	}
	larkTokens.Unlock()

	var out struct {
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int    `json:"expire"`
	}
	err := larkCall(ctx, http.MethodPost, larkBase(larkDomain(b))+"/open-apis/auth/v3/tenant_access_token/internal", "", map[string]string{
		"app_id":     b.AppID,
		"app_secret": b.Secret,
	}, &out)
	if err != nil {
		return "", err
	}
	if out.TenantAccessToken == "" {
		return "", fmt.Errorf("bot/lark: 换取 tenant_access_token 返回空值")
	}
	ttl := time.Duration(out.Expire) * time.Second
	if ttl <= 0 {
		ttl = 2 * time.Hour
	}
	// 提前 2 分钟过期：发送途中过期会让用户看到一次「发不出去」。
	exp := time.Now().Add(ttl - 2*time.Minute)
	larkTokens.Lock()
	larkTokens.cache[key] = cachedToken{token: out.TenantAccessToken, exp: exp}
	larkTokens.Unlock()
	return out.TenantAccessToken, nil
}

// --- 长连接 ------------------------------------------------------------------

// larkPingInterval 是网关没有告知时的默认心跳间隔（飞书文档给的是 120 秒）。
const larkPingInterval = 120 * time.Second

// larkMinPingInterval 是心跳下限：平台给的 PingInterval 可能是 0 或很小的值，
// 照抄会让连接每秒发一帧（既浪费也会被限流）。
const larkMinPingInterval = 10 * time.Second

// Run 建立长连接（不接收卡片按钮，见 RunWithActions）。
func (a larkAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, nil, onState)
}

// RunWithActions 是带卡片按钮回调的版本（supervisor 见到这个接口就走它）。
func (a larkAdapter) RunWithActions(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	return a.run(ctx, b, onMsg, onAction, onState)
}

func (larkAdapter) run(ctx context.Context, b Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error {
	// 凭据可以是空的（先保存、再扫码创建）：显式包 ErrAuth，supervisor 见到就不再
	// 重连——否则会拿空 AppID 去换 tenant_access_token，被平台拒成 400 后反复重试。
	if b.AppID == "" || b.Secret == "" {
		return noCredentials(PlatformLark)
	}
	onState(StateConnecting, "")
	// 群聊里判断消息是否 @ 了本机器人需要它的 open_id；拿不到时退回旧行为（全部按已 @ 处理）。
	botOpenID, _ := larkBotOpenID(ctx, b)

	var gw struct {
		URL          string `json:"URL"`
		ClientConfig struct {
			PingInterval int `json:"PingInterval"`
		} `json:"ClientConfig"`
	}
	err := larkCall(ctx, http.MethodPost, larkBase(larkDomain(b))+"/callback/ws/endpoint", "", map[string]string{
		"AppID":     b.AppID,
		"AppSecret": b.Secret,
	}, &gw)
	if err != nil {
		return err
	}
	if gw.URL == "" {
		return fmt.Errorf("bot/lark: 网关地址为空")
	}
	// service_id 要原样带回每一帧：拿不到说明这份网关地址不是我们认识的形状，
	// 硬连上去只会发出对端不认的帧。
	serviceID, ok := larkServiceID(gw.URL)
	if !ok {
		return fmt.Errorf("bot/lark: 网关地址缺少 service_id: %s", truncate(gw.URL, 120))
	}

	ws, err := dialWebSocket(gw.URL, 30*time.Second)
	if err != nil {
		return err
	}
	defer ws.Close()
	onState(StateOnline, "")

	interval := time.Duration(gw.ClientConfig.PingInterval) * time.Second
	if interval < larkMinPingInterval {
		interval = larkPingInterval
	}

	// 心跳与读循环分开：读循环阻塞在 ReadMessage 上，发不出 ping。
	//
	// 飞书的心跳是**应用层**的（control 帧，type=ping/pong），它是双向确认：
	// 发得出去、也收得回来，正是我们需要的判活信号。pong 没在窗口内回来就断开重连。
	hbCtx, hbCancel := context.WithCancel(ctx)
	defer hbCancel()

	var pingMu sync.Mutex
	pingNow := interval // 网关在 pong 里可以改它
	pongC := make(chan struct{}, 1)
	sendPing := func() error {
		frame := larkFrame{
			Service: serviceID,
			Method:  larkMethodControl,
			Headers: []larkHeader{{Key: larkHeaderType, Value: larkTypePing}},
		}
		return ws.WriteBinary(frame.marshal())
	}
	go func() {
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-t.C:
			}
			// 清掉上一轮遗留的 pong：它属于更早那次 ping。
			select {
			case <-pongC:
			default:
			}
			if err := sendPing(); err != nil {
				_ = ws.Close()
				return
			}
			select {
			case <-hbCtx.Done():
				return
			case <-pongC:
			case <-time.After(minDuration(interval, 30*time.Second)):
				// 应用层 pong 没回来：链路已经不可用，关连接让 supervisor 重连。
				_ = ws.Close()
				return
			}
			// 网关在 pong 里下发新的 PingInterval 时跟着改。
			pingMu.Lock()
			next := pingNow
			pingMu.Unlock()
			if next != interval {
				interval = next
				t.Reset(interval)
			}
		}
	}()
	// 停止时（Reload / Stop）把读循环从 ReadMessage 上踢下来：光取消 ctx 不关连接，
	// 得等到读超时才退出，而 Stop() 会一直等这条 goroutine。
	go func() {
		<-hbCtx.Done()
		_ = ws.Close()
	}()
	// 首次心跳立刻发一次：等满一个 interval（默认 120 秒）才知道链路通不通，
	// 期间界面上写着「已连接」却可能是条死连接。
	go func() { _ = sendPing() }()

	var frag larkFragments
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		// 读超时给得比心跳宽松：飞书的 ping 是应用层的，读循环本身不该按短超时判死。
		ws.SetReadDeadline(time.Now().Add(5 * time.Minute))
		op, payload, err := ws.ReadMessage(4 << 20)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("bot/lark: 读帧: %w", err)
		}
		switch op {
		case 0x1, 0x2:
		case wsPong:
			continue
		case wsPing:
			_ = ws.WriteControl(wsPong, payload)
			continue
		case wsClose:
			return nil
		default:
			continue
		}
		frame, err := unmarshalLarkFrame(payload)
		if err != nil {
			// 单帧解不开不该带走整条连接：跳过它，让后面的帧继续。
			continue
		}
		if frame.Method == larkMethodControl {
			switch frame.get(larkHeaderType) {
			case larkTypePing:
				// 平台主动 ping：原样回一帧 pong，否则它会把我们踢下线。
				pong := larkFrame{
					Service: frame.Service,
					Method:  larkMethodControl,
					Headers: []larkHeader{{Key: larkHeaderType, Value: larkTypePong}},
				}
				_ = ws.WriteBinary(pong.marshal())
			case larkTypePong:
				select {
				case pongC <- struct{}{}:
				default:
				}
				// pong 的载荷里可能带新的 ClientConfig。
				if len(frame.Payload) > 0 {
					var cfg struct {
						PingInterval int `json:"PingInterval"`
					}
					if json.Unmarshal(frame.Payload, &cfg) == nil && cfg.PingInterval > 0 {
						next := time.Duration(cfg.PingInterval) * time.Second
						if next >= larkMinPingInterval {
							pingMu.Lock()
							pingNow = next
							pingMu.Unlock()
						}
					}
				}
			}
			continue
		}
		if frame.Method != larkMethodData {
			continue
		}

		// **每一帧都要立刻 ACK**（包括分片帧与卡片帧）：平台对每个 DATA 帧单独
		// 计 ACK，拿「重组后的最后一帧」去 ACK，前面几帧在平台看来就是没收到，
		// 会被重推。
		//
		// 卡片回调想带 toast 的话走下面那一支：**再补一条**带 toast 的 ACK
		// （同一帧回两次是无害的，平台认第一次；漏 ACK 才是重推的来源）。
		ackLarkFrame(ws, frame, larkAckBody(200, nil))

		// 分片重组：一条大事件会被拆成共享 message_id 的多帧。
		body, complete := frag.push(frame)
		if !complete {
			continue
		}

		var env struct {
			Schema string `json:"schema"`
			Header struct {
				EventID   string `json:"event_id"`
				EventType string `json:"event_type"`
				AppID     string `json:"app_id"`
				CreateAt  string `json:"create_time"`
			} `json:"header"`
			Event json.RawMessage `json:"event"`
		}
		// 解不开的载荷：ACK 已经在上面发过了，这里跳过即可（不回包、不猜）。
		if err := json.Unmarshal(body, &env); err != nil {
			continue
		}
		// 事件属于另一个应用：不回 ACK 会让平台一直重推，但我们确实不认它。
		if env.Header.AppID != "" && env.Header.AppID != b.AppID {
			continue
		}
		switch env.Header.EventType {
		case "im.message.receive_v1":
			in, ok := larkInboundOf(b.ID, env.Header.EventID, env.Event)
			if ok {
				// 用户身份（代发）发出的消息在平台侧是 sender_type=user，可能被当作
				// 新消息事件推回给自己；自己发过的 message_id 直接忽略，避免自问自答。
				if larkOwnEcho(in) {
					continue
				}
				// 开了群全量消息权限后，未 @ 本机器人的群消息也会推送：只归档、不投递模型。
				if in.Kind == "group" && botOpenID != "" && !larkMessageMentionsBot(env.Event, botOpenID) {
					in.Unaddressed = true
				}
				onMsg(in)
				continue
			}
			// 收到消息事件却解不出内容：**留痕**。静默丢弃会让「发了图没反应」
			// 完全无从查起（形状对不上时不报错，见坑库 bots.md 开头那条）。
			log.Printf("机器人收到飞书消息但解不出内容（bot=%s event=%s）: %s",
				b.ID, env.Header.EventID, truncate(string(env.Event), 600))
		case "card.action.trigger":
			if onAction == nil {
				continue
			}
			act, toast, ok := larkActionOf(b.ID, env.Event)
			if !ok {
				// 不是我们发的按钮：不加 toast，绝不猜结论。
				continue
			}
			// 补一条带 toast 的 ACK：用户点完立刻有反馈，而真正的审批回包在后面。
			ackLarkFrame(ws, frame, larkAckBody(200, map[string]any{
				"toast": map[string]string{"type": "success", "content": toast},
			}))
			// 放到 goroutine 里：回包要写 stdin，不能卡住读循环（后面的帧会被挡住）。
			go onAction(act)
		}
	}
}

// larkAckBody 拼 ACK 的响应体。
//
// 普通事件回 `{"code":200}`；卡片回调要把结果放进 `data`，且**是 base64 编码的
// JSON 字符串**（平台侧按这个形状解）。
func larkAckBody(code int, data map[string]any) []byte {
	if data == nil {
		b, _ := json.Marshal(map[string]any{"code": code})
		return b
	}
	inner, _ := json.Marshal(data)
	b, _ := json.Marshal(map[string]any{
		"code": code,
		"data": base64.StdEncoding.EncodeToString(inner),
	})
	return b
}

// ackLarkFrame 把收到的帧原样回写，只换载荷并追加 `biz_rt`。
func ackLarkFrame(ws *wsConn, frame larkFrame, body []byte) {
	ack := frame.withHeader(larkHeaderBizRT, "0")
	ack.Payload = body
	_ = ws.WriteBinary(ack.marshal())
}

// larkServiceID 从网关地址里取 service_id。
func larkServiceID(raw string) (int32, bool) {
	i := strings.Index(raw, "service_id=")
	if i < 0 {
		return 0, false
	}
	rest := raw[i+len("service_id="):]
	if j := strings.IndexAny(rest, "&#"); j >= 0 {
		rest = rest[:j]
	}
	var v int32
	if _, err := fmt.Sscanf(rest, "%d", &v); err != nil {
		return 0, false
	}
	return v, true
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

// --- 分片重组 ----------------------------------------------------------------

// larkFragments 按 message_id 攒分片。
//
// 条目带过期时间：平台偶尔会丢一帧，那个 message_id 就永远凑不齐，不清理会一直占着内存。
type larkFragments struct {
	mu    sync.Mutex
	parts map[string]*larkFragment
}

type larkFragment struct {
	sum     int
	chunks  map[int][]byte
	bytes   int
	expires time.Time
}

const (
	larkMaxFragParts = 128
	larkMaxFragBytes = 4 << 20
	larkFragTTL      = 30 * time.Second
)

// push 收一帧分片，凑齐时返回完整载荷。
func (f *larkFragments) push(frame larkFrame) ([]byte, bool) {
	id := frame.get(larkHeaderMessageID)
	sum := atoiDefault(frame.get(larkHeaderSum), 1)
	seq := atoiDefault(frame.get(larkHeaderSeq), 0)
	// **sum 为 0 也算「不分片」**：平台文档写的是「0 或 1 表示不分片」，
	// `<= 1` 把两种都盖住了。只判 `== 1` 的话 sum=0 那条消息会静默消失。
	if id == "" || sum <= 1 {
		return frame.Payload, true
	}
	if seq < 0 || seq >= sum || sum > larkMaxFragParts {
		return nil, false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.parts == nil {
		f.parts = map[string]*larkFragment{}
	}
	now := time.Now()
	for k, v := range f.parts {
		if now.After(v.expires) {
			delete(f.parts, k)
		}
	}
	e := f.parts[id]
	if e == nil || e.sum != sum {
		e = &larkFragment{sum: sum, chunks: map[int][]byte{}, expires: now.Add(larkFragTTL)}
		f.parts[id] = e
	}
	if _, dup := e.chunks[seq]; !dup {
		e.chunks[seq] = frame.Payload
		e.bytes += len(frame.Payload)
	}
	if e.bytes > larkMaxFragBytes {
		delete(f.parts, id)
		return nil, false
	}
	if len(e.chunks) != sum {
		return nil, false
	}
	out := make([]byte, 0, e.bytes)
	for i := 0; i < sum; i++ {
		out = append(out, e.chunks[i]...)
	}
	delete(f.parts, id)
	return out, true
}

func atoiDefault(s string, def int) int {
	if s == "" {
		return def
	}
	var v int
	if _, err := fmt.Sscanf(s, "%d", &v); err != nil {
		return def
	}
	return v
}

// larkBotOpenID 取应用机器人的 open_id（GET /open-apis/bot/v3/info）。返回值在响应顶层
// 的 `bot` 字段里，不走 data 包裹。失败返回空串，调用方退回「群消息都按已 @ 处理」。
func larkBotOpenID(ctx context.Context, b Bot) (string, error) {
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	var out struct {
		Bot struct {
			OpenID string `json:"open_id"`
		} `json:"bot"`
	}
	if err := larkCall(ctx, http.MethodGet, larkBase(larkDomain(b))+"/open-apis/bot/v3/info", token, nil, &out); err != nil {
		return "", err
	}
	return strings.TrimSpace(out.Bot.OpenID), nil
}

// larkMessageMentionsBot 判断事件里的 mentions 是否包含指定的机器人 open_id。
func larkMessageMentionsBot(raw json.RawMessage, botOpenID string) bool {
	if botOpenID == "" {
		return false
	}
	var ev struct {
		Message struct {
			Mentions []struct {
				OpenID string `json:"open_id"`
				ID     struct {
					OpenID string `json:"open_id"`
				} `json:"id"`
			} `json:"mentions"`
		} `json:"message"`
	}
	if json.Unmarshal(raw, &ev) != nil {
		return false
	}
	for _, m := range ev.Message.Mentions {
		if m.ID.OpenID == botOpenID || m.OpenID == botOpenID {
			return true
		}
	}
	return false
}

// --- 收消息 ------------------------------------------------------------------

// larkInboundOf 把一条 im.message.receive_v1 折成 Inbound。
//
// **认 text / image / file / audio / media / post**，其余（sticker、卡片…）
// 仍然丢掉——那些没有可取的字节，而「塞一段读不懂的 JSON」比不收更糟。
//
// 图片与文件在这里**只记 file_key**，不下载：字节要拿 tenant_access_token 去
// `im/v1/messages/:message_id/resources/:file_key` 取（见 FetchMedia），而这条
// 解析是纯函数、读循环里不能等网络。
func larkInboundOf(botID, eventID string, raw json.RawMessage) (Inbound, bool) {
	var ev struct {
		Sender struct {
			SenderID struct {
				OpenID string `json:"open_id"`
			} `json:"sender_id"`
			SenderType string `json:"sender_type"`
		} `json:"sender"`
		Message struct {
			MessageID   string `json:"message_id"`
			ChatID      string `json:"chat_id"`
			ChatType    string `json:"chat_type"`
			MessageType string `json:"message_type"`
			Content     string `json:"content"`
			CreateTime  string `json:"create_time"`
			Mentions    []struct {
				Key string `json:"key"`
			} `json:"mentions"`
		} `json:"message"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		return Inbound{}, false
	}
	// 自己（或别的应用）发的消息要挡掉：机器人回的消息会作为事件再推回来，
	// 不挡就是「自己跟自己对骂」。
	if ev.Sender.SenderType != "" && ev.Sender.SenderType != "user" {
		return Inbound{}, false
	}
	if ev.Message.MessageID == "" || ev.Message.ChatID == "" {
		return Inbound{}, false
	}
	text, media := larkContentOf(ev.Message.MessageType, ev.Message.Content, ev.Message.MessageID, ev.Message.Mentions)
	// 纯图片 / 纯文件消息没有正文：以前这里会整条丢掉，用户看到的是「发了图没反应」。
	if text == "" && len(media) == 0 {
		return Inbound{}, false
	}
	return Inbound{
		BotID:    botID,
		ChatID:   ev.Message.ChatID,
		Kind:     larkKind(ev.Message.ChatType),
		SenderID: ev.Sender.SenderID.OpenID,
		// 回复路由要的是 message_id（官方 /messages/:message_id/reply）；
		// event_id 只用于去重（平台重推时它不变）。
		MsgID:   ev.Message.MessageID,
		EventID: eventID,
		Text:    text,
		Media:   media,
		At:      parseLarkTime(ev.Message.CreateTime),
	}, true
}

// larkContentOf 按 message_type 解出正文与媒体。
//
// 各类型的 content 都是**一段 JSON 字符串**，形状各不相同：
//   - `text`：`{"text": "…"}`，@ 是 `@_user_1` 占位符；
//   - `image`：`{"image_key": "img_xxx"}`；
//   - `file`：`{"file_key": "file_xxx", "file_name": "报告.pdf"}`；
//   - `post`：`{"title":"…","content":[[{tag,text|image_key|file_key,…}]]}`，段落数组。
//
// `post` 里的图片与文件同样要取（富文本里贴图是最常见的用法），文本节点拼回正文。
func larkContentOf(messageType, raw, messageID string, mentions []struct {
	Key string `json:"key"`
}) (string, []Media) {
	if strings.TrimSpace(raw) == "" {
		return "", nil
	}
	switch messageType {
	case "", "text":
		var content struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal([]byte(raw), &content); err != nil {
			return "", nil
		}
		return strings.TrimSpace(stripLarkMentions(content.Text, mentions)), nil
	case "image":
		var content struct {
			ImageKey string `json:"image_key"`
		}
		if err := json.Unmarshal([]byte(raw), &content); err != nil || content.ImageKey == "" {
			return "", nil
		}
		return "", []Media{{
			Kind: MediaImage, Name: "image", MessageID: messageID, FileKey: content.ImageKey,
		}}
	case "file", "audio", "media":
		// `file` / `audio` / `media`（视频）：同一个形状 `{file_key, file_name?}`，
		// 一律按 file 收（对齐 dsh：语音 / 视频落成只读副本，不再「暂不支持」）。
		var content struct {
			FileKey  string `json:"file_key"`
			FileName string `json:"file_name"`
		}
		if err := json.Unmarshal([]byte(raw), &content); err != nil || content.FileKey == "" {
			return "", nil
		}
		return "", []Media{{
			Kind: MediaFile, Name: firstNonEmpty(content.FileName, larkMediaName(messageType)),
			MessageID: messageID, FileKey: content.FileKey,
		}}
	case "post":
		text, media := larkPostOf(raw)
		// 富文本里的资源同样按「消息 id + file_key」取，这里补上消息 id
		// （解 body 的那个纯函数不认识它，也就不该把它当参数收下）。
		for i := range media {
			media[i].MessageID = messageID
		}
		return text, media
	}
	return "", nil
}

// larkMediaName 给没有 file_name 的语音 / 视频消息补一个默认名（飞书不带文件名）。
func larkMediaName(messageType string) string {
	switch messageType {
	case "audio":
		return "audio.opus"
	case "media":
		return "video.mp4"
	}
	return "file"
}

// larkPostOf 解富文本（post）：正文拼回来，图片与文件收进 Media。
//
// 段落结构是 `content: [[node, node], [node, node]]`——外层是段落、内层是行内节点。
// 段落之间用换行连接（用户就是那样排的版），行内节点按出现顺序直接拼。
//
// **两种包装都要认**（这一处写错不报错、只是收不到，见坑库 bots.md 开头那条）：
//   - 接收事件（`im.message.receive_v1`）里是裸的 `{"title","content"}`；
//   - 读取类接口（获取消息内容 / 历史消息）会按语言包一层：`{"zh_cn":{…},"en_us":{…}}`。
//
// 优先按裸形状解，解不出内容再依次找 `zh_cn` / `en_us` / `ja_jp`，最后退到「第一个
// 看起来像 post 体的值」——与 dsh 的 `parsePost` 同一个判定顺序。
func larkPostOf(raw string) (string, []Media) {
	var outer map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &outer); err != nil {
		return "", nil
	}
	if text, media, ok := larkPostBody(outer); ok {
		return text, media
	}
	for _, key := range []string{"zh_cn", "en_us", "ja_jp"} {
		var body map[string]json.RawMessage
		if err := json.Unmarshal(outer[key], &body); err != nil {
			continue
		}
		if text, media, ok := larkPostBody(body); ok {
			return text, media
		}
	}
	return "", nil
}

// larkPostBody 解一份**已经拆掉语言包装**的 post 体。ok=false 表示这份不是 post 体。
func larkPostBody(body map[string]json.RawMessage) (string, []Media, bool) {
	rawContent, ok := body["content"]
	if !ok {
		return "", nil, false
	}
	var paras [][]struct {
		Tag      string `json:"tag"`
		Text     string `json:"text"`
		ImageKey string `json:"image_key"`
		FileKey  string `json:"file_key"`
		FileName string `json:"file_name"`
		// UserID / UserName 只在 `at` 节点上有。
		//
		// **接收侧 `text` 是空的，姓名在 `user_name`**（官方「接收消息内容结构」：
		// `at` 节点的 `user_id` 是 `@_user_1` 这种序号，`text` 不返回）。
		// 只取 `text` 的话，富文本里被 @ 的人会变成一个空串——句子读起来缺一块。
		UserID   string `json:"user_id"`
		UserName string `json:"user_name"`
	}
	if err := json.Unmarshal(rawContent, &paras); err != nil {
		return "", nil, false
	}
	var title string
	if rawTitle, ok := body["title"]; ok {
		_ = json.Unmarshal(rawTitle, &title)
	}
	var (
		lines []string
		media []Media
	)
	for _, line := range paras {
		var b strings.Builder
		for _, node := range line {
			switch node.Tag {
			case "text", "a", "code_block", "md":
				b.WriteString(node.Text)
			case "at":
				// 姓名优先，取不到就留 `@`（比留空好读）。
				b.WriteString("@" + firstNonEmpty(node.UserName, node.UserID))
			case "img":
				if node.ImageKey != "" {
					media = append(media, Media{Kind: MediaImage, Name: "image", FileKey: node.ImageKey})
				}
			case "media", "file":
				if node.FileKey != "" {
					media = append(media, Media{
						Kind: MediaFile, Name: firstNonEmpty(node.FileName, "file"), FileKey: node.FileKey,
					})
				}
			}
		}
		if s := strings.TrimSpace(b.String()); s != "" {
			lines = append(lines, s)
		}
	}
	text := strings.TrimSpace(strings.Join(lines, "\n"))
	if text == "" {
		text = strings.TrimSpace(title)
	}
	return text, media, true
}

// larkKind 把 chat_type 折成 group / single。
//
// `p2p` 是单聊；`group` 与 `topic`（话题群）都按群聊——群聊里我们只发通知不发
// 审批按钮，两者的差别对当前行为没有影响。
func larkKind(chatType string) string {
	if chatType == "p2p" {
		return "single"
	}
	return "group"
}

// stripLarkMentions 去掉正文里的 `@_user_1` 占位符。
//
// 飞书把 @ 换成占位符写进 text，同时把占位符到人/机器人的映射放在 mentions 里。
// 只删 mentions 里列出的那些键：正文里恰好出现的 `@_user_9` 不该被顺手删掉。
func stripLarkMentions(text string, mentions []struct {
	Key string `json:"key"`
}) string {
	for _, m := range mentions {
		if m.Key != "" {
			text = strings.ReplaceAll(text, m.Key, "")
		}
	}
	return strings.TrimSpace(text)
}

// parseLarkTime 解析事件里的毫秒时间戳（字符串形态）。
func parseLarkTime(raw string) time.Time {
	return parseTime(raw)
}

// FetchMedia 取回飞书消息里的一个资源文件。
//
// 路由：`GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file`
// （`type` 是**必填**的查询参数：图片与其它资源走同一条路径，只靠它区分）。
// 返回的是二进制流本身，不是 JSON 信封——所以这里不能用 larkCall，它会按 JSON 解。
//
// 两条与「取不到」相关的坑：
//   - **机器人和那条消息要在同一个会话里**（平台错误码 234004）。群聊里机器人被
//     踢掉之后历史消息就取不动了，此时给出一句原因比空手而归强；
//   - `type=image` 不支持 Range 分片，整张图一次读；平台上限 100MB，我们按
//     `DefaultMaxInboundBytes`（10MB）给下载上限。
func (larkAdapter) FetchMedia(ctx context.Context, b Bot, m Media, limit int) ([]byte, string, error) {
	if m.MessageID == "" || m.FileKey == "" {
		return nil, "", fmt.Errorf("缺少消息 id 或 file_key")
	}
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return nil, "", err
	}
	// type=image 认图片与富文本里的图；其余（文件、音视频）都归 file。
	resourceType := "file"
	if m.Kind == MediaImage {
		resourceType = "image"
	}
	url := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" +
		url.PathEscape(m.MessageID) + "/resources/" + url.PathEscape(m.FileKey) + "?type=" + resourceType
	resp, err := doRetry(ctx, larkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		return req, nil
	})
	if err != nil {
		return nil, "", fmt.Errorf("bot/lark: 取资源: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
		return nil, "", withAuth(fmt.Errorf("bot/lark: 取资源被拒（%s）: %s", resp.Status, truncate(string(body), 200)), resp.StatusCode)
	}
	// 多读一个字节就够判定「超了」——不必先信 Content-Length。
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return nil, "", fmt.Errorf("bot/lark: 读资源: %w", err)
	}
	if len(body) > limit {
		return nil, "", fmt.Errorf("超过 %s", humanBytes(limit))
	}
	// 响应头里的 Content-Type 才是真相（图片可能是 png 也可能是 jpeg）。
	return body, resp.Header.Get("Content-Type"), nil
}

// --- 发消息 ------------------------------------------------------------------

// Send 往聊天发一条消息。
//
// replyTo 非空时走 **reply 路由**：消息挂在被回复的那条下面，用户能看见上下文；
// 为空时新建一条。两条路由的请求体相同，只有 URL 不同。
func (a larkAdapter) Send(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	// 正文按「文字 + 代码块」拆成富文本：飞书的 text 消息会把 markdown 原样显示，
	// 代码块挤成一坨；post 支持 code_block，至少能保住等宽与语言标记。
	//
	// **失败就退回纯文本**：富文本的元素名是平台的私有约定，某天不认了不该让整条
	// 回复发不出去——「发出去但没格式」永远好过「什么都没发」。
	//
	// 只在**真的报错**时回退：`send` 成功但没回 message_id 时不能再发一遍，
	// 那会让同一段回答在聊天里出现两次。
	id, err := a.send(ctx, b, target, "post", larkPostContent(text), replyTo)
	if err == nil {
		return id, nil
	}
	return a.send(ctx, b, target, "text", map[string]any{"text": text}, replyTo)
}

// larkSendToken 选出发消息 / 更新卡片 / 上传资源要用的 token。
//
// 用户身份模式已开启且 access_token 未过期时用 user_access_token（飞书会按
// 「智能体代发」展示应用头像与名称）；否则回落到 tenant_access_token（机器人
// 身份）。刷新由 Supervisor 在发送前做，这里只读结果。
func larkSendToken(ctx context.Context, b Bot) (token string, user bool, err error) {
	if larkUserSendUsable(b) {
		return b.LarkUser.AccessToken, true, nil
	}
	token, err = larkAccessToken(ctx, b)
	return token, false, err
}

func (larkAdapter) send(ctx context.Context, b Bot, target SendTarget, msgType string, content any, replyTo string) (string, error) {
	token, user, err := larkSendToken(ctx, b)
	if err != nil {
		return "", err
	}
	return larkAdapter{}.sendWithToken(ctx, b, target, msgType, content, replyTo, token, user)
}

// sendAsBot 固定用应用身份发送（审批 / 提问卡片走这条：卡片按钮回调和就地更新
// 都依赖机器人自己就是发送者，不能因为开了代发就变成用户发的卡）。
func (larkAdapter) sendAsBot(ctx context.Context, b Bot, target SendTarget, msgType string, content any, replyTo string) (string, error) {
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	return larkAdapter{}.sendWithToken(ctx, b, target, msgType, content, replyTo, token, false)
}

func (larkAdapter) sendWithToken(ctx context.Context, b Bot, target SendTarget, msgType string, content any, replyTo string, token string, user bool) (string, error) {
	// content 在飞书这边是**一段 JSON 字符串**，不是嵌套对象。
	// 用不转义 HTML 的编码：卡片 JSON 的大小按解析后的 content 计数，Go 默认把
	// `<`/`>` 写成 `\u003c` 会把体积算大、也会让截断判断失真（见 larkReplyCardOf）。
	raw, err := marshalLarkContent(content)
	if err != nil {
		return "", err
	}
	body := map[string]any{"msg_type": msgType, "content": string(raw)}
	base := larkBase(larkDomain(b))
	endpoint := base + "/open-apis/im/v1/messages?receive_id_type=chat_id"
	// 用户身份模式下**不走 reply 路由**：以用户身份回复用户自己的消息，会在气泡里
	// 引一条自己说的话（而且 DSH 的代发消息是直接发到会话里）。改为直接发一条新消息；
	// 机器人身份保持原来的 reply 路由。
	if replyTo != "" && !user {
		endpoint = base + "/open-apis/im/v1/messages/" + url.PathEscape(replyTo) + "/reply"
	} else {
		body["receive_id"] = target.ChatID
	}
	var out struct {
		MessageID string `json:"message_id"`
	}
	if err := larkCall(ctx, http.MethodPost, endpoint, token, body, &out); err != nil {
		return "", err
	}
	if out.MessageID != "" {
		rememberLarkSentMessage(out.MessageID)
	}
	return out.MessageID, nil
}

// --- 自己发出的消息 id 去重 -------------------------------------------------
//
// 用户身份（代发）发出的消息在飞书那边 sender_type 是 user，平台可能把它作为
// im.message.receive_v1 再推回给机器人——不挡就是机器人把自己的回答当新指令，
// 越聊越长。发出去的 message_id 记一份有界表，入站事件命中就丢弃。
// 机器人身份的消息平台不会回推，但一起记着无害（同一条出口）。
var larkSentMessages = struct {
	sync.Mutex
	items map[string]time.Time
	order []string
}{items: map[string]time.Time{}}

const (
	larkSentMessageTTL = time.Hour
	larkSentMessageMax = 1000
)

func rememberLarkSentMessage(id string) {
	if id == "" {
		return
	}
	now := time.Now()
	larkSentMessages.Lock()
	defer larkSentMessages.Unlock()
	larkSentMessages.items[id] = now
	larkSentMessages.order = append(larkSentMessages.order, id)
	for len(larkSentMessages.order) > larkSentMessageMax {
		old := larkSentMessages.order[0]
		larkSentMessages.order = larkSentMessages.order[1:]
		delete(larkSentMessages.items, old)
	}
	for id, at := range larkSentMessages.items {
		if now.Sub(at) > larkSentMessageTTL {
			delete(larkSentMessages.items, id)
		}
	}
}

func larkSentMessage(id string) bool {
	if id == "" {
		return false
	}
	now := time.Now()
	larkSentMessages.Lock()
	defer larkSentMessages.Unlock()
	at, ok := larkSentMessages.items[id]
	if !ok {
		return false
	}
	if now.Sub(at) > larkSentMessageTTL {
		delete(larkSentMessages.items, id)
		return false
	}
	return true
}

// larkOwnEcho 报告这条入站消息是不是我们自己刚发出去的那条（代发回环）。
func larkOwnEcho(in Inbound) bool {
	return larkSentMessage(in.MsgID)
}

// marshalLarkContent 把要塞进 content 字符串的 JSON 编码出来，等价于 JS 的
// JSON.stringify（不把 `<`、`>`、`&` 转成 \u003c）：飞书按这份字符串算卡片体积。
func marshalLarkContent(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// larkPostContent 把一段 markdown 拆成富文本段落。
//
// 只做一件事：围栏代码块进 code_block，其余进 text。**不重写正文**——飞书的富文本
// 表达能力有限（没有标题层级、没有表格），自己再拼一套转换只会把原文改坏。
// larkPostContent 把一段 markdown 包成飞书富文本（post）。
//
// 用 **`md` 节点**而不是 `text`：`md` 按 CommonMark + GFM 渲染，模型输出里的
// 标题 / 列表 / 代码块 / 表格都能原样出来；`text` 是纯文本，`**加粗**` 和
// ```` ``` ```` 会当成字面量显示（与 dsh 的 post 模式同一个取舍）。
//
// **不重写正文**：只在代码围栏处切段（围栏本身交还给 markdown 渲染器，不自己
// 拆 tag）。飞书的 per-paragraph 结构要求每一行是独立的一段，而 md 节点自己
// 就能吃掉换行——所以整段正文可以是一个节点。
// larkPostMaxBytes 是飞书 post 正文的上限（平台按 JSON 编码后的字节算，
// 超过直接拒绝整条消息）。dsh 的 `limit.payload.bytes` 也是这个数。
//
// 留一点余量给 `title` 与 JSON 包装：正文按 28KB 截，整份 body 就还在 30KB 内。
const larkPostMaxBytes = 28 << 10

func larkPostContent(text string) map[string]any {
	// **超长先截断**：不截的话平台会拒掉整条回复，用户什么都收不到。
	// 截断处留一句说明（Web 端能看全文），与 supervisor 的 replyMax 同一套取向。
	if len(text) > larkPostMaxBytes {
		text = truncateUTF8(text, larkPostMaxBytes) + "\n\n…（内容过长，已截断，完整回答见 Web 端）"
	}
	// 一段一个 md 节点：单段时最省，多段时也能保住空的视觉分隔。
	// 平台要求 content 至少有一段、且每段至少有一个节点。
	rows := splitLarkParagraphs(text)
	paras := make([]any, 0, len(rows))
	for _, row := range rows {
		paras = append(paras, []any{map[string]any{"tag": "md", "content": row}})
	}
	if len(paras) == 0 {
		paras = append(paras, []any{map[string]any{"tag": "md", "content": text}})
	}
	return map[string]any{
		"zh_cn": map[string]any{"title": "", "content": paras},
	}
}

// truncateUTF8 按字节截断但不切断 UTF-8 序列（切在半个汉字上会送出无效 JSON）。
func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	b := []byte(s[:max])
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return string(b)
}

// splitLarkParagraphs 把正文按**代码围栏**切成不破坏围栏的几段。
//
// 切分的唯一目的：围栏中间不能断开（断了 markdown 渲染器就认不出代码块）。
// 其余换行交给 md 节点自己处理。
func splitLarkParagraphs(text string) []string {
	if !strings.Contains(text, "```") {
		return []string{text}
	}
	var out []string
	var cur strings.Builder
	inFence := false
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			// 围栏行之前的内容单独成段（围栏起始），围栏结束也是。
			cur.WriteString(line)
			cur.WriteString("\n")
			if !inFence {
				out = append(out, strings.TrimRight(cur.String(), "\n"))
				cur.Reset()
			}
			continue
		}
		cur.WriteString(line)
		cur.WriteString("\n")
	}
	if s := strings.TrimRight(cur.String(), "\n"); s != "" {
		out = append(out, s)
	}
	// 一次切分都没发生（围栏没闭合）时整段归还，别把正文拆散。
	if len(out) == 0 {
		return []string{text}
	}
	return out
}

// SendMedia 实现 MediaAdapter：先上传图片拿 image_key，再发一条 `msg_type=image`
// 的消息（content 是 `{"image_key":"img_xxx"}`）。
//
// 上传走 `POST /open-apis/im/v1/images`（multipart：`image_type=message` + 文件字段
// `image`，单张上限 10MB），字段规格对照 DSH 的 Lark 适配器（prepare.ts）。
// image_key 属于应用而不是聊天，所以同一个 key 可在任意会话复用；我们每次现传。
func (a larkAdapter) SendMedia(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error) {
	if !strings.HasPrefix(media.MediaType, "image/") {
		return a.sendLarkFile(ctx, b, target, media, replyTo)
	}
	token, user, err := larkSendToken(ctx, b)
	if err != nil {
		return "", err
	}
	// 上传与发送要用同一个身份：用户身份上传缺 im:resource 用户权限时，退回机器人
	// 身份把图片发出去——「没有代发标识」好过「图片丢了」。
	key, err := larkUploadImageWithToken(ctx, b, media, token)
	if err != nil && user {
		botToken, terr := larkAccessToken(ctx, b)
		if terr == nil {
			if key2, uerr := larkUploadImageWithToken(ctx, b, media, botToken); uerr == nil {
				return a.sendWithToken(ctx, b, target, "image", map[string]any{"image_key": key2}, replyTo, botToken, false)
			}
		}
		return "", err
	}
	if err != nil {
		return "", err
	}
	return a.sendWithToken(ctx, b, target, "image", map[string]any{"image_key": key}, replyTo, token, user)
}

const (
	larkImageMaxBytes = 10 << 20
	larkFileMaxBytes  = 30 << 20
)

// sendLarkFile 把非图片文件作为飞书文件消息发出（上传 /im/v1/files → msg_type=file）。
func (a larkAdapter) sendLarkFile(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error) {
	if len(media.Data) == 0 {
		return "", fmt.Errorf("bot/lark: 文件内容为空")
	}
	if len(media.Data) > larkFileMaxBytes {
		return "", fmt.Errorf("bot/lark: 文件超过飞书上限（%d MB）", larkFileMaxBytes>>20)
	}
	token, user, err := larkSendToken(ctx, b)
	if err != nil {
		return "", err
	}
	key, err := larkUploadFileWithToken(ctx, b, media, token)
	if err != nil && user {
		// 与图片一致：用户身份上传缺权限时退回机器人身份，先保证文件发得出去。
		botToken, terr := larkAccessToken(ctx, b)
		if terr == nil {
			if key2, uerr := larkUploadFileWithToken(ctx, b, media, botToken); uerr == nil {
				return a.sendWithToken(ctx, b, target, "file", map[string]any{"file_key": key2}, replyTo, botToken, false)
			}
		}
		return "", err
	}
	if err != nil {
		return "", err
	}
	return a.sendWithToken(ctx, b, target, "file", map[string]any{"file_key": key}, replyTo, token, user)
}

// larkUploadFileWithToken 上传一个文件到飞书，返回 file_key。
func larkUploadFileWithToken(ctx context.Context, b Bot, media OutboundMedia, token string) (string, error) {
	if len(media.Data) == 0 {
		return "", fmt.Errorf("bot/lark: 文件内容为空")
	}
	if len(media.Data) > larkFileMaxBytes {
		return "", fmt.Errorf("bot/lark: 文件超过飞书上限（%d MB）", larkFileMaxBytes>>20)
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = "file"
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	if err := w.WriteField("file_type", "stream"); err != nil {
		return "", err
	}
	if err := w.WriteField("file_name", name); err != nil {
		return "", err
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, strings.ReplaceAll(strings.ReplaceAll(name, `"`, `\"`), "\r", "")))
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
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/files"
	var out struct {
		FileKey string `json:"file_key"`
	}
	if err := larkMultipartCall(ctx, endpoint, token, w.FormDataContentType(), buf.Bytes(), &out); err != nil {
		return "", err
	}
	if strings.TrimSpace(out.FileKey) == "" {
		return "", fmt.Errorf("bot/lark: 上传文件没有返回 file_key")
	}
	return out.FileKey, nil
}

// larkUploadImageWithToken 上传一张图片到飞书，返回 image_key。
func larkUploadImageWithToken(ctx context.Context, b Bot, media OutboundMedia, token string) (string, error) {
	if len(media.Data) == 0 {
		return "", fmt.Errorf("bot/lark: 图片内容为空")
	}
	if len(media.Data) > larkImageMaxBytes {
		return "", fmt.Errorf("bot/lark: 图片超过飞书上限（%d MB）", larkImageMaxBytes>>20)
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = "image" + larkImageExt(media.MediaType)
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	if err := w.WriteField("image_type", "message"); err != nil {
		return "", err
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="image"; filename="%s"`, strings.ReplaceAll(strings.ReplaceAll(name, `"`, `\"`), "\r", "")))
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
	url := larkBase(larkDomain(b)) + "/open-apis/im/v1/images"
	var out struct {
		ImageKey string `json:"image_key"`
	}
	if err := larkMultipartCall(ctx, url, token, w.FormDataContentType(), buf.Bytes(), &out); err != nil {
		return "", err
	}
	if strings.TrimSpace(out.ImageKey) == "" {
		return "", fmt.Errorf("bot/lark: 上传图片没有返回 image_key")
	}
	return out.ImageKey, nil
}

func larkImageExt(mediaType string) string {
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "image/png":
		return ".png"
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/bmp":
		return ".bmp"
	}
	return ".png"
}

// --- 回答卡片（流式） ---------------------------------------------------------
//
// 对齐 dsh 的 card 模式：普通回答发成 **interactive 卡片（Card JSON 2.0）**，
// 正文是一个 `markdown` 组件；流式阶段用 `PATCH /im/v1/messages/{message_id}`
// 把整张卡片就地替换，不建 CardKit 实体、也不开 platform streaming_mode。
//
// 为什么**不走 CardKit**（dsh 的 bot.ts 注释里实测过）：CardKit streaming 有十分钟
// 过期窗口、会拒绝对卡片的回调更新、卡片还不可转发；而普通 interactive 卡片
// 单条消息可编辑次数没有硬上限（实测 400 次未被拒），只受每条消息 5 QPS 限制，
// supervisor 的 300ms 节流正好低于它。
//
// 为什么是 **2.0 的 markdown 组件**而不是 1.0 的 `lark_md`：标题 / 列表 / 代码块 /
// 表格都由平台按 CommonMark + GFM 渲染，和 dsh 的卡片同一种写法。审批卡片仍走
// 1.0（`larkCardOf`，按钮回调已验证），两者不要互相改。

// larkReplyElementID 是回答卡片里那个 markdown 组件的稳定 id（dsh 的
// `cardElementId` 同一规则：`e` + base32(sha1("reply"))[0..15]）。
// 每次 PATCH 都发整张卡片，但稳定 id 让平台把它当成同一个元素更新。
const larkReplyElementID = "euxp5dyvbkqj4eoo"

// larkReplyCardMaxBytes 是单张卡片 JSON 的上限（dsh 的 `limit.payload.bytes`）。
// 平台按 JSON 编码后的字节算，超过直接拒绝整条消息（300305 / 230025）。
const larkReplyCardMaxBytes = 30_000

// larkReplyCardTruncatedNote 是截断处的说明：回答超长时要让人知道去哪儿看全文。
const larkReplyCardTruncatedNote = "\n\n…（内容过长，已截断，完整回答见 Web 端）"

// larkReplyCardOf 把一段 markdown 包成 Card JSON 2.0（`update_multi: true` 是
// PATCH 的前提）。超长按最终 JSON 的字节数截断，不会把整条消息送成平台拒收。
func larkReplyCardOf(text string) map[string]any {
	return larkReplyCardWithText(fitLarkReplyCardText(text))
}

func larkReplyCardWithText(text string) map[string]any {
	return map[string]any{
		"schema": "2.0",
		"config": map[string]any{"update_multi": true},
		"body": map[string]any{
			"elements": []any{
				map[string]any{
					"tag":        "markdown",
					"element_id": larkReplyElementID,
					"content":    text,
					"text_align": "left",
				},
			},
		},
	}
}

// fitLarkReplyCardText 把正文压进 30KB 的卡片 JSON 预算里：
//   - 先补齐未闭合的代码围栏（流式中间态经常停在 ``` 里，不闭上的话后面的字
//     会被平台当成代码块）；
//   - 超限时按 rune 二分，每次都把「截断后的前缀」重新闭围栏再拼说明，实际量
//     JSON 字节数——`"` / 换行 / 反斜杠转义之后会比原文字节多，不能拿原文字节估。
func fitLarkReplyCardText(text string) string {
	text = closeLarkOpenFence(text)
	if larkReplyCardBytes(text) <= larkReplyCardMaxBytes {
		return text
	}
	runes := []rune(text)
	lo, hi := 0, len(runes)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		candidate := closeLarkOpenFence(string(runes[:mid])) + larkReplyCardTruncatedNote
		if larkReplyCardBytes(candidate) <= larkReplyCardMaxBytes {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return closeLarkOpenFence(string(runes[:lo])) + larkReplyCardTruncatedNote
}

func larkReplyCardBytes(text string) int {
	raw, err := marshalLarkContent(larkReplyCardWithText(text))
	if err != nil {
		return larkReplyCardMaxBytes + 1
	}
	return len(raw)
}

// closeLarkOpenFence 在正文里的代码围栏未闭合时补一个结束围栏。
//
// 只认行首（最多三个空格缩进）的 ``` / ~~~，结束围栏要求至少同字符、同长度，
// 尾部只能有空白——与 CommonMark 的规则一致，避免把行内反引号误当成围栏。
func closeLarkOpenFence(text string) string {
	var open byte
	openLen := 0
	for _, line := range strings.Split(text, "\n") {
		rest := line
		indent := 0
		for indent < len(rest) && rest[indent] == ' ' {
			indent++
		}
		if indent > 3 {
			continue
		}
		trimmed := rest[indent:]
		if open == 0 {
			if len(trimmed) < 3 || (trimmed[0] != '`' && trimmed[0] != '~') {
				continue
			}
			ch := trimmed[0]
			n := 0
			for n < len(trimmed) && trimmed[n] == ch {
				n++
			}
			if n >= 3 {
				open, openLen = ch, n
			}
			continue
		}
		if len(trimmed) < openLen || trimmed[0] != open {
			continue
		}
		n := 0
		for n < len(trimmed) && trimmed[n] == open {
			n++
		}
		if n >= openLen && strings.TrimSpace(trimmed[n:]) == "" {
			open, openLen = 0, 0
		}
	}
	if open == 0 {
		return text
	}
	return text + "\n" + strings.Repeat(string(open), openLen)
}

// SendReplyCard 实现 CardReplyAdapter：回答发成 interactive 卡片。
func (a larkAdapter) SendReplyCard(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	return a.send(ctx, b, target, "interactive", larkReplyCardOf(text), replyTo)
}

// UpdateReplyCard 实现 CardReplyAdapter：PATCH 同一条消息的卡片内容。
func (a larkAdapter) UpdateReplyCard(ctx context.Context, b Bot, _ SendTarget, messageID, text string) error {
	if messageID == "" {
		return fmt.Errorf("bot/lark: 缺少要更新的消息 id")
	}
	// 平台要求更新卡片的身份与发卡身份一致：代发模式发的卡要用同一个 UAT 更新。
	token, _, err := larkSendToken(ctx, b)
	if err != nil {
		return err
	}
	raw, err := marshalLarkContent(larkReplyCardOf(text))
	if err != nil {
		return err
	}
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" + url.PathEscape(messageID)
	return larkCall(ctx, http.MethodPatch, endpoint, token, map[string]any{"content": string(raw)}, nil)
}

// DeleteReplyCard 实现 CardReplyAdapter：撤回一条回答卡片（撤回并重发的兜底）。
func (a larkAdapter) DeleteReplyCard(ctx context.Context, b Bot, _ SendTarget, messageID string) error {
	if messageID == "" {
		return nil
	}
	token, _, err := larkSendToken(ctx, b)
	if err != nil {
		return err
	}
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" + url.PathEscape(messageID)
	return larkCall(ctx, http.MethodDelete, endpoint, token, nil, nil)
}

// --- 审批卡片 ----------------------------------------------------------------

// SendCard 发一张审批卡，返回平台消息 id（之后 UpdateCard 要用）。
//
// 审批 / 提问卡片**固定用应用身份**：按钮回调、就地更新都要求发送者是机器人；
// 走代发变成用户发的卡之后，更新与回调都会出问题。
func (a larkAdapter) SendCard(ctx context.Context, b Bot, target SendTarget, card Card, replyTo string) (string, error) {
	return a.sendAsBot(ctx, b, target, "interactive", larkCardOf(card), replyTo)
}

// UpdateCard 就地更新一张卡片（点了按钮之后把按钮换成结论）。
//
// 平台只允许更新**本应用发出的卡片**，且卡片要带 `config.update_multi`；
// 失败不致命——卡片停在原样只是难看，审批结论已经生效了。
func (a larkAdapter) UpdateCard(ctx context.Context, b Bot, target SendTarget, messageID, _ string, card Card) error {
	if messageID == "" {
		return nil
	}
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	raw, err := marshalLarkContent(larkCardOf(card))
	if err != nil {
		return err
	}
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" + url.PathEscape(messageID)
	return larkCall(ctx, http.MethodPatch, endpoint, token, map[string]any{"content": string(raw)}, nil)
}

// larkCardOf 拼一张卡片（card 1.0 的 div / lark_md + action 按钮）。
//
// 用 1.0 而不是 2.0：`lark_md` 与 `action` 这一组在客户端上的支持最广，2.0 需要
// 整个 body 带 schema 版本、老客户端渲染不出来。
//
// **按钮的回调数据必须写在 `behaviors` 里**（`{type:"callback", value:{…}}`），
// 不是组件上的 `value` 字段。写错的话卡片渲染完全正常、按钮点得下去，但**平台
// 不会推 `card.action.trigger`**——回调根本到不了我们这边。这是本文件里最容易
// 踩空的一处（见 docs/pitfalls/bots.md）。
func larkCardOf(card Card) map[string]any {
	md := card.Body
	if card.Title != "" {
		md = "**" + card.Title + "**\n" + md
	}
	elements := []any{
		map[string]any{"tag": "div", "text": map[string]any{"tag": "lark_md", "content": md}},
	}
	if len(card.Buttons) > 0 {
		actions := make([]any, 0, len(card.Buttons))
		for _, btn := range card.Buttons {
			value := larkButtonValue(btn)
			kind := "default"
			if btn.Danger {
				kind = "danger"
			} else if btn.Allow {
				kind = "primary"
			}
			actions = append(actions, map[string]any{
				"tag":  "button",
				"text": map[string]any{"tag": "plain_text", "content": btn.Text},
				"type": kind,
				// **回传交互只能通过 behaviors**：写在组件顶层的 value 不会触发回调。
				"behaviors": []any{
					map[string]any{"type": "callback", "value": value},
				},
			})
		}
		elements = append(elements, map[string]any{"tag": "action", "actions": actions})
	}
	// update_multi 是「能就地更新」的前提，少了它 PATCH 会被拒。
	return map[string]any{
		"config":   map[string]any{"wide_screen_mode": true, "update_multi": true},
		"elements": elements,
	}
}

// larkButtonValue 是按钮回传的数据（`behaviors[].value`），点回来在 `action.value` 里。
func larkButtonValue(btn CardButton) map[string]any {
	value := map[string]any{"allow": btn.Allow}
	if btn.SessionID != "" {
		value["session"] = btn.SessionID
	}
	if btn.RequestID != "" {
		value["request"] = btn.RequestID
	}
	if len(btn.Answers) > 0 {
		value["answers"] = btn.Answers
	}
	return value
}

// larkActionOf 解析一次卡片按钮点击。
//
// 返回的 toast 是给用户看的一句话（ACK 里带回去，点完立刻有反馈）。
func larkActionOf(botID string, raw json.RawMessage) (Action, string, bool) {
	var ev struct {
		Operator struct {
			OpenID string `json:"open_id"`
		} `json:"operator"`
		Action struct {
			Value map[string]any `json:"value"`
		} `json:"action"`
		Context struct {
			OpenChatID    string `json:"open_chat_id"`
			OpenMessageID string `json:"open_message_id"`
		} `json:"context"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		return Action{}, "", false
	}
	sessionID, _ := ev.Action.Value["session"].(string)
	requestID, _ := ev.Action.Value["request"].(string)
	allow, hasAllow := ev.Action.Value["allow"].(bool)
	// 不是我们发的按钮（别人的卡片、或者值是别的形状）：不回包、不猜。
	if !hasAllow || requestID == "" || sessionID == "" {
		return Action{}, "", false
	}
	act := Action{
		BotID:     botID,
		ChatID:    ev.Context.OpenChatID,
		SenderID:  ev.Operator.OpenID,
		SessionID: sessionID,
		RequestID: requestID,
		MessageID: ev.Context.OpenMessageID,
		Allow:     allow,
	}
	// **聊天类型不能从 id 猜**：飞书群聊与单聊都是 `oc_` 前缀。
	//
	// 回调本身也不带 chat_type，要判只能调 `/im/v1/chats/{id}` 查 `chat_mode`——
	// 那会在「收到点击后 3 秒内要 ACK」的路径上加一次网络往返。所以这里留空，
	// 由 supervisor 按绑定表填（通知是我们发的，绑定里就有 kind，见 OnAction）。
	// 模型提问的选项按钮：value 里带 `answers`（`{问题原文: label}`）。
	if raw, ok := ev.Action.Value["answers"].(map[string]any); ok {
		answers := make(map[string]string, len(raw))
		for k, v := range raw {
			if s, ok := v.(string); ok {
				answers[k] = s
			}
		}
		if len(answers) > 0 {
			act.Answers = answers
		}
	}
	toast := "已拒绝"
	if allow {
		toast = "已允许"
	}
	return act, toast, true
}
