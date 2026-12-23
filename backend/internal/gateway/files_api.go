package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"ccweb/backend/internal/fsapi"
	"ccweb/backend/internal/project"
)

// errCwdForbidden 区分「目录不存在」与「目录未授权」，前者 400、后者 403。
var errCwdForbidden = errors.New("目录未授权")

// authorizedCwd 校验请求里的 cwd：先确认是真实目录，再确认落在授权工作区内。
//
// 返回的是**解析符号链接后的真实路径**：围栏必须以真实路径为锚点。原先只做词法
// 校验，而下游 fsapi.OpenRoot 又把 EvalSymlinks(cwd) 当围栏根，于是工作区里一个
// `<ws>/link -> /etc` 就能让 /api/fs、/api/git、/ws/terminal、/api/skills 全部
// 落到工作区外（授权判的是软链路径，围栏判的是链接目标，两边各说各话）。
func (s *Server) authorizedCwd(raw string) (string, error) {
	abs, err := project.Validate(raw)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	if err := s.ensureCwdAuthorized(real); err != nil {
		return "", errCwdForbidden
	}
	return real, nil
}

func (s *Server) writeCwdError(w http.ResponseWriter, err error) {
	code := http.StatusBadRequest
	if errors.Is(err, errCwdForbidden) {
		code = http.StatusForbidden
		err = errors.New("目录未授权：请先在左侧「工作区」里添加该目录")
	}
	writeErr(w, err.Error(), code)
}

func (s *Server) openFsRoot(w http.ResponseWriter, r *http.Request) (*fsapi.Root, bool) {
	cwd, err := s.authorizedCwd(r.URL.Query().Get("cwd"))
	if err != nil {
		s.writeCwdError(w, err)
		return nil, false
	}
	root, err := fsapi.OpenRoot(cwd)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return nil, false
	}
	return root, true
}

// handleFsTree 列出工作区内的一层目录（懒加载的树每次只请求一层）。
func (s *Server) handleFsTree(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	hidden := false
	if raw := r.URL.Query().Get("hidden"); raw != "" {
		if v, err := strconv.ParseBool(raw); err == nil {
			hidden = v
		}
	}
	limit := 0
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil {
			limit = v
		}
	}
	listing, err := root.List(r.URL.Query().Get("path"), hidden, limit)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, listing)
}

// handleFsComplete 为输入框的 `@` 补全返回工作区内的候选路径。
//
// 只回相对路径：选中的值作为 `@相对路径` 插进草稿，文件内容留给 claude 自己用
// Read 工具去读——补全接口不做宿主文件读取。与文件树一样先过 authorizedCwd，
// 再走 fsapi 的路径围栏。
func (s *Server) handleFsComplete(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	limit := 0
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil {
			limit = v
		}
	}
	listing, err := root.Complete(r.Context(), r.URL.Query().Get("q"), limit)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, listing)
}

// handleFsSearch 是文件页顶部的搜索：按名字/相对路径子串在工作区里找。
//
// 与 `@` 补全一样先过 authorizedCwd，再走 fsapi 的路径围栏；结果只回相对路径。
// 遍历有预算（fsapi.Search），前端按 300ms 防抖 + AbortController 取消上一次请求。
func (s *Server) handleFsSearch(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	hidden := false
	if raw := r.URL.Query().Get("hidden"); raw != "" {
		if v, err := strconv.ParseBool(raw); err == nil {
			hidden = v
		}
	}
	limit := 0
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil {
			limit = v
		}
	}
	listing, err := root.Search(r.Context(), r.URL.Query().Get("q"), hidden, limit)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, listing)
}

// handleFsStat 只回路径是否存在、是否目录、多大。
//
// 为什么要专门一条：对话里的文件卡片要在标题行写「1 KB」，而 `/api/fs/file`
// 会把内容整份读出来（最大 4MB）再判二进制——只为拿一个体积去读整份文件，
// 在长对话里就是几十次白读。这里只 `stat`，不打开文件。
//
// **它不能变成「读任意路径」的旁路**：与其它 /api/fs/* 一样先过 authorizedCwd，
// 再走 fsapi 的路径围栏（`fsapi.Root.Stat`），只回元数据，不回内容。
func (s *Server) handleFsStat(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	info, relPath, err := root.Stat(rel)
	if err != nil {
		code := http.StatusBadRequest
		switch {
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, os.ErrNotExist):
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, map[string]any{
		"path":  relPath,
		"dir":   info.IsDir(),
		"size":  info.Size(),
		"mtime": info.ModTime().Unix(),
		// 毫秒版：右侧栏靠它判定「磁盘上的文件变了没有」，秒级会让同一秒内的
		// 两次保存看起来没变。保留上面的秒级 mtime 给既有调用方。
		"mtime_ms": info.ModTime().UnixMilli(),
	})
}

// countingWriter 记录已经写出去的字节数：打包失败时用它判断还能不能改状态码。
type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// attachmentHeader 生成 Content-Disposition：文件名走 RFC 2231，中文名也能正确落盘。
func attachmentHeader(name string) string {
	return mime.FormatMediaType("attachment", map[string]string{"filename": name})
}

// handleFsDownload 下载工作区里的文件（原样流式）或目录（打包成 zip）。
//
// 与 /api/fs/raw 的分工：raw 是**同源 inline 预览**，只放行图片/PDF 并带 CSP；
// 下载一律 `Content-Disposition: attachment`，浏览器不会渲染它，所以不设类型白名单，
// 也不把整个文件读进内存（大文件在 NAS 上很常见）。
func (s *Server) handleFsDownload(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	info, relPath, err := root.Stat(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}

	if info.IsDir() {
		if r.Method == http.MethodHead {
			// 普通文件的 HEAD 预检只用于单文件下载；目录打包走异步任务，HEAD 不能
			// 触发整目录扫描。
			writeErr(w, "目录下载请使用打包任务", http.StatusMethodNotAllowed)
			return
		}
		// 头先摆好（Zip 会直接往 w 写，写之前必须先定好 Content-Type）。
		// 打包先走完清单再落笔，所以预算超限时一个字节都没出去，头也还没 flush，
		// 还能把它们撤掉换成一个正常的错误响应。
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", attachmentHeader(root.ArchiveName(relPath)))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// 与 /api/fs/raw 一致：下载内容不进任何缓存（共用浏览器/前置代理时那是越权读取面）。
		w.Header().Set("Cache-Control", "no-store")
		out := &countingWriter{w: w}
		if _, err := root.Zip(r.Context(), rel, out); err != nil {
			if out.n == 0 {
				for _, key := range []string{"Content-Type", "Content-Disposition", "X-Content-Type-Options", "Cache-Control"} {
					w.Header().Del(key)
				}
				code := http.StatusBadRequest
				switch {
				case errors.Is(err, fsapi.ErrArchiveTooLarge):
					// 「太大」是拒绝，不是请求写错了。
					code = http.StatusRequestEntityTooLarge
				case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
					// 浏览器自己取消了请求，没什么可回的。
					return
				}
				writeErr(w, err.Error(), code)
				return
			}
			// 已经开始写正文（磁盘错误、客户端断开）：改不了状态码，至少留下原因。
			s.log.Printf("打包下载失败（%s，已写 %d 字节）: %v", relPath, out.n, err)
			return
		}
		return
	}

	f, fileInfo, relPath, err := root.OpenDownload(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	defer f.Close()
	name := path.Base(relPath)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", attachmentHeader(name))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	// ServeContent 负责 Range / Content-Length；ReadSeeker 就是 *os.File。
	http.ServeContent(w, r, name, fileInfo.ModTime(), f)
}

// handleFsFile 返回文本预览；超大文件截断，二进制文件只返回元数据。
func (s *Server) handleFsFile(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	file, err := root.Read(rel, 0)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	writeJSON(w, file)
}

// maxFsWriteBody 是 `/api/fs/write` 的请求体上限。
//
// 内容本身的上限在 fsapi.Write（1 MiB）；JSON 字符串里的控制字符最坏会膨胀成
// 6 倍的 \uXXXX，留足余量，超了直接 413，不把整块打进内存再说。
const maxFsWriteBody = fsapi.MaxWriteBytes*6 + 64<<10

// handleFsWrite 把一份文本写回工作区里已有的文件（右侧栏编辑器用）。
//
// 与其它写接口同一条：先 `authorizedCwd` 再 `fsapi` 的路径围栏，挂在 `s.authed` 后面。
// 边界在 fsapi.Write 里：只写已有普通文本文件、内容上限 1 MiB；expected_mtime_ms
// 必填且必须与磁盘现状一致——磁盘被别人改过就 409，不替用户做「覆盖还是放弃」的决定。
func (s *Server) handleFsWrite(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Cwd  string `json:"cwd"`
		Path string `json:"path"`
		// Content 是指针：`{}` 与 `{"content":""}` 必须能分辨——把整份文件清空
		// 是一个合法请求，不能当成「没给内容」拒掉。
		Content         *string `json:"content"`
		ExpectedMtimeMs *int64  `json:"expected_mtime_ms"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxFsWriteBody)).Decode(&req); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeErr(w, "请求体过大", http.StatusRequestEntityTooLarge)
			return
		}
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if req.Content == nil {
		writeErr(w, "missing content", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	if req.ExpectedMtimeMs == nil || *req.ExpectedMtimeMs <= 0 {
		writeErr(w, "missing expected_mtime_ms", http.StatusBadRequest)
		return
	}
	// cwd 在 JSON 体里（POST），与 GET 那几条从 query 取不同：这里复用同一条校验。
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	root, err := fsapi.OpenRoot(cwd)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	file, err := root.Write(req.Path, []byte(*req.Content), *req.ExpectedMtimeMs)
	if err != nil {
		code := http.StatusBadRequest
		var we *fsapi.WriteError
		switch {
		case errors.Is(err, fsapi.ErrConflict):
			code = http.StatusConflict
		case errors.Is(err, fsapi.ErrTooBig):
			code = http.StatusRequestEntityTooLarge
		case errors.Is(err, fsapi.ErrNotText):
			code = http.StatusUnsupportedMediaType
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, fsapi.ErrMtimeRequired):
			code = http.StatusBadRequest
		case errors.Is(err, os.ErrNotExist):
			code = http.StatusNotFound
		}
		msg := err.Error()
		if errors.As(err, &we) {
			msg = we.Msg
		}
		writeErr(w, msg, code)
		return
	}
	writeJSON(w, file)
}

// officePreviewExts 是**前端解析器**能吃的 Office 扩展名（OOXML 三类 + 宏变体）。
//
// 这是 `/api/fs/blob` 的白名单，与 `/api/fs/office`（引擎转 PDF）**不是同一份名单**：
// 那边由 `officepreview.Exts` 定义，多出老格式与 ODF（.doc/.ppt/.odt/.odp）——
// 那些浏览器端没有可信解析器，只有引擎读得动，拿字节给前端是没用的。
// 两条路各有自己的名单，别为了「少一份」把它们合并：合并之后必然有一边拿到
// 自己处理不了的东西。
var officePreviewExts = map[string]bool{
	".docx": true, ".docm": true,
	".xlsx": true, ".xlsm": true,
	".pptx": true, ".pptm": true,
}

// maxOfficePreviewBytes 是 Office 预览读取上限。
//
// 字节会整份留在浏览器内存里（解析器需要完整的 zip），NAS 上一份几十 MB 的 pptx
// 读进来就能把标签页拖垮。32MB 覆盖绝大多数字面文档，超限让用户下载后自己看。
const maxOfficePreviewBytes = 32 << 20

// handleFsBlob 返回 Office 文档的原始字节，供前端在浏览器里解析渲染。
//
// 与 /api/fs/raw 的分工：raw 是**同源 inline 预览**（图片/PDF 由浏览器自己渲染，
// 带 CSP sandbox）；这条只回 `application/octet-stream` + nosniff，前端 fetch 成
// ArrayBuffer 交给解析器，浏览器永远不会把它当页面执行，所以不需要 inline 那套 CSP。
//
// 仍然收在扩展名白名单里：前端只需要这三类字节，不要把这条接口做成「读工作区任意
// 文件」的通道——那种需求走 /api/fs/download（attachment，不经过 DOM）。
func (s *Server) handleFsBlob(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	info, relPath, err := root.Stat(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	if !info.Mode().IsRegular() {
		writeErr(w, "目录不能预览", http.StatusBadRequest)
		return
	}
	if !officePreviewExts[strings.ToLower(filepath.Ext(relPath))] {
		writeErr(w, "该文件类型不支持内嵌预览", http.StatusUnsupportedMediaType)
		return
	}
	if info.Size() > maxOfficePreviewBytes {
		writeErr(w, "文件超过 32MB，请下载后打开", http.StatusRequestEntityTooLarge)
		return
	}
	f, fileInfo, filePath, err := root.OpenDownload(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	defer f.Close()
	// Stat 与打开之间文件还可能变大，按打开后的真实大小再挡一次。
	if fileInfo.Size() > maxOfficePreviewBytes {
		writeErr(w, "文件超过 32MB，请下载后打开", http.StatusRequestEntityTooLarge)
		return
	}
	serveOfficeBlob(w, r, f, fileInfo, path.Base(filePath))
}

// allowedRawTypes 是可直接 inline 预览的类型白名单。
//
// 绝不能把 HTML / SVG 当同源资源直接返回：工作区里的文件可能带脚本，
// 一旦以同源 inline 打开就能读到 localStorage 里的 token 并调用 API。
// 文本走 /api/fs/file 的 JSON（React 转义），SVG 只显示源码。
// 白名单只保留图片与 PDF：`text/plain` 曾经被放进来「让源码也能新窗口打开」，
// 但那是把任意文本文件变成一个同源 URL（token 还在 query 上），收益不抵边界成本。
var allowedRawTypes = map[string]bool{
	"image/png":       true,
	"image/jpeg":      true,
	"image/gif":       true,
	"image/webp":      true,
	"image/bmp":       true,
	"image/x-icon":    true,
	"application/pdf": true,
}

// handleFsRaw 返回图片 / PDF 原始字节，供 <img>/<iframe> 预览。
func (s *Server) handleFsRaw(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	f, info, relPath, err := root.OpenRaw(rel)
	if err != nil {
		code := http.StatusBadRequest
		switch {
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, fsapi.ErrTooLarge):
			code = http.StatusRequestEntityTooLarge
		}
		writeErr(w, err.Error(), code)
		return
	}
	defer f.Close()
	writeRawInline(w, r, f, info, path.Base(relPath))
}

// writeRawInline 把一份已打开的普通文件按白名单 inline 回给浏览器。
//
// /api/fs/raw（工作区内）与 /api/fs/host-raw（工作区外）共用这一份：类型白名单
// （只图片 / PDF）、`CSP: sandbox`、nosniff、no-store 一条都不能少——**任何 inline
// 的内容都可能是脚本**，与它来自工作区内还是工作区外无关。
func writeRawInline(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo, name string) {
	// 先按扩展名给出保守类型，再让 ServeContent 嗅探；只放行白名单。
	ctype := rawContentType(name)
	if ctype == "" {
		buf := make([]byte, 512)
		n, _ := f.Read(buf)
		ctype = http.DetectContentType(buf[:n])
		if _, err := f.Seek(0, 0); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	// DetectContentType 会给文本带上 "; charset=utf-8"，白名单只比对媒体类型。
	mediaType := strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0])
	if !allowedRawTypes[mediaType] {
		writeErr(w, "该文件类型不支持内嵌预览", http.StatusUnsupportedMediaType)
		return
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	// 即使将来放行了可执行内容，沙箱也能兜住脚本。
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
	h.Set("Content-Disposition", "inline")
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// serveOfficeBlob 把一份已打开的 Office 文档按「原始字节」回给前端解析器。
//
// /api/fs/blob 与 /api/fs/host-blob 共用：octet-stream + nosniff + no-store，
// 浏览器永远不会把它当页面执行（前端 fetch 成 ArrayBuffer）。
func serveOfficeBlob(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo, name string) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// resolveHostFile 校验「工作区外的绝对路径」并返回 stat 结果。
//
// 三条边界与 /api/fs/host-file 完全一致：必须是绝对路径、必须是普通文件、必须挂
// `s.authed`。**不做工作区围栏**——这正是这组接口存在的理由：思维链里读写的常常是
// `/tmp` 下的临时产物，而飞牛文件管理器只认存储卷、打不开系统盘上的路径。
//
// 与 /api/fs/list、/api/fs/mkdir、/api/fs/access、/api/fs/host-file 同一条边界：
// 服务端分不清「用户点开的路径」与「前端拼出来的绝对路径」，这层风险的边界只能靠
// 「谁能拿到访问密码」来定（见 docs/pitfalls/fnos-acl.md）。
func resolveHostFile(w http.ResponseWriter, raw string) (string, os.FileInfo, bool) {
	abs := filepath.Clean(strings.TrimSpace(raw))
	if abs == "" || !filepath.IsAbs(abs) {
		writeErr(w, "需要绝对路径", http.StatusBadRequest)
		return "", nil, false
	}
	st, err := os.Stat(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return "", nil, false
	}
	if !st.Mode().IsRegular() {
		writeErr(w, "不是普通文件", http.StatusBadRequest)
		return "", nil, false
	}
	return abs, st, true
}

// handleFsHostStat 只回工作区外路径**在不在**（轮末改动卡用它剔除已删除的文件）。
//
// 与 /api/fs/host-read 那组同一条边界：绝对路径 / 挂 `s.authed` / 不做工作区围栏。
// 但它**不要求是普通文件**——「存在」也包括目录（只是「还在不在」，不回任何内容）。
//
// 不存在回 404 而不是 200 + exists:false：调用方（前端改动卡）只需要一条判据，
// 而 404 与 `/api/fs/stat` 对不存在文件的回答一致（见 files_api.go 的 handleFsStat）。
func (s *Server) handleFsHostStat(w http.ResponseWriter, r *http.Request) {
	abs := filepath.Clean(strings.TrimSpace(r.URL.Query().Get("path")))
	if abs == "" || !filepath.IsAbs(abs) {
		writeErr(w, "需要绝对路径", http.StatusBadRequest)
		return
	}
	st, err := os.Stat(abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, "文件不存在", http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, map[string]any{
		"path":  abs,
		"dir":   st.IsDir(),
		"size":  st.Size(),
		"mtime": st.ModTime().Unix(),
	})
}

// handleFsHostRead 返回工作区外文件的文本预览（与 /api/fs/file 同构的 JSON）。
//
// 口径与 /api/fs/file 一致：1MiB 截断、二进制只回元数据（见 fsapi.ReadFile）。
func (s *Server) handleFsHostRead(w http.ResponseWriter, r *http.Request) {
	abs, _, ok := resolveHostFile(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	file, err := fsapi.ReadFile(abs, 0)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, file)
}

// handleFsHostRaw 返回工作区外图片 / PDF 的原始字节（与 /api/fs/raw 同一条白名单）。
func (s *Server) handleFsHostRaw(w http.ResponseWriter, r *http.Request) {
	abs, info, ok := resolveHostFile(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	if info.Size() > fsapi.MaxRawBytes {
		writeErr(w, "文件过大", http.StatusRequestEntityTooLarge)
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	defer f.Close()
	writeRawInline(w, r, f, info, path.Base(abs))
}

// handleFsHostBlob 返回工作区外 Office 文档的原始字节（与 /api/fs/blob 同一份白名单）。
func (s *Server) handleFsHostBlob(w http.ResponseWriter, r *http.Request) {
	abs, info, ok := resolveHostFile(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	if !officePreviewExts[strings.ToLower(filepath.Ext(abs))] {
		writeErr(w, "该文件类型不支持内嵌预览", http.StatusUnsupportedMediaType)
		return
	}
	if info.Size() > maxOfficePreviewBytes {
		writeErr(w, "文件超过 32MB，请下载后打开", http.StatusRequestEntityTooLarge)
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	defer f.Close()
	serveOfficeBlob(w, r, f, info, path.Base(abs))
}

// handleFsHostDownload 下载工作区外的单个文件（attachment，不经过 DOM）。
//
// 只有文件、没有目录打包：目录走的是文件树（那条路上 `/api/fs/download` 已经
// 打包好了），而工作区外的目录本来就不在文件树里。
func (s *Server) handleFsHostDownload(w http.ResponseWriter, r *http.Request) {
	abs, info, ok := resolveHostFile(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", attachmentHeader(path.Base(abs)))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, path.Base(abs), info.ModTime(), f)
}

// handleFsHostFile 读取飞牛目录选择器挑中的宿主文件，转成对话附件。
//
// 这是**唯一一个不受工作区围栏约束**的读文件接口：选择器可以把用户自己的任意目录
// 交给应用，而这些文件本来就不在工作区里。**不再有类型或大小限制**（对齐 dsh：
// 任意文件都能当附件）；边界只剩三条：必须是普通文件、必须挂鉴权、单份字节最终由
// `attachstore` 落盘（内容寻址，无上限）。
//
// 之前这里只放行图片/PDF（扩展名 + 内容嗅探双重确认）且 ≤ 8MB——那是迁就 WS 帧
// base64 上行的旧约束，跟着附件通道一起撤掉了。前端拿到 `data` 后仍走流式上传通道。
func (s *Server) handleFsHostFile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	abs := filepath.Clean(strings.TrimSpace(req.Path))
	if !filepath.IsAbs(abs) {
		writeErr(w, "需要绝对路径", http.StatusBadRequest)
		return
	}
	st, err := os.Stat(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !st.Mode().IsRegular() {
		writeErr(w, "不是普通文件", http.StatusBadRequest)
		return
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	// 类型只用来记元数据（界面怎么画、发送时带什么 media_type），不用于放行。
	head := raw
	if len(head) > 512 {
		head = head[:512]
	}
	mediaType := strings.TrimSpace(strings.SplitN(http.DetectContentType(head), ";", 2)[0])
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	// 嗅探认不出（`application/octet-stream`）时按扩展名补一次，界面与发送都更准。
	if mediaType == "application/octet-stream" {
		if byExt := rawContentType(filepath.Base(abs)); byExt != "" {
			mediaType = byExt
		}
	}
	writeJSON(w, map[string]any{
		"name":       filepath.Base(abs),
		"media_type": mediaType,
		"size":       st.Size(),
		"data":       base64.StdEncoding.EncodeToString(raw),
	})
}

// rawContentType 按扩展名返回可预览类型；未知类型返回空串交给嗅探。
func rawContentType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".ico":
		return "image/x-icon"
	case ".pdf":
		return "application/pdf"
	default:
		return ""
	}
}
