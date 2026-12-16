// 右侧栏 Office 预览：把工作区里的 Word / 演示文档用内置引擎转成 PDF。
//
// 为什么这是「第三条预览通道」而不是把 /api/fs/blob 改成回 PDF：
//
//	/api/fs/raw   图片 / PDF 原件，同源 inline（浏览器自己渲染）
//	/api/fs/blob  Office 原始字节，交给前端解析器
//	/api/fs/office 本文件：引擎转出来的 PDF，交给浏览器自带的阅读器
//
// 三者产物的机密性与来源都不同，合在一条上会让「这条接口到底回什么」变得
// 不可预测；分开之后前端按「引擎在不在」二选一，边界清楚。
//
// 安全上它与另两条同一条规矩：先 authorizedCwd（工作区围栏 + 软链解析），
// 再按扩展名白名单，最后才是转换。响应带 `CSP: sandbox`——理由同 /api/fs/raw：
// 即便将来 PDF 阅读器出了脚本执行类漏洞，它拿到的也是一个不透明源。
package gateway

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/fsapi"
	"ccweb/backend/internal/officepreview"
)

// OfficePreviewer 是网关对「Office → PDF 转换器」的那几个回答。
//
// 抽成接口：网关单测不该为了验一条路由去装 260MB 的引擎。
type OfficePreviewer interface {
	// Enabled 报告引擎现在能不能用（没装 / 自检说它起不来时为假）。
	Enabled() bool
	// Convert 把工作区里的绝对路径转成 PDF，返回缓存里的那份。
	Convert(ctx context.Context, input string) (officepreview.Result, error)
	// Trim 跑一次缓存回收（启动时调用：只靠「转换成功之后」回收的话，
	// 用户看完就再没开过 Office 文件的那台机器上缓存永远不清）。
	Trim()
	// Clear 清空缓存（卸载引擎时调用：缓存目录不在 OfficeDir 下，Remove 删不到它）。
	Clear() error
}

// officePreviewTimeout 是一次转换的等待上限。
//
// 实测：20 页 docx 约 4.6 秒、30 页 pptx 约 5.9 秒（含冷启动）。给到 2 分钟是
// 为了容纳 NAS 上更慢的盘与更大的文档；再久就该让用户去下载而不是继续等——
// 浏览器那边是一个空白 iframe，等太久没人知道它在干什么。
const officePreviewTimeout = 2 * time.Minute

// handleFsOffice 把 cwd+path 指向的 Office 文档转成 PDF 回给前端。
//
// 状态码的口径（前端按它决定「回退内置解析器」还是「报错」）：
//   - 503：引擎不可用。**不是错误**——这台机器没装那个可选运行时，前端退回
//     docx-preview / 自写 pptx 即可；
//   - 415：扩展名不走这条路（表格、文本等，前端本来就不该打这里）；
//   - 413：文件超过引擎输入上限；
//   - 504：转换超时；
//   - 500：引擎自己报错（缺系统库、文档损坏…），错误原样带出来。
func (s *Server) handleFsOffice(w http.ResponseWriter, r *http.Request) {
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	// 引擎不在就先答「这条路走不通」：不要为了回一句 503 去解析路径、
	// 也不要把「没装引擎」说成「文件有问题」。
	if s.d.OfficePreview == nil || !s.d.OfficePreview.Enabled() {
		writeErr(w, "内置 Office 引擎不可用", http.StatusServiceUnavailable)
		return
	}

	// 先判类型、再解析路径：类型判定不需要碰磁盘，而 `Resolve` 会做
	// EvalSymlinks（文件不在就报 400）。反过来的话，一份不存在的 .xlsx 会得到
	// 「文件不存在」，而真正的原因是「表格根本不走这条路」。
	if !officepreview.Supported(filepath.Ext(rel)) {
		writeErr(w, "该文件类型不走引擎预览", http.StatusUnsupportedMediaType)
		return
	}

	_, real, relPath, err := root.Resolve(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeErr(w, err.Error(), code)
		return
	}
	if !officepreview.Supported(filepath.Ext(relPath)) {
		writeErr(w, "该文件类型不走引擎预览", http.StatusUnsupportedMediaType)
		return
	}
	serveOfficePDF(w, r, s.d.OfficePreview, real, filepath.Base(relPath))
}

// handleFsHostOffice 与 handleFsOffice 同一件事，只是路径是**工作区外的绝对路径**。
//
// 为什么需要它：思维链里读写的往往是 `/tmp` 下的临时文档（导出包、中间产物），
// 而飞牛文件管理器只认存储卷、打不开系统盘上的路径——交给宿主那条路在 NAS 上
// 等于打不开。边界与 /api/fs/host-file 完全一致（绝对路径 / 普通文件 / 挂 authed），
// 见 files_api.go 的 resolveHostFile。
func (s *Server) handleFsHostOffice(w http.ResponseWriter, r *http.Request) {
	// 引擎缺席时先答 503：与 /api/fs/office 同一条口径，前端据此退回内置解析器。
	if s.d.OfficePreview == nil || !s.d.OfficePreview.Enabled() {
		writeErr(w, "内置 Office 引擎不可用", http.StatusServiceUnavailable)
		return
	}
	abs, _, ok := resolveHostFile(w, r.URL.Query().Get("path"))
	if !ok {
		return
	}
	if !officepreview.Supported(filepath.Ext(abs)) {
		writeErr(w, "该文件类型不走引擎预览", http.StatusUnsupportedMediaType)
		return
	}
	serveOfficePDF(w, r, s.d.OfficePreview, abs, filepath.Base(abs))
}

// serveOfficePDF 把一份 Office 文档交给引擎转成 PDF 回给前端。
//
// /api/fs/office（工作区内）与 /api/fs/host-office（工作区外）共用这一段：
// 状态码口径、`CSP: sandbox`、元信息响应头（缺字体 / 页数 / 命中缓存）一条都不能分叉。
func serveOfficePDF(w http.ResponseWriter, r *http.Request, preview OfficePreviewer, real, name string) {
	info, err := os.Stat(real)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !info.Mode().IsRegular() {
		writeErr(w, "目录不能预览", http.StatusBadRequest)
		return
	}
	if info.Size() > officepreview.MaxInputBytes {
		writeErr(w, "文件超过 64MB，请下载后打开", http.StatusRequestEntityTooLarge)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), officePreviewTimeout)
	defer cancel()
	res, err := preview.Convert(ctx, real)
	if err != nil {
		switch {
		case errors.Is(err, officepreview.ErrNoEngine):
			// 装到一半被删、自检翻脸：同样按「这条路走不通」处理。
			writeErr(w, "内置 Office 引擎不可用", http.StatusServiceUnavailable)
		case errors.Is(err, officepreview.ErrUnsupported):
			writeErr(w, "该文件类型不走引擎预览", http.StatusUnsupportedMediaType)
		case errors.Is(err, officepreview.ErrTooLarge):
			writeErr(w, "文件超过 64MB，请下载后打开", http.StatusRequestEntityTooLarge)
		case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
			// 浏览器自己取消了（用户切走）时不必回包，但超时要如实说。
			if r.Context().Err() != nil {
				return
			}
			writeErr(w, "转换超时：文档太大或引擎卡住了，请下载后打开", http.StatusGatewayTimeout)
		default:
			writeErr(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}

	f, err := os.Open(res.Path)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", "application/pdf")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	// 与 /api/fs/raw 同一条：任何 inline 的内容都用沙箱兜住。
	h.Set("Content-Security-Policy", "sandbox")
	h.Set("Content-Disposition", "inline")
	// 「引擎怎么说」随二进制一起回：缺字体、页数这些是界面要显示的信息，
	// 而 PDF 是二进制体，塞不进 JSON。前端先 fetch 再拿头，不吃亏。
	if len(res.MissingFonts) > 0 {
		h.Set("X-Office-Missing-Fonts", strings.Join(res.MissingFonts, ","))
	}
	if res.PageCount > 0 {
		h.Set("X-Office-Page-Count", strconv.Itoa(res.PageCount))
	}
	if res.Cached {
		h.Set("X-Office-Cached", "1")
	}
	http.ServeContent(w, r, name+".pdf", time.Unix(res.ModTime, 0), f)
}
