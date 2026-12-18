// 飞书用户身份授权（OAuth 2.0 Device Authorization Grant，RFC 8628）与令牌刷新。
//
// 用途：让机器人的回答改用**授权用户**的 user_access_token 发送。飞书客户端会给
// 「应用以用户身份代发」的消息打上「智能体代发」标识——消息下方显示应用头像与
// 应用名称的胶囊（租户管理员在管理后台把「应用代发消息」设成「随消息展示」时
// 直接可见，默认只在消息详情里）。用 tenant_access_token 发的机器人消息永远没有
// 这个标识，所以这是唯一能对齐 DSH 截图效果的路。
//
// 协议对照 lark-cli（internal/auth/device_flow.go、uat_client.go）：
//   - 设备授权：POST {accounts}/oauth/v1/device_authorization
//     form: client_id、scope；Authorization: Basic base64(appId:appSecret)
//   - 轮询换 token：POST {accounts}/oauth/v3/token
//     form: grant_type=urn:ietf:params:oauth:grant-type:device_code、device_code、
//     client_id、client_secret；等待中是 HTTP 400 + error=authorization_pending，
//     slow_down 把轮询间隔加 5 秒
//   - 刷新：POST {accounts}/oauth/v3/token
//     JSON: grant_type=refresh_token、refresh_token、client_id、client_secret；
//     **refresh_token 一次性**，刷新后必须写回 store
//   - 用户信息：GET {open}/open-apis/authen/v1/user_info（Bearer user_access_token）
//
// 需要的用户身份权限：im:message、im:message.send_as_user（发消息）、im:resource
// （发图片）、offline_access（拿 refresh_token）。应用没开通这些权限时飞书授权页
// 会报 20027——那不是我们的 bug，界面会把这句提示原样带出来。
package bot

import (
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

// 飞书账号域与 OAuth 端点（测试会替换 base 变量）。
var (
	larkUserAccountsBase     = "https://accounts.feishu.cn"
	larkUserLarkAccountsBase = "https://accounts.larksuite.com"
)

const (
	larkUserDeviceAuthPath = "/oauth/v1/device_authorization"
	larkUserTokenPath      = "/oauth/v3/token"
	larkUserInfoPath       = "/open-apis/authen/v1/user_info"
	// larkUserAuthScope 是设备流一次申请的权限。只放发回答必须的：发消息（含卡片）、
	// 以用户身份发消息、上传图片资源、以及拿 refresh_token 的 offline_access。
	larkUserAuthScope = "im:message im:message.send_as_user im:resource offline_access"
	// larkUserRefreshAhead 是提前刷新窗口：发送途中过期会让用户看到一次发不出去。
	larkUserRefreshAhead   = 5 * time.Minute
	larkUserAuthSessionMax = 16
)

// errLarkUserAuthExpired 表示 refresh_token 已失效/被撤销，必须重新授权。
// 与网络抖动等临时错误分开：前者要把授权标记成「需要重新授权」，后者下次再试。
var errLarkUserAuthExpired = errors.New("bot/lark: 用户身份授权已过期，请重新授权")

// larkUserAuthUsable 报告这份授权现在还能不能用来发消息（access 未过期，或 refresh 还有效）。
func larkUserAuthUsable(a LarkUserAuth, now time.Time) bool {
	if a.NeedsReauth {
		return false
	}
	if a.AccessToken != "" && !a.ExpiresAt.IsZero() && now.Before(a.ExpiresAt) {
		return true
	}
	if a.RefreshToken != "" && (a.RefreshExpiresAt.IsZero() || now.Before(a.RefreshExpiresAt)) {
		return true
	}
	return false
}

// larkUserSendUsable 报告这条机器人现在是否应该用用户身份发送（已开启 + 授权可用）。
func larkUserSendUsable(b Bot) bool {
	return b.LarkUser.Enabled && larkUserAuthUsable(b.LarkUser, time.Now())
}

func larkUserAccountsBaseFor(domain string) string {
	if domain == LarkDomainLark {
		return larkUserLarkAccountsBase
	}
	return larkUserAccountsBase
}

func larkUserOpenBaseFor(domain string) string {
	return larkBase(domain)
}

// LarkUserAuthSession 是一次进行中的用户身份授权（设备流）。
type LarkUserAuthSession struct {
	ID         string
	BotID      string
	DeviceCode string
	QrcodeURL  string
	UserCode   string
	Domain     string
	Interval   int
	SlowDown   int
	StartedAt  time.Time
	ExpiresIn  time.Duration
}

// larkUserAuthSessions 是进行中的授权会话表（进程内、有界、重启即失）。
var larkUserAuthSessions = struct {
	sync.Mutex
	m     map[string]*LarkUserAuthSession
	order []string
}{m: map[string]*LarkUserAuthSession{}}

// LarkUserAuthResult 是一次轮询的结果。
type LarkUserAuthResult struct {
	// Status 是原始状态：authorization_pending / SUCCESS / FAIL / EXPIRED。
	Status string
	Done   bool
	// Auth 只在 SUCCESS 时有值；调用方负责写回 Store（token 不经过 HTTP 响应）。
	Auth    *LarkUserAuth
	Message string
}

type larkDeviceAuthResp struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
	Code                    int    `json:"code"`
	Msg                     string `json:"msg"`
	Error                   string `json:"error"`
	ErrorDescription        string `json:"error_description"`
}

type larkTokenResp struct {
	Code                  int    `json:"code"`
	Msg                   string `json:"msg"`
	AccessToken           string `json:"access_token"`
	ExpiresIn             int    `json:"expires_in"`
	RefreshToken          string `json:"refresh_token"`
	RefreshTokenExpiresIn int    `json:"refresh_token_expires_in"`
	TokenType             string `json:"token_type"`
	Scope                 string `json:"scope"`
	StatusMessage         string `json:"status_message"`
	Error                 string `json:"error"`
	ErrorDescription      string `json:"error_description"`
}

// larkUserPost 发一个账号域的 POST（设备授权 / 换 token / 刷新）。
//
// 与 larkCall 不同：OAuth 端点把错误放在 JSON 的 error/error_description 里，
// 而且 HTTP 400 也带有效信息，所以这里把状态码与 body 都交回调用方自己判定。
func larkUserPost(ctx context.Context, endpoint, contentType string, payload []byte, headers map[string]string) (int, []byte, error) {
	resp, err := doRetry(ctx, larkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(payload)))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		return req, nil
	})
	if err != nil {
		return 0, nil, fmt.Errorf("bot/lark: 用户授权请求失败: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, body, nil
}

// StartLarkUserAuth 发起一次飞书用户身份授权，返回会话 id、二维码链接与轮询间隔。
//
// b 必须已经填好 AppID / Secret（扫码绑定或手工填），否则设备流无法以应用身份
// 发起授权。
func StartLarkUserAuth(ctx context.Context, b Bot) (sessionID, qrURL, userCode string, interval int, err error) {
	if b.Platform != PlatformLark {
		return "", "", "", 0, errors.New("bot/lark: 只有飞书机器人支持用户身份授权")
	}
	if b.AppID == "" || b.Secret == "" {
		return "", "", "", 0, errors.New("bot/lark: 请先完成扫码绑定或填写 App ID / App Secret")
	}
	base := larkUserAccountsBaseFor(larkDomain(b))
	form := url.Values{}
	form.Set("client_id", b.AppID)
	form.Set("scope", larkUserAuthScope)
	basic := base64.StdEncoding.EncodeToString([]byte(b.AppID + ":" + b.Secret))
	status, body, err := larkUserPost(ctx, base+larkUserDeviceAuthPath, "application/x-www-form-urlencoded", []byte(form.Encode()), map[string]string{
		"Authorization": "Basic " + basic,
	})
	if err != nil {
		return "", "", "", 0, err
	}
	var env larkDeviceAuthResp
	if err := json.Unmarshal(body, &env); err != nil {
		return "", "", "", 0, fmt.Errorf("bot/lark: 解析用户授权响应失败（HTTP %d）: %w", status, err)
	}
	if status/100 != 2 || env.Error != "" || env.Code != 0 || env.DeviceCode == "" {
		msg := firstNonEmpty(env.ErrorDescription, env.Error, env.Msg, fmt.Sprintf("平台返回错误（HTTP %d）", status))
		return "", "", "", 0, fmt.Errorf("bot/lark: 发起用户授权失败: %s", msg)
	}
	qr := firstNonEmpty(env.VerificationURIComplete, env.VerificationURI)
	if qr == "" {
		return "", "", "", 0, errors.New("bot/lark: 用户授权响应没有验证链接")
	}
	expires := time.Duration(env.ExpiresIn) * time.Second
	if expires <= 0 {
		expires = 240 * time.Second
	}
	if env.Interval <= 0 {
		env.Interval = 5
	}
	id := randomID()
	now := time.Now()
	larkUserAuthSessions.Lock()
	for k, v := range larkUserAuthSessions.m {
		if now.Sub(v.StartedAt) > v.ExpiresIn {
			delete(larkUserAuthSessions.m, k)
		}
	}
	larkUserAuthSessions.m[id] = &LarkUserAuthSession{
		ID:         id,
		BotID:      b.ID,
		DeviceCode: env.DeviceCode,
		QrcodeURL:  qr,
		UserCode:   env.UserCode,
		Domain:     larkDomain(b),
		Interval:   env.Interval,
		StartedAt:  now,
		ExpiresIn:  expires,
	}
	larkUserAuthSessions.order = append(larkUserAuthSessions.order, id)
	for len(larkUserAuthSessions.order) > larkUserAuthSessionMax {
		old := larkUserAuthSessions.order[0]
		larkUserAuthSessions.order = larkUserAuthSessions.order[1:]
		delete(larkUserAuthSessions.m, old)
	}
	larkUserAuthSessions.Unlock()
	return id, qr, env.UserCode, env.Interval, nil
}

// LarkUserAuthInterval 返回这个会话建议的轮询间隔（秒，含 slow_down 的加长）。
func LarkUserAuthInterval(sessionID string) int {
	larkUserAuthSessions.Lock()
	defer larkUserAuthSessions.Unlock()
	if s := larkUserAuthSessions.m[sessionID]; s != nil {
		n := s.Interval + s.SlowDown
		if n > 60 {
			n = 60
		}
		return n
	}
	return 0
}

// PollLarkUserAuth 轮询一次用户授权状态。成功时返回 Auth（由网关写回 Store）。
func PollLarkUserAuth(ctx context.Context, b Bot, sessionID string) (LarkUserAuthResult, error) {
	larkUserAuthSessions.Lock()
	s := larkUserAuthSessions.m[sessionID]
	larkUserAuthSessions.Unlock()
	if s == nil {
		return LarkUserAuthResult{}, errors.New("bot/lark: 授权会话不存在或已过期，请重新发起")
	}
	if s.BotID != "" && s.BotID != b.ID {
		return LarkUserAuthResult{}, errors.New("bot/lark: 授权会话不属于这条机器人")
	}
	if time.Since(s.StartedAt) > s.ExpiresIn {
		larkUserAuthSessions.Lock()
		delete(larkUserAuthSessions.m, sessionID)
		larkUserAuthSessions.Unlock()
		return LarkUserAuthResult{Status: "EXPIRED", Done: true, Message: "授权链接已过期，请重新发起"}, nil
	}
	base := larkUserAccountsBaseFor(larkDomain(b))
	form := url.Values{}
	form.Set("grant_type", "urn:ietf:params:oauth:grant-type:device_code")
	form.Set("device_code", s.DeviceCode)
	form.Set("client_id", b.AppID)
	form.Set("client_secret", b.Secret)
	status, body, err := larkUserPost(ctx, base+larkUserTokenPath, "application/x-www-form-urlencoded", []byte(form.Encode()), nil)
	if err != nil {
		return LarkUserAuthResult{}, err
	}
	var tok larkTokenResp
	_ = json.Unmarshal(body, &tok)
	if tok.Error == "" && tok.AccessToken != "" {
		openID, name := larkUserInfoOf(ctx, b, tok.AccessToken)
		now := time.Now()
		auth := LarkUserAuth{
			Enabled:      true,
			OpenID:       openID,
			Name:         name,
			AccessToken:  tok.AccessToken,
			RefreshToken: tok.RefreshToken,
			ExpiresAt:    now.Add(larkTokenDuration(tok.ExpiresIn, 7200)),
			Scope:        tok.Scope,
		}
		if tok.RefreshToken != "" {
			auth.RefreshExpiresAt = now.Add(larkTokenDuration(tok.RefreshTokenExpiresIn, 604800))
		}
		larkUserAuthSessions.Lock()
		delete(larkUserAuthSessions.m, sessionID)
		larkUserAuthSessions.Unlock()
		return LarkUserAuthResult{Status: "SUCCESS", Done: true, Message: "授权成功", Auth: &auth}, nil
	}
	switch tok.Error {
	case "authorization_pending":
		return LarkUserAuthResult{Status: "authorization_pending", Message: "等待在飞书中确认授权"}, nil
	case "slow_down":
		larkUserAuthSessions.Lock()
		s.SlowDown += 5
		larkUserAuthSessions.Unlock()
		return LarkUserAuthResult{Status: "authorization_pending", Message: "等待在飞书中确认授权"}, nil
	case "access_denied":
		larkUserAuthSessions.Lock()
		delete(larkUserAuthSessions.m, sessionID)
		larkUserAuthSessions.Unlock()
		return LarkUserAuthResult{Status: "FAIL", Done: true, Message: "你在飞书中拒绝了授权"}, nil
	case "expired_token", "invalid_grant":
		larkUserAuthSessions.Lock()
		delete(larkUserAuthSessions.m, sessionID)
		larkUserAuthSessions.Unlock()
		return LarkUserAuthResult{Status: "EXPIRED", Done: true, Message: "授权链接已过期，请重新发起"}, nil
	}
	msg := firstNonEmpty(tok.ErrorDescription, tok.Msg, tok.Error, fmt.Sprintf("平台返回错误（HTTP %d）", status))
	return LarkUserAuthResult{}, fmt.Errorf("bot/lark: 用户授权失败: %s", msg)
}

func larkTokenDuration(seconds, fallback int) time.Duration {
	if seconds <= 0 {
		seconds = fallback
	}
	return time.Duration(seconds) * time.Second
}

// larkUserInfoOf 用 user_access_token 读用户 open_id 与名字（仅用于界面显示）。
// 读不到不致命：token 本身已经拿到了，只是界面上少一个名字。
func larkUserInfoOf(ctx context.Context, b Bot, accessToken string) (openID, name string) {
	endpoint := larkUserOpenBaseFor(larkDomain(b)) + larkUserInfoPath
	resp, err := doRetry(ctx, larkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+accessToken)
		return req, nil
	})
	if err != nil {
		return "", ""
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return "", ""
	}
	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			OpenID string `json:"open_id"`
			Name   string `json:"name"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &out) != nil || out.Code != 0 {
		return "", ""
	}
	return out.Data.OpenID, out.Data.Name
}

// larkUserRefreshAuth 用 refresh_token 换新的 access_token（同时拿到新的 refresh_token）。
//
// 失败时：能确定 refresh_token 已死的（过期 / 撤销 / 用户无权限）返回
// errLarkUserAuthExpired；网络或平台临时错误返回普通 error，让调用方下次再试。
func larkUserRefreshAuth(ctx context.Context, b Bot) (LarkUserAuth, error) {
	if b.LarkUser.RefreshToken == "" {
		return LarkUserAuth{}, fmt.Errorf("%w: 没有 refresh_token", errLarkUserAuthExpired)
	}
	payload, _ := json.Marshal(map[string]string{
		"grant_type":    "refresh_token",
		"refresh_token": b.LarkUser.RefreshToken,
		"client_id":     b.AppID,
		"client_secret": b.Secret,
	})
	base := larkUserAccountsBaseFor(larkDomain(b))
	status, body, err := larkUserPost(ctx, base+larkUserTokenPath, "application/json", payload, nil)
	if err != nil {
		return LarkUserAuth{}, err
	}
	var tok larkTokenResp
	if err := json.Unmarshal(body, &tok); err != nil {
		return LarkUserAuth{}, fmt.Errorf("bot/lark: 解析刷新响应失败（HTTP %d）: %w", status, err)
	}
	if tok.Error == "" && tok.Code == 0 && tok.AccessToken != "" {
		now := time.Now()
		next := b.LarkUser
		next.AccessToken = tok.AccessToken
		if tok.RefreshToken != "" {
			next.RefreshToken = tok.RefreshToken
		}
		next.ExpiresAt = now.Add(larkTokenDuration(tok.ExpiresIn, 7200))
		if tok.RefreshTokenExpiresIn > 0 {
			next.RefreshExpiresAt = now.Add(time.Duration(tok.RefreshTokenExpiresIn) * time.Second)
		}
		if tok.Scope != "" {
			next.Scope = tok.Scope
		}
		next.NeedsReauth = false
		return next, nil
	}
	msg := firstNonEmpty(tok.ErrorDescription, tok.Msg, tok.Error, fmt.Sprintf("平台返回错误（HTTP %d）", status))
	if larkUserRefreshPermanent(tok.Code, tok.Error) {
		return LarkUserAuth{}, fmt.Errorf("%w: %s", errLarkUserAuthExpired, msg)
	}
	return LarkUserAuth{}, fmt.Errorf("bot/lark: 刷新用户令牌失败: %s", msg)
}

func larkUserRefreshPermanent(code int, errStr string) bool {
	switch code {
	case 20010, 20024, 20026, 20037, 20064, 20073, 20074:
		return true
	}
	switch errStr {
	case "invalid_grant", "expired_token", "access_denied", "invalid_client":
		return true
	}
	return false
}

// refreshLarkUser 在发送前确保飞书用户身份令牌可用，并在需要时写回 store。
//
// 只在开启代发且令牌临近过期（5 分钟内）时发网络请求；刷新失败会退回机器人身份
// 发送（本次没有代发标识，但答案不丢）。refresh_token 永久失效时写回 store 标记
// 「需要重新授权」并停用代发，界面能看到状态。
func (s *Supervisor) refreshLarkUser(ctx context.Context, b Bot) Bot {
	if b.Platform != PlatformLark || !b.LarkUser.Enabled || b.LarkUser.NeedsReauth {
		return b
	}
	if b.LarkUser.AccessToken != "" && time.Now().Add(larkUserRefreshAhead).Before(b.LarkUser.ExpiresAt) {
		return b
	}
	if s.store == nil {
		return b
	}
	s.larkAuthMu.Lock()
	defer s.larkAuthMu.Unlock()
	cur := b
	if latest, ok := s.store.Get(b.ID); ok {
		cur = latest
	}
	if !cur.LarkUser.Enabled || cur.LarkUser.NeedsReauth {
		return cur
	}
	if cur.LarkUser.AccessToken != "" && time.Now().Add(larkUserRefreshAhead).Before(cur.LarkUser.ExpiresAt) {
		return cur
	}
	if cur.LarkUser.RefreshToken == "" || (!cur.LarkUser.RefreshExpiresAt.IsZero() && time.Now().After(cur.LarkUser.RefreshExpiresAt)) {
		s.log.Printf("飞书用户身份授权已过期（%s），本次改用机器人身份发送", cur.Label)
		if latest, err := s.store.MarkLarkUserNeedsReauth(cur.ID, cur.LarkUser.RefreshToken); err == nil {
			return latest
		}
		cur.LarkUser.Enabled = false
		cur.LarkUser.AccessToken = ""
		return cur
	}
	next, err := larkUserRefreshAuth(ctx, cur)
	if err != nil {
		s.log.Printf("飞书用户身份令牌刷新失败（%s），本次改用机器人身份发送: %v", cur.Label, err)
		if errors.Is(err, errLarkUserAuthExpired) {
			if latest, merr := s.store.MarkLarkUserNeedsReauth(cur.ID, cur.LarkUser.RefreshToken); merr == nil {
				return latest
			}
			cur.LarkUser.Enabled = false
			cur.LarkUser.AccessToken = ""
		}
		return cur
	}
	saved, err := s.store.UpdateLarkUserTokens(cur.ID, cur.LarkUser.RefreshToken, next)
	if err != nil {
		s.log.Printf("保存刷新后的飞书用户令牌失败（%s）: %v", cur.Label, err)
		cur.LarkUser = next
		return cur
	}
	return saved
}
