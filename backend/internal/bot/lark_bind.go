// 飞书 / Lark 机器人扫码创建应用（OAuth 2.0 Device Authorization Grant，RFC 8628）。
//
// 飞书开放平台提供「一键创建应用」：用户扫码确认后**自动注册应用并预置好
// Bot 能力、长连接模式、im.message.receive_v1 事件、card.action.trigger 回调与
// IM scope**（`archetype=PersonalAgent` 模板），拿到的 client_id / client_secret
// 直接填进 lark 适配器即可——不用去后台建应用、勾权限、订阅事件、再发布。
//
// 协议全在账号域 `accounts.feishu.cn`（**不是** open.feishu.cn）：
//
//	POST /oauth/v1/app/registration  (form 编码)
//	  action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id+tenant_brand
//	    → {device_code, user_code, verification_uri_complete, expires_in, interval}
//	  action=poll&device_code=…
//	    → 成功：{client_id, client_secret, user_info:{open_id, tenant_brand}}
//	    → 等待：HTTP 400 + {error:"authorization_pending"}
//	    → 其它：slow_down / access_denied / expired_token / invalid_grant
//
// **国际版（Lark）**：`tenant_brand=lark` 且 client_secret 为空时，要切到
// `accounts.larksuite.com` 用同一个 device_code 再 poll 一次拿 secret（官方 SDK
// 的做法）。扫码链接里的域名也跟着换。
package bot

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// larkRegAccountsBase 是飞书账号域（国际版是 accounts.larksuite.com）。
var larkRegAccountsBase = "https://accounts.feishu.cn"

// larkRegLarkAccountsBase 是 Lark 国际版的账号域。
var larkRegLarkAccountsBase = "https://accounts.larksuite.com"

// larkRegPath 是应用注册的设备流端点。
const larkRegPath = "/oauth/v1/app/registration"

// larkRegHTTP 是设备流用的 HTTP 客户端。
var larkRegHTTP = &http.Client{Timeout: 15 * time.Second}

// larkRegArchetype 是应用模板：PersonalAgent 自动配好 Bot + 长连接 + IM 事件。
const larkRegArchetype = "PersonalAgent"

// larkRegSource 是接入方标识（会出现在授权页 URL 的 source 参数里）。
const larkRegSource = "ccweb"

// larkBindUserScopes 是扫码创建应用时顺带申请的用户身份权限（智能体代发要用）。
//
// 飞书「智能体应用」模板默认只带应用身份权限与 offline_access；没有
// im:message.send_as_user 时用户授权页会报 20027（授权链接直接打不开）。
// 这些权限作为创建页的 addons 增量传入，用户确认时一并申请。
var larkBindUserScopes = []string{"im:message", "im:message.send_as_user", "im:resource", "offline_access"}

// larkBindAddons 把 addons 参数编码成飞书创建页要求的形状：JSON → gzip → 无填充 base64url。
// 与 DSH 的 im-connector-lark manifest.ts 同一编码。
func larkBindAddons() string {
	payload := map[string]any{
		"scopes": map[string]any{
			// 状态表情（收到消息点 OnIt、轮末换 DONE/ERROR）需要这个租户权限；
			// 智能体模板通常自带，但老应用/裁剪过的模板可能没有，这里显式申请。
			"tenant": []string{"im:message.reactions:write_only"},
			"user":   larkBindUserScopes,
		},
	}
	raw, _ := json.Marshal(payload)
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	_, _ = zw.Write(raw)
	_ = zw.Close()
	return base64.RawURLEncoding.EncodeToString(buf.Bytes())
}

// larkBindPageURL 在平台返回的创建页链接上补 name（机器人名称预填）与 addons（用户身份权限）。
// 用户仍可在飞书确认页上改应用名——名字最终是用户填的。
func larkBindPageURL(raw, name string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	q := u.Query()
	if n := strings.TrimSpace(name); n != "" {
		q.Set("name", n)
	}
	q.Set("addons", larkBindAddons())
	u.RawQuery = q.Encode()
	return u.String()
}

// LarkBindSession 是一次进行中的扫码创建。
type LarkBindSession struct {
	ID         string
	DeviceCode string
	QrcodeURL  string
	// Domain 是当前有效的账号域：feishu / lark（国际版轮询时可能切）。
	Domain string
	// Interval 是服务端建议的轮询间隔（秒）。
	Interval  int
	StartedAt time.Time
	ExpiresIn time.Duration
	// SlowDown 记录 slow_down 之后加长的间隔（秒）。
	SlowDown int
}

// larkBindSessions 是进行中的绑定会话表（进程内、有界、重启即失）。
var larkBindSessions = struct {
	sync.Mutex
	m     map[string]*LarkBindSession
	order []string
}{m: map[string]*LarkBindSession{}}

const larkBindSessionMax = 16

// LarkBindResult 是一次轮询的结果。
type LarkBindResult struct {
	// Status 是原始状态：authorization_pending / SUCCESS / FAIL / EXPIRED。
	Status string
	// Done 表示流程结束。
	Done bool
	// AppID / AppSecret 只在 SUCCESS 时有值。
	AppID     string
	AppSecret string
	// Domain 是拿到的应用属于哪个品牌（feishu / lark）——写回机器人时要跟着设。
	Domain  string
	Message string
}

// larkRegPost 向账号域发一个 form 编码的 POST。
//
// 返回的 HTTP 状态码不当作失败依据：飞书的「等待中」就是 HTTP 400 +
// `error:"authorization_pending"`（实测），要按 body 里的 error 判断。
func larkRegPost(ctx context.Context, base, action string, form url.Values, out any) (int, error) {
	raw := form.Encode()
	u := strings.TrimRight(base, "/") + larkRegPath
	resp, err := doRetry(ctx, larkRegHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, strings.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		return req, nil
	})
	if err != nil {
		return 0, fmt.Errorf("bot/lark: 扫码注册请求失败: %w", err)
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 == 2 {
		if out != nil {
			if err := json.Unmarshal(bodyBytes, out); err != nil {
				return resp.StatusCode, fmt.Errorf("bot/lark: 解析 %s 响应: %w", action, err)
			}
		}
		return resp.StatusCode, nil
	}
	// 非 2xx：仍按 JSON 解（错误响应里有 error / error_description）。
	if out != nil {
		_ = json.Unmarshal(bodyBytes, out)
	}
	return resp.StatusCode, nil
}

// larkRegEnvelope 是设备流的通用响应（成功与错误字段混在一起）。
type larkRegEnvelope struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
	// 成功字段
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
	UserInfo     *struct {
		OpenID      string `json:"open_id"`
		TenantBrand string `json:"tenant_brand"`
	} `json:"user_info"`
	// 错误字段（HTTP 400 时）
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
}

// StartLarkBind 发起一次扫码创建应用，返回会话 id 与二维码链接。
//
// domain 是机器人配置里的域名（feishu / lark）：决定用哪个账号域。
// name 是机器人名称（用户填的 Label）：作为应用名称预填到飞书创建页，用户可改。
func StartLarkBind(ctx context.Context, domain, name string) (sessionID, qrcodeURL string, err error) {
	base := larkRegAccountsBase
	if domain == LarkDomainLark {
		base = larkRegLarkAccountsBase
	}
	form := url.Values{}
	form.Set("action", "begin")
	form.Set("archetype", larkRegArchetype)
	form.Set("auth_method", "client_secret")
	form.Set("request_user_info", "open_id tenant_brand")
	form.Set("source", larkRegSource)

	var env larkRegEnvelope
	status, err := larkRegPost(ctx, base, "begin", form, &env)
	if err != nil {
		return "", "", err
	}
	if status/100 != 2 || env.Error != "" {
		msg := firstNonEmpty(env.ErrorDescription, env.Error, "平台返回错误")
		return "", "", fmt.Errorf("bot/lark: 发起扫码创建失败: %s", msg)
	}
	if env.DeviceCode == "" || env.VerificationURIComplete == "" {
		return "", "", errors.New("bot/lark: begin 没有返回 device_code 或授权链接")
	}
	expires := time.Duration(env.ExpiresIn) * time.Second
	if expires <= 0 {
		expires = time.Hour
	}
	interval := env.Interval
	if interval <= 0 {
		interval = 5
	}
	id := randomID()
	now := time.Now()
	dom := LarkDomainFeishu
	if domain == LarkDomainLark {
		dom = LarkDomainLark
	}
	pageURL := larkBindPageURL(env.VerificationURIComplete, name)
	larkBindSessions.Lock()
	for k, v := range larkBindSessions.m {
		if now.Sub(v.StartedAt) > v.ExpiresIn {
			delete(larkBindSessions.m, k)
		}
	}
	larkBindSessions.m[id] = &LarkBindSession{
		ID:         id,
		DeviceCode: env.DeviceCode,
		QrcodeURL:  pageURL,
		Domain:     dom,
		Interval:   interval,
		StartedAt:  now,
		ExpiresIn:  expires,
	}
	larkBindSessions.order = append(larkBindSessions.order, id)
	for len(larkBindSessions.order) > larkBindSessionMax {
		old := larkBindSessions.order[0]
		larkBindSessions.order = larkBindSessions.order[1:]
		delete(larkBindSessions.m, old)
	}
	larkBindSessions.Unlock()
	return id, pageURL, nil
}

// PollLarkBind 轮询一次扫码创建结果。
//
// 成功时返回 client_id + client_secret（AppID / AppSecret）与品牌域名。
// **国际版（tenant_brand=lark 且 secret 为空）**：用同一个 device_code 切到
// accounts.larksuite.com 再 poll 一次拿 secret（官方 SDK 的做法）。
func PollLarkBind(ctx context.Context, sessionID string) (LarkBindResult, error) {
	larkBindSessions.Lock()
	s := larkBindSessions.m[sessionID]
	larkBindSessions.Unlock()
	if s == nil {
		return LarkBindResult{}, errors.New("bot/lark: 绑定会话不存在或已过期，请重新发起")
	}
	if time.Since(s.StartedAt) > s.ExpiresIn {
		larkBindSessions.Lock()
		delete(larkBindSessions.m, sessionID)
		larkBindSessions.Unlock()
		return LarkBindResult{Status: "EXPIRED", Done: true, Message: "二维码已过期，请重新发起"}, nil
	}

	base := larkRegAccountsBase
	if s.Domain == LarkDomainLark {
		base = larkRegLarkAccountsBase
	}
	form := url.Values{}
	form.Set("action", "poll")
	form.Set("device_code", s.DeviceCode)
	var env larkRegEnvelope
	status, err := larkRegPost(ctx, base, "poll", form, &env)
	if err != nil {
		return LarkBindResult{}, err
	}

	// 成功：有 client_id 且没有 error。
	if env.Error == "" && env.ClientID != "" {
		res := LarkBindResult{
			Status:    "SUCCESS",
			Done:      true,
			AppID:     env.ClientID,
			AppSecret: env.ClientSecret,
			Domain:    LarkDomainFeishu,
			Message:   "创建成功",
		}
		if env.UserInfo != nil && env.UserInfo.TenantBrand == LarkDomainLark {
			res.Domain = LarkDomainLark
		}
		// 国际版但没给 secret：切到 larksuite 再 poll 一次（官方 SDK 的做法）。
		if res.AppSecret == "" && res.Domain == LarkDomainLark {
			form2 := url.Values{}
			form2.Set("action", "poll")
			form2.Set("device_code", s.DeviceCode)
			var env2 larkRegEnvelope
			if _, err := larkRegPost(ctx, larkRegLarkAccountsBase, "poll", form2, &env2); err == nil && env2.ClientSecret != "" {
				res.AppSecret = env2.ClientSecret
			}
		}
		if res.AppSecret == "" {
			return LarkBindResult{}, errors.New("bot/lark: 创建成功但平台没有返回 App Secret")
		}
		larkBindSessions.Lock()
		delete(larkBindSessions.m, sessionID)
		larkBindSessions.Unlock()
		return res, nil
	}

	switch env.Error {
	case "authorization_pending":
		return LarkBindResult{Status: "authorization_pending", Message: "等待扫码"}, nil
	case "slow_down":
		// 服务端要我们慢一点：把会话的间隔加长（官方建议 +5 秒）。
		larkBindSessions.Lock()
		s.SlowDown += 5
		larkBindSessions.Unlock()
		return LarkBindResult{Status: "authorization_pending", Message: "等待扫码"}, nil
	case "access_denied":
		larkBindSessions.Lock()
		delete(larkBindSessions.m, sessionID)
		larkBindSessions.Unlock()
		return LarkBindResult{Status: "FAIL", Done: true, Message: "你在手机上拒绝了授权"}, nil
	case "expired_token", "invalid_grant":
		larkBindSessions.Lock()
		delete(larkBindSessions.m, sessionID)
		larkBindSessions.Unlock()
		return LarkBindResult{Status: "EXPIRED", Done: true, Message: "注册码已过期，请重新发起"}, nil
	}
	msg := firstNonEmpty(env.ErrorDescription, env.Error, "平台返回错误")
	return LarkBindResult{}, fmt.Errorf("bot/lark: 扫码创建失败: %s（HTTP %d）", msg, status)
}

// LarkBindInterval 返回这个会话建议的轮询间隔（秒，含 slow_down 的加长）；
// 会话不在时返回 0。
func LarkBindInterval(sessionID string) int {
	larkBindSessions.Lock()
	defer larkBindSessions.Unlock()
	if s := larkBindSessions.m[sessionID]; s != nil {
		n := s.Interval + s.SlowDown
		if n > 60 {
			n = 60
		}
		return n
	}
	return 0
}
