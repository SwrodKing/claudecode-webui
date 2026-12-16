// QQ 机器人的扫码绑定接口（q.qq.com 官方 bind-task 协议）。
//
// 与微信那条（bots_weixin.go）形状几乎一样：start 拿二维码、poll 轮询；
// 区别在协议与凭据：QQ 扫完拿到的是 **AppID + client_secret**（服务端用我们
// 本地生成的 AES-256 key 加密后回传），写回机器人的方式与手工填的完全等价。
//
// **手工填 AppID / AppSecret 那条路照旧可用**——扫码只是免去抄凭据的捷径，
// 不是替代品。所以机器人可以先有凭据再扫码，也可以先建好再扫。
//
// 两条规矩与其它平台的密钥一致：
//   - `client_secret` 绝不回给浏览器（只写进 bots.json 的 secret 字段）；
//   - 绑定会话只在进程内（重启即失），扫码本来就该是一次性的。
package gateway

import (
	"context"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/bot"
)

// handleQQBindStart 发起一次 QQ 机器人扫码绑定，返回会话 id 与二维码链接。
func (s *Server) handleQQBindStart(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	id, qrURL, err := bot.StartQQBind(ctx)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{
		"session_id": id,
		"qrcode_url": qrURL,
	})
}

// handleQQBindPoll 轮询一次扫码结果；completed 时把凭据写回机器人并重连。
func (s *Server) handleQQBindPoll(w http.ResponseWriter, r *http.Request) {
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
	res, err := bot.PollQQBind(ctx, id)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{
		"status":  res.Status,
		"done":    res.Done,
		"message": res.Message,
	}
	if res.QrcodeURL != "" && !res.Done {
		out["qrcode_url"] = res.QrcodeURL
	}
	if res.Status == "completed" && res.AppID != "" && res.AppSecret != "" && botID != "" {
		if _, err := s.d.Bots.SetQQCredentials(botID, res.AppID, res.AppSecret); err != nil {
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
