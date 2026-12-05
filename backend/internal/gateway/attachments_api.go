package gateway

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"ccweb/backend/internal/attachstore"
)

// 草稿附件的上限。
//
// 与前端 `lib/attachments.ts` 的 `attachmentLimit` 同一组数字：图片 5MB / PDF 8MB /
// 文本 1MB。这里再挡一次不是因为不信任前端，而是这条路由是**任何人拿着 token 都能
// 直接调的**——前端的校验拦不住 curl。
const (
	maxDraftImageBytes = 5 << 20
	maxDraftPDFBytes   = 8 << 20
	maxDraftTextBytes  = 1 << 20
	// 一条草稿的附件总字节：与发送时 `decodeAttachments` 的 10MB 对齐。
	maxDraftTotalBytes = 10 << 20
)

// draftAttachmentLimit 返回某类附件的单份上限；不认识的类型返回 0。
func draftAttachmentLimit(mediaType string) int {
	switch {
	case strings.HasPrefix(mediaType, "image/"):
		return maxDraftImageBytes
	case mediaType == "application/pdf":
		return maxDraftPDFBytes
	case strings.HasPrefix(mediaType, "text/"):
		return maxDraftTextBytes
	}
	return 0
}

// putDraftAttachmentReq 是保存一份草稿附件的请求。
type putDraftAttachmentReq struct {
	// Key 是草稿键（`draftKeyFor` 的值：会话 id 或 `ws:<目录>`）。
	//
	// **不是文件系统路径**：它只是一个不透明字符串，用来记「这份字节被哪条草稿引着」。
	// 前端按它分组，删对话时按它清引用。
	Key  string `json:"key"`
	Name string `json:"name"`
	// MediaType 必填且必须在白名单里：字节的用途决定了上限，也决定它能不能进消息。
	MediaType string `json:"media_type"`
	// Data 是纯 base64（不含 data URL 前缀），与 WS 上的 wireAttachment 一致。
	Data string `json:"data"`
}

// handlePutDraftAttachment 保存一份草稿附件字节，返回内容地址。
//
// 为什么需要这条路由：草稿正文一直存在浏览器 localStorage 里，附件却只在 React
// state 里，刷新就丢。附件是 File/base64，塞 localStorage 会顶满配额，所以字节必须
// 落到服务端（见 attachstore 的包注释）。**发送时仍然内联走 WS**——协议没变，
// 这条路由只服务「刷新之后把附件画回输入框」。
func (s *Server) handlePutDraftAttachment(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	var req putDraftAttachmentReq
	// 上限按 base64 膨胀后的长度给（4/3），再多留一点给 JSON 外壳。
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxDraftTotalBytes*4/3+64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	key := strings.TrimSpace(req.Key)
	if key == "" {
		writeErr(w, "缺少草稿键", http.StatusBadRequest)
		return
	}
	mediaType := strings.ToLower(strings.TrimSpace(req.MediaType))
	limit := draftAttachmentLimit(mediaType)
	if limit == 0 {
		writeErr(w, "不支持的附件类型: "+mediaType, http.StatusUnsupportedMediaType)
		return
	}
	data, err := base64.StdEncoding.DecodeString(req.Data)
	if err != nil {
		writeErr(w, "附件解码失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if len(data) == 0 {
		writeErr(w, "附件为空", http.StatusBadRequest)
		return
	}
	if len(data) > limit {
		writeErr(w, "附件超过该类型上限", http.StatusRequestEntityTooLarge)
		return
	}
	// 文本必须能按 UTF-8 解码：发送时 decodeAttachments 会拒掉非 UTF-8 的文本，
	// 这里先挡一道，别让一份注定发不出去的字节占着磁盘。
	if strings.HasPrefix(mediaType, "text/") && !utf8.Valid(data) {
		writeErr(w, "文本附件不是 UTF-8", http.StatusBadRequest)
		return
	}
	id, err := s.d.Attachments.Put(key, strings.TrimSpace(req.Name), mediaType, data)
	if err != nil {
		if errors.Is(err, attachstore.ErrTooLarge) {
			writeErr(w, err.Error(), http.StatusRequestEntityTooLarge)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"id": id, "size": len(data)})
}

// handleGetDraftAttachment 取回一份草稿附件字节。
//
// 回 JSON（base64）而不是原始字节：前端拿到之后要直接塞回 `PendingAttachment`
// 的 `data` 字段，而那个字段本来就是 base64（`toWireAttachment` 直接把它发给后端）。
// 走原始字节反而要在前端再做一次 FileReader 转换。
func (s *Server) handleGetDraftAttachment(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "缺少附件 id", http.StatusBadRequest)
		return
	}
	data, err := s.d.Attachments.Get(id)
	if err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, attachstore.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, map[string]any{
		"id":   id,
		"data": base64.StdEncoding.EncodeToString(data),
		"size": len(data),
	})
}

// handleDeleteDraftAttachment 去掉一份附件对某个草稿键的引用。
//
// 没有别的草稿引用它时字节就地删掉（内容寻址，见 attachstore.Unref）。用户从输入框
// 里删掉一个附件就走这里——不删的话，那一份截图会一直躺到 TTL 过期。
func (s *Server) handleDeleteDraftAttachment(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		Key string `json:"key"`
		ID  string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.d.Attachments.Unref(strings.TrimSpace(req.Key), strings.TrimSpace(req.ID)); err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// handleRebindDraftAttachments 把草稿键从一个搬到另一个（新建会话时 `ws:<目录>` → 会话 id）。
//
// 前端在 `materializeNewChat` / `moveDraft` 的同一处调用它：草稿清单换了键，字节的
// 引用账也得跟着换，否则「发首条消息之后就再也取不回这张图」。
func (s *Server) handleRebindDraftAttachments(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.d.Attachments.Rebind(strings.TrimSpace(req.From), strings.TrimSpace(req.To)); err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// handleDropDraftAttachments 丢掉一个草稿键的全部引用（删对话时用）。
func (s *Server) handleDropDraftAttachments(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	key := strings.TrimSpace(r.URL.Query().Get("key"))
	if key == "" {
		writeErr(w, "缺少草稿键", http.StatusBadRequest)
		return
	}
	if err := s.d.Attachments.DropKey(key); err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}
