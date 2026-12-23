package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/translate"
)

type thinkingTranslationReq struct {
	SessionID string `json:"session_id"`
	Text      string `json:"text"`
}

// handleThinkingTranslation 翻译一个思考片段。
//
// 翻译服务/模型由 Host 按设置决定，客户端只提供对话 id 与原文：
// 不信任客户端指定的服务或模型，也没有任人调用的开放代理面。缓存按对话落盘，
// 命中直接返回；失败信息不带原文和上游响应体。
func (s *Server) handleThinkingTranslation(w http.ResponseWriter, r *http.Request) {
	if s.d.Settings == nil || s.translation == nil {
		writeErr(w, "翻译服务未启用", http.StatusServiceUnavailable)
		return
	}
	var req thinkingTranslationReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	sessionID := strings.TrimSpace(req.SessionID)
	if sessionID == "" {
		writeErr(w, "缺少对话 id", http.StatusBadRequest)
		return
	}
	st := s.d.Settings.Get()
	tt := st.ThinkingTranslationValue()
	if tt.Mode == settings.ThinkingTranslationModeOff {
		writeErr(w, "思考翻译未开启", http.StatusBadRequest)
		return
	}
	if translate.UTF16Length(req.Text) > translate.MaxTextChars {
		writeErr(w, fmt.Sprintf("翻译片段不能超过 %d 个字符", translate.MaxTextChars), http.StatusBadRequest)
		return
	}
	if req.Text == "" {
		writeJSON(w, map[string]any{"text": ""})
		return
	}

	target := translate.TargetLanguage(st.Locale, tt.Mode)
	ctx := r.Context()
	var (
		translated string
		err        error
		failMsg    = "翻译失败"
	)
	switch tt.Mode {
	case settings.ThinkingTranslationModeBing, settings.ThinkingTranslationModeGoogle:
		translated, err = s.translation.TranslateAnonymous(ctx, sessionID, tt.Mode, req.Text, target)
	case settings.ThinkingTranslationModeFollow:
		providerID, model := s.conversationTranslationModel(sessionID)
		if providerID == "" || model == "" {
			// 老对话记录里没写模型时，按会话恢复/新建同一条规则退回全局当前模型。
			if active, activeModel, ok := st.Active(); ok {
				providerID, model = active.ID, activeModel
			}
		}
		if providerID == "" || model == "" {
			writeErr(w, "无法确定当前对话的模型", http.StatusBadRequest)
			return
		}
		prov, ok := st.Provider(providerID)
		if !ok {
			writeErr(w, "当前对话的模型提供商不存在", http.StatusBadRequest)
			return
		}
		failMsg = "模型翻译失败"
		translated, err = s.translation.TranslateModel(ctx, sessionID, prov, model, req.Text, target)
	case settings.ThinkingTranslationModeCustom:
		if tt.Provider == "" || tt.Model == "" {
			writeErr(w, "未选择翻译模型", http.StatusBadRequest)
			return
		}
		prov, ok := st.Provider(tt.Provider)
		if !ok || !hasModel(prov.Models, tt.Model) {
			writeErr(w, "所选翻译模型不可用", http.StatusBadRequest)
			return
		}
		failMsg = "模型翻译失败"
		translated, err = s.translation.TranslateModel(ctx, sessionID, prov, tt.Model, req.Text, target)
	default:
		writeErr(w, "思考翻译未开启", http.StatusBadRequest)
		return
	}
	if err != nil {
		if ctx.Err() != nil {
			// 浏览器折叠/卸载主动取消：连接已断，不用再写响应。
			return
		}
		s.log.Printf("思考翻译失败（mode=%s）: %v", tt.Mode, err)
		writeErr(w, failMsg, http.StatusBadGateway)
		return
	}
	writeJSON(w, map[string]any{"text": translated})
}

// conversationTranslationModel 解析一条对话正在用的 provider + model。
// 优先 conversations.json 里的记录（与会话恢复同一份事实源），再看运行中进程。
func (s *Server) conversationTranslationModel(id string) (string, string) {
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(id); ok && rec.Provider != "" && rec.Model != "" {
			return rec.Provider, rec.Model
		}
	}
	if s.d.Manager != nil {
		for _, info := range s.d.Manager.List() {
			if info.ID == id && info.Provider != "" && info.Model != "" {
				return info.Provider, info.Model
			}
		}
	}
	return "", ""
}

func hasModel(models []string, model string) bool {
	for _, item := range models {
		if item == model {
			return true
		}
	}
	return false
}
