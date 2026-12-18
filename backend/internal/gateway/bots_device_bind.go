// 钉钉 / 飞书机器人的扫码授权接口（设备流）。
//
// 与微信（bots_weixin.go）、QQ（bots_qq_bind.go）同一种形状：start 拿二维码、
// poll 轮询；完成时把凭据写回机器人并重连。
//
// 两条设备流协议不同，但都只有 begin → poll 两步：
//   - 钉钉：oapi.dingtalk.com 的 /app/registration/{init,begin,poll}（见 dingtalk_bind.go）
//   - 飞书：accounts.feishu.cn 的 /oauth/v1/app/registration（RFC 8628，见 lark_bind.go）
//
// **手工填凭据那条路照旧可用**——扫码只是「不用去后台建应用、勾权限、抄凭据」的捷径。
// client_secret 绝不回传浏览器（与其它平台密钥同一条规矩）。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/bot"
)

// handleDingtalkBindStart 发起一次钉钉扫码授权，返回会话 id 与二维码链接。
func (s *Server) handleDingtalkBindStart(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	id, qrURL, err := bot.StartDingtalkBind(ctx)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{
		"session_id": id,
		"qrcode_url": qrURL,
		"interval":   bot.DingtalkBindInterval(id),
	})
}

// handleDingtalkBindPoll 轮询一次钉钉扫码授权；SUCCESS 时写回凭据并重连。
func (s *Server) handleDingtalkBindPoll(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("session_id"))
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if id == "" {
		writeErr(w, "缺少 session_id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := bot.PollDingtalkBind(ctx, id)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{
		"status":   res.Status,
		"done":     res.Done,
		"message":  res.Message,
		"interval": bot.DingtalkBindInterval(id),
	}
	if res.Status == "SUCCESS" && res.AppID != "" && res.AppSecret != "" && botID != "" {
		if _, err := s.d.Bots.SetDingtalkCredentials(botID, res.AppID, res.AppSecret); err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		if s.d.BotsSupervisor != nil {
			s.d.BotsSupervisor.Reload(botID)
		}
		out["app_id"] = res.AppID
		out["connected"] = true
	}
	writeJSON(w, out)
}

// handleLarkBindStart 发起一次飞书 / Lark 扫码创建应用，返回会话 id 与二维码链接。
//
// domain 取自要绑定的那条机器人（feishu / lark）：决定用哪个账号域。
func (s *Server) handleLarkBindStart(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	domain := bot.LarkDomainFeishu
	name := ""
	if botID != "" {
		if b, ok := s.d.Bots.Get(botID); ok && b.Platform == bot.PlatformLark {
			domain = b.Domain
			// 把机器人名称作为飞书应用名预填到创建页（与 DSH 的 registerApp 同一做法）。
			// 名字最终由用户在飞书确认页确认 / 修改，不写死。
			name = b.Label
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	id, qrURL, err := bot.StartLarkBind(ctx, domain, name)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{
		"session_id": id,
		"qrcode_url": qrURL,
		"interval":   bot.LarkBindInterval(id),
	})
}

// handleLarkBindPoll 轮询一次飞书扫码创建；SUCCESS 时写回凭据（含品牌域名）并重连。
func (s *Server) handleLarkBindPoll(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("session_id"))
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if id == "" {
		writeErr(w, "缺少 session_id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := bot.PollLarkBind(ctx, id)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{
		"status":   res.Status,
		"done":     res.Done,
		"message":  res.Message,
		"interval": bot.LarkBindInterval(id),
	}
	if res.Status == "SUCCESS" && res.AppID != "" && res.AppSecret != "" && botID != "" {
		if _, err := s.d.Bots.SetLarkCredentials(botID, res.AppID, res.AppSecret, res.Domain); err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		if s.d.BotsSupervisor != nil {
			s.d.BotsSupervisor.Reload(botID)
		}
		out["app_id"] = res.AppID
		out["connected"] = true
	}
	writeJSON(w, out)
}

// handleLarkUserAuthStart 发起一次飞书用户身份授权（设备流），返回二维码链接。
//
// 用途：让机器人的回答用授权用户的 user_access_token 发送，飞书据此显示
// 「智能体代发」标识（应用头像与名称）。需要机器人已有 AppID / App Secret，
// 且应用在开放平台开通用户身份权限（im:message、im:message.send_as_user、
// im:resource、offline_access）。
func (s *Server) handleLarkUserAuthStart(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if botID == "" {
		writeErr(w, "缺少 bot_id", http.StatusBadRequest)
		return
	}
	b, ok := s.d.Bots.Get(botID)
	if !ok {
		writeErr(w, "机器人不存在", http.StatusNotFound)
		return
	}
	if b.Platform != bot.PlatformLark {
		writeErr(w, "只有飞书机器人支持用户身份授权", http.StatusBadRequest)
		return
	}
	if b.AppID == "" || b.Secret == "" {
		writeErr(w, "请先完成扫码绑定或填写 App ID / App Secret", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	id, qrURL, userCode, interval, err := bot.StartLarkUserAuth(ctx, b)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{
		"session_id": id,
		"qrcode_url": qrURL,
		"user_code":  userCode,
		"interval":   interval,
	})
}

// handleLarkUserAuthPoll 轮询一次飞书用户身份授权；成功时把 token 写回机器人。
//
// **token 只在服务端落盘，响应里只有用户名与状态**。
func (s *Server) handleLarkUserAuthPoll(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("session_id"))
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if id == "" || botID == "" {
		writeErr(w, "缺少 session_id 或 bot_id", http.StatusBadRequest)
		return
	}
	b, ok := s.d.Bots.Get(botID)
	if !ok {
		writeErr(w, "机器人不存在", http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := bot.PollLarkUserAuth(ctx, b, id)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{
		"status":   res.Status,
		"done":     res.Done,
		"message":  res.Message,
		"interval": bot.LarkUserAuthInterval(id),
	}
	if res.Status == "SUCCESS" && res.Auth != nil {
		updated, err := s.d.Bots.SetLarkUserAuth(botID, *res.Auth)
		if err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		out["authorized"] = true
		out["enabled"] = true
		out["user_name"] = updated.LarkUser.Name
	}
	writeJSON(w, out)
}

// handleLarkUserAuthToggle 开关「回答用授权用户身份发送（智能体代发）」。
func (s *Server) handleLarkUserAuthToggle(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if botID == "" {
		writeErr(w, "缺少 bot_id", http.StatusBadRequest)
		return
	}
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	updated, err := s.d.Bots.SetLarkUserSendEnabled(botID, req.Enabled)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, updated.Public())
}

// handleLarkUserAuthClear 取消飞书用户身份授权（清掉 token、停用代发）。
func (s *Server) handleLarkUserAuthClear(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	if botID == "" {
		writeErr(w, "缺少 bot_id", http.StatusBadRequest)
		return
	}
	updated, err := s.d.Bots.ClearLarkUserAuth(botID)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, updated.Public())
}
