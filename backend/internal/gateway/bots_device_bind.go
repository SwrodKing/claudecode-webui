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
	if botID != "" {
		if b, ok := s.d.Bots.Get(botID); ok && b.Platform == bot.PlatformLark {
			domain = b.Domain
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	id, qrURL, err := bot.StartLarkBind(ctx, domain)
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
