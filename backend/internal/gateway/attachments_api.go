package gateway

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"ccweb/backend/internal/attachstore"
)

// 草稿附件**不再有类型或大小上限**（对齐 dsh 的 `saveFile` / `saveFileStream`：
// 「any byte content and length is accepted」）。字节由内容寻址存储落地，只受
// 磁盘空间限制。
//
// 这里曾经有一份「图片 5MB / PDF 8MB / 文本 1MB / 总量 10MB」的闸，它是为了迁就
// WS 帧 base64 上行（16MB 帧上限）而设的；上传改成独立的流式 HTTP 通道之后，那个
// 约束不存在了，闸也就撤掉——否则「上传通道对齐 dsh」只是把限制挪了个地方。
//
// 类型（mediaType）仍然收下并记进索引（设置页显示 / 前缀判断用），但**不再做白名单**。

// putDraftAttachmentReq 是保存一份草稿附件元数据的请求。
//
// 字节走独立的上传路由（`POST /api/attachments/upload`，流式），这份 JSON 只带
// 「归到哪个草稿键、叫什么名字、什么类型」。
type putDraftAttachmentReq struct {
	// Key 是草稿键（`draftKeyFor` 的值：会话 id 或 `ws:<目录>`）。
	//
	// **不是文件系统路径**：它只是一个不透明字符串，用来记「这份字节被哪条草稿引着」。
	// 前端按它分组，删对话时按它清引用。
	Key string `json:"key"`
	// Name 是显示名（原文件名），仅作索引元数据，落盘前过 `attachstore.FileLeafName`。
	Name string `json:"name"`
	// MediaType 是浏览器给的 MIME，可为空；空按 application/octet-stream 记。
	MediaType string `json:"media_type"`
	// ID 是上传路由返回的内容地址（`sha256:<hex>`）。
	ID string `json:"id"`
}

// handlePutDraftAttachment 把一份**已经上传**的附件字节登记到某个草稿键。
//
// 字节的落盘由 `POST /api/attachments/upload` 完成（流式、无大小/类型上限）。这条
// JSON 路由只做三件事：核对 id 存在、登记引用（让草稿删掉时才回收字节）、把
// 名字与类型记进索引。
//
// 为什么不让上传路由直接带草稿键：上传可能先于「草稿键定下来」（新对话页的键是
// `ws:<目录>`，首条消息落盘后才变成会话 id，前端在 `rebind`），拆开之后两条路各管
// 一件事，重试/续传只重跑上传，不重复登记。
func (s *Server) handlePutDraftAttachment(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	var req putDraftAttachmentReq
	// 请求体只有几个小字段（名字最长 255 字节、id 是 71 字节），64KB 绰绰有余。
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	key := strings.TrimSpace(req.Key)
	if key == "" {
		writeErr(w, "缺少草稿键", http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		writeErr(w, "缺少附件 id（请先调用 /api/attachments/upload）", http.StatusBadRequest)
		return
	}
	mediaType := strings.ToLower(strings.TrimSpace(req.MediaType))
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	meta, err := s.d.Attachments.Adopt(id, key, strings.TrimSpace(req.Name), mediaType)
	if err != nil {
		if errors.Is(err, attachstore.ErrNotFound) {
			writeErr(w, "附件字节不存在（上传未完成或已被删除）", http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"id": id, "size": meta.Size})
}

// handleUploadAttachment 流式接收一份附件字节，**不设类型与大小上限**。
//
// 这是对齐 dsh `fileUploads.uploadStream` 的通道：`POST /api/attachments/upload`，
// `content-type: application/octet-stream`，请求体是原始字节（不是 base64 JSON）。
// 这样几十 MB 的压缩包/安装包不必先 base64 膨胀 4/3、不占 WS 帧、不进内存（
// `attachstore.PutStream` 边读边写临时文件 + 算 sha256）。
//
// 查询参数：
//   - `name`：显示名（会消毒后进索引与可读别名路径）
//   - `mediaType`：浏览器给的 MIME（可为空）
//   - `key`：草稿键（可选，传了就顺便登记引用，省一次 `POST /api/attachments`）
//
// 回 JSON `{id, size}`——id 是内容地址（sha256），与 `GET /api/attachments?id=` 同一套。
func (s *Server) handleUploadAttachment(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用草稿附件存储", http.StatusServiceUnavailable)
		return
	}
	if ct := strings.ToLower(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0])); ct != "application/octet-stream" {
		writeErr(w, "content type 必须是 application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	q := r.URL.Query()
	key := strings.TrimSpace(q.Get("key"))
	name := strings.TrimSpace(q.Get("name"))
	mediaType := strings.ToLower(strings.TrimSpace(q.Get("mediaType")))
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	id, size, err := s.d.Attachments.PutStream(key, name, mediaType, r.Body)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"id": id, "size": size})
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

// handleListAttachments 列出附件目录里的全部字节（设置 → 附件）。
//
// 与 `GET /api/attachments?id=` 的分工：那条按内容地址取**一份字节**给输入框回填，
// 这条只回元数据（名字/大小/时间），用来画列表。**不回 data**——一页 50 条附件
// 每个都带上 base64 会有几十 MB，而这个列表只显示名字与大小。
//
// 分页：`offset` / `limit`，`limit` 上限 200（见 `attachstore.ListAll`）。越界的
// offset 回空页而不是 400：用户可能在别的标签页删过东西，页码跳过了不该报错。
//
// **这里不做路径围栏**：附件不在工作区里，它们住在 `CCWEB_DATA_DIR/attachments`，
// 由 `attachstore` 自己按内容地址寻址。这条路由挂 `s.authed`（见 gateway.go），
// 与其他 /api 路由同一套鉴权。
func (s *Server) handleListAttachments(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用附件存储", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	offset := 0
	limit := 50
	if v := strings.TrimSpace(q.Get("offset")); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			offset = n
		}
	}
	if v := strings.TrimSpace(q.Get("limit")); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	page, err := s.d.Attachments.ListAll(offset, limit, q.Get("q"))
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, page)
}

// handleDeleteAttachments 删掉一批附件的字节（设置 → 附件，单个与批量共用）。
//
// 语义是**直接删字节**，不是 `Unref`（那只去掉一条草稿的引用）：用户在这里点的
// 「删除」就是「这份文件我不要了」。还在草稿里引用它的对话，下次恢复附件时会
// 拿到 404，前端把清单里那条剔掉——这是预期行为，不是 bug。
func (s *Server) handleDeleteAttachments(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用附件存储", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	// 批量删除的请求体很小（只有 id），给 64KB 足够装几千条。
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	ids := make([]string, 0, len(req.IDs))
	for _, id := range req.IDs {
		if id = strings.TrimSpace(id); id != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		writeErr(w, "没有要删除的附件", http.StatusBadRequest)
		return
	}
	removed, err := s.d.Attachments.Delete(ids)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "removed": removed})
}

// handlePurgeDraftAttachments 删掉**没有任何草稿引用**的附件字节（设置页的「清理草稿附件」）。
//
// 与 `handleDeleteAttachments` 的区别：那个按 id 删（用户勾选的具体文件），这个按
// 引用状态删——用户不需要知道哪些是孤儿，点一下就把「已经没人引用」的字节清干净。
//
// **有引用的一律不动**（见 `attachstore.DeleteOrphans`）：那条引用可能来自一条真实
// 存在的草稿，用户粘了图还没发。所以这个按钮永远安全，不需要二次确认里的细节。
func (s *Server) handlePurgeDraftAttachments(w http.ResponseWriter, r *http.Request) {
	if s.d.Attachments == nil {
		writeErr(w, "本部署没有启用附件存储", http.StatusServiceUnavailable)
		return
	}
	removed, bytes, err := s.d.Attachments.DeleteOrphans()
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "removed": removed, "bytes": bytes})
}
