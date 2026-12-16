// 钉钉机器人扫码授权（设备流，官方 OpenClaw 插件 device-auth 协议）。
//
// 钉钉本来要用户去开放平台后台建应用、勾权限、拿 Client ID / Secret 填进来。
// 扫码这条路（钉钉官方 OpenClaw 连接器 `dingtalk-openclaw-connector` 用的同一套
// 设备流）把它压成「扫一下」：**一键创建机器人应用，自动预置
// qyapi_robot_sendmsg / Card.Streaming.Write / Card.Instance.Write 三个权限**
// ——正好是我们 dingtalk 适配器要的那组，不用再去后台勾。
//
// 三步，全在 `https://oapi.dingtalk.com`：
//
//	POST /app/registration/init   {source}          → {nonce}（5 分钟）
//	POST /app/registration/begin  {nonce}           → {device_code, verification_uri_complete, expires_in, interval}
//	POST /app/registration/poll   {device_code}     → {status: WAITING|SUCCESS|FAIL|EXPIRED, client_id, client_secret, fail_reason}
//
// 二维码内容就是 begin 返回的 `verification_uri_complete`
// （`https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=…`）。
//
// 凭据写回机器人的方式与手工填的完全等价（`Store.SetDingtalkCredentials` →
// 同一对 AppID / Secret 字段）。**client_secret 绝不回传浏览器**。
package bot

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// dingtalkRegHost 是设备流接口的宿主（测试可以覆盖成 httptest 的地址）。
var dingtalkRegHost = "https://oapi.dingtalk.com"

// dingtalkRegSource 是接入方标识（会出现在授权页上）。
//
// **必须是钉钉白名单里的值**：用自造的值（比如 "ccweb"）时，`init` 与 `begin`
// 都照样返回成功，但授权页上是「**当前组织无法使用此接入方**」，扫了也白扫。
// 实测白名单里认的值只有这几个（2026-11 实测）：
//
//	OPEN_CLAW / DING_DWS_CLAW / HERMES / OPENCLAW（任意大小写归一成带下划线的形式）
//
// 其余（ccweb / WORKBUDDY / CLAWDBOT / MOLTBOT …）会被静默丢掉 `source` 参数——
// 而**丢掉 source 之后授权页仍然打不开**（那就是「当前组织无法使用此接入方」
// 的来源）。所以这里用官方钉钉连接器的默认值 `DING_DWS_CLAW`：它是钉钉自己
// 在 `dingtalk-openclaw-connector` 里写的那个，任何组织扫码都能走。
const dingtalkRegSource = "DING_DWS_CLAW"

// dingtalkRegHTTP 是设备流用的 HTTP 客户端（境内站点，不走代理）。
var dingtalkRegHTTP = &http.Client{Timeout: 15 * time.Second}

// DingtalkBindSession 是一次进行中的扫码授权。
type DingtalkBindSession struct {
	ID        string
	DeviceCode string
	QrcodeURL string
	// Interval 是服务端建议的轮询间隔（秒），begin 里给的。
	Interval  int
	StartedAt time.Time
	ExpiresIn time.Duration
}

// dingtalkBindSessions 是进行中的绑定会话表（进程内、有界、重启即失）。
var dingtalkBindSessions = struct {
	sync.Mutex
	m     map[string]*DingtalkBindSession
	order []string
}{m: map[string]*DingtalkBindSession{}}

const dingtalkBindSessionMax = 16

// DingtalkBindResult 是一次轮询的结果。
type DingtalkBindResult struct {
	// Status 是原始状态：WAITING / SUCCESS / FAIL / EXPIRED。
	Status string
	// Done 表示流程结束（SUCCESS 或 FAIL/EXPIRED）。
	Done bool
	// AppID / AppSecret 只在 SUCCESS 时有值。
	AppID     string
	AppSecret string
	Message   string
}

// dingtalkRegEnvelope 是设备流三个接口的通用信封（errcode 0 表示成功）。
type dingtalkRegEnvelope struct {
	Errcode  int             `json:"errcode"`
	Errmsg   string          `json:"errmsg"`
	Data     json.RawMessage `json:"-"`
}

// dingtalkRegPost 向设备流接口发一个 POST JSON 请求，并校验 errcode。
func dingtalkRegPost(ctx context.Context, path string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	u := strings.TrimRight(dingtalkRegHost, "/") + path
	resp, err := doRetry(ctx, dingtalkRegHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/dingtalk: 扫码授权请求失败: %w", err)
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/dingtalk: %s（%s）: %s", path, resp.Status, truncate(string(bodyBytes), 200)), resp.StatusCode)
	}
	// 先解 errcode（三个接口都用它表示成败），再解业务字段。
	var env struct {
		Errcode int    `json:"errcode"`
		Errmsg  string `json:"errmsg"`
	}
	if err := json.Unmarshal(bodyBytes, &env); err != nil {
		return fmt.Errorf("bot/dingtalk: 解析 %s 响应: %w", path, err)
	}
	if env.Errcode != 0 {
		return fmt.Errorf("bot/dingtalk: %s 失败: %s（errcode=%d）", path, firstNonEmpty(env.Errmsg, "平台返回错误"), env.Errcode)
	}
	if out != nil {
		if err := json.Unmarshal(bodyBytes, out); err != nil {
			return fmt.Errorf("bot/dingtalk: 解析 %s 响应: %w", path, err)
		}
	}
	return nil
}

// StartDingtalkBind 发起一次扫码授权，返回会话 id 与二维码内容（一个链接）。
func StartDingtalkBind(ctx context.Context) (sessionID, qrcodeURL string, err error) {
	// 第一步：init 拿 nonce（5 分钟有效）。
	var initResp struct {
		Nonce string `json:"nonce"`
	}
	if err := dingtalkRegPost(ctx, "/app/registration/init", map[string]any{"source": dingtalkRegSource}, &initResp); err != nil {
		return "", "", err
	}
	if initResp.Nonce == "" {
		return "", "", errors.New("bot/dingtalk: init 没有返回 nonce")
	}
	// 第二步：begin 拿 device_code 与授权链接。
	var beginResp struct {
		DeviceCode              string `json:"device_code"`
		VerificationURIComplete string `json:"verification_uri_complete"`
		ExpiresIn               int    `json:"expires_in"`
		Interval                int    `json:"interval"`
	}
	if err := dingtalkRegPost(ctx, "/app/registration/begin", map[string]any{"nonce": initResp.Nonce}, &beginResp); err != nil {
		return "", "", err
	}
	if beginResp.DeviceCode == "" || beginResp.VerificationURIComplete == "" {
		return "", "", errors.New("bot/dingtalk: begin 没有返回 device_code 或授权链接")
	}
	expires := time.Duration(beginResp.ExpiresIn) * time.Second
	if expires <= 0 {
		expires = 2 * time.Hour
	}
	interval := beginResp.Interval
	if interval <= 0 {
		interval = 2
	}
	id := randomID()
	now := time.Now()
	dingtalkBindSessions.Lock()
	for k, v := range dingtalkBindSessions.m {
		if now.Sub(v.StartedAt) > v.ExpiresIn {
			delete(dingtalkBindSessions.m, k)
		}
	}
	dingtalkBindSessions.m[id] = &DingtalkBindSession{
		ID:         id,
		DeviceCode: beginResp.DeviceCode,
		QrcodeURL:  beginResp.VerificationURIComplete,
		Interval:   interval,
		StartedAt:  now,
		ExpiresIn:  expires,
	}
	dingtalkBindSessions.order = append(dingtalkBindSessions.order, id)
	for len(dingtalkBindSessions.order) > dingtalkBindSessionMax {
		old := dingtalkBindSessions.order[0]
		dingtalkBindSessions.order = dingtalkBindSessions.order[1:]
		delete(dingtalkBindSessions.m, old)
	}
	dingtalkBindSessions.Unlock()
	return id, beginResp.VerificationURIComplete, nil
}

// PollDingtalkBind 轮询一次扫码授权结果。
//
// status：WAITING（继续等）/ SUCCESS（拿 client_id + client_secret）/
// FAIL（fail_reason）/ EXPIRED。
func PollDingtalkBind(ctx context.Context, sessionID string) (DingtalkBindResult, error) {
	dingtalkBindSessions.Lock()
	s := dingtalkBindSessions.m[sessionID]
	dingtalkBindSessions.Unlock()
	if s == nil {
		return DingtalkBindResult{}, errors.New("bot/dingtalk: 授权会话不存在或已过期，请重新发起")
	}
	if time.Since(s.StartedAt) > s.ExpiresIn {
		dingtalkBindSessions.Lock()
		delete(dingtalkBindSessions.m, sessionID)
		dingtalkBindSessions.Unlock()
		return DingtalkBindResult{Status: "EXPIRED", Done: true, Message: "二维码已过期，请重新发起"}, nil
	}

	var pollResp struct {
		Status       string `json:"status"`
		ClientID     string `json:"client_id"`
		ClientSecret string `json:"client_secret"`
		FailReason   string `json:"fail_reason"`
	}
	if err := dingtalkRegPost(ctx, "/app/registration/poll", map[string]any{"device_code": s.DeviceCode}, &pollResp); err != nil {
		return DingtalkBindResult{}, err
	}
	status := strings.ToUpper(strings.TrimSpace(pollResp.Status))
	switch status {
	case "SUCCESS":
		if pollResp.ClientID == "" || pollResp.ClientSecret == "" {
			return DingtalkBindResult{}, errors.New("bot/dingtalk: 授权成功但平台没有返回凭据")
		}
		dingtalkBindSessions.Lock()
		delete(dingtalkBindSessions.m, sessionID)
		dingtalkBindSessions.Unlock()
		return DingtalkBindResult{
			Status:    "SUCCESS",
			Done:      true,
			AppID:     pollResp.ClientID,
			AppSecret: pollResp.ClientSecret,
			Message:   "授权成功",
		}, nil
	case "FAIL", "EXPIRED":
		dingtalkBindSessions.Lock()
		delete(dingtalkBindSessions.m, sessionID)
		dingtalkBindSessions.Unlock()
		msg := pollResp.FailReason
		if msg == "" {
			msg = "授权已失效，请重新发起"
		}
		return DingtalkBindResult{Status: status, Done: true, Message: msg}, nil
	}
	return DingtalkBindResult{Status: "WAITING", Message: "等待扫码"}, nil
}

// DingtalkBindInterval 返回这个会话建议的轮询间隔（秒）；会话不在时返回 0。
func DingtalkBindInterval(sessionID string) int {
	dingtalkBindSessions.Lock()
	defer dingtalkBindSessions.Unlock()
	if s := dingtalkBindSessions.m[sessionID]; s != nil {
		return s.Interval
	}
	return 0
}
