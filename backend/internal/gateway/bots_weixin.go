// 微信个人号（官方「微信 ClawBot」通道，iLink 协议）的扫码登录接口。
//
// 其它四个平台都是「用户去平台后台抄 AppID / 密钥填进来」；微信没有这一套——
// 它的凭据是**扫码换 bot_token**。所以这里单开一条登录流程：
//
//  1. POST /api/bots/weixin/login   → 拿 qrcode_img_content（前端渲染成二维码）
//  2. GET  /api/bots/weixin/login   → 轮询扫码状态（服务端 hold 35 秒）
//  3. confirmed 时把 bot_token 写回机器人（Store.SetWeixinCredentials）并重连
//
// **bot_token 绝不回给浏览器**：它写进 bots.json 的 secret 字段，与其它平台的密钥
// 同一条规矩（见 public.go）。轮询响应里只有状态与一句人话。
package gateway

import (
	"context"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/bot"
)

// handleWeixinLoginStart 发起一次扫码登录，返回登录会话 id 与二维码内容。
func (s *Server) handleWeixinLoginStart(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	id, qrcodeURL, err := bot.StartILinkLogin(ctx)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{
		"session_id": id,
		"qrcode_url": qrcodeURL,
	})
}

// handleWeixinLoginPoll 轮询一次扫码状态；confirmed 时把凭据写回机器人。
//
// bot_id 是**要绑定凭据的那条机器人**（用户先在 BOT 页建好一条微信机器人，
// 再点「扫码登录」）。凭据写回后立刻重连。
func (s *Server) handleWeixinLoginPoll(w http.ResponseWriter, r *http.Request) {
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
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	st, err := bot.PollILinkLogin(ctx, id)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	out := map[string]any{
		"status":  st.Status,
		"done":    st.Done,
		"message": st.Message,
	}
	if qr := bot.ILinkLoginQRCode(id); qr != "" && !st.Done {
		// expired 时服务端换了新二维码：前端据此重绘。
		out["qrcode_url"] = qr
	}
	if st.Status == "confirmed" && st.BotToken != "" && botID != "" {
		if _, err := s.d.Bots.SetWeixinCredentials(botID, st.BotID, st.BotToken); err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		if s.d.BotsSupervisor != nil {
			s.d.BotsSupervisor.Reload(botID)
		}
		out["bot_id"] = st.BotID
		out["connected"] = true
	}
	writeJSON(w, out)
}
