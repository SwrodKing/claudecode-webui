package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/officepreview"
)

// fakePreviewer 顶掉真的引擎转换（网关测试不该去起 260MB 的 LibreOffice）。
type fakePreviewer struct {
	enabled bool
	// pdf 是转换产出的字节；为空表示「报 errCode」。
	pdf      string
	err      error
	calls    int
	lastArgs string
	missing  []string
	pages    int
	trimmed  int
	cleared  int
	clearErr error
}

func (f *fakePreviewer) Enabled() bool { return f.enabled }

// Trim / Clear 与转换无关，这里只记调用次数：测试要断言「卸载引擎时清了缓存」。
func (f *fakePreviewer) Trim() { f.trimmed++ }

func (f *fakePreviewer) Clear() error {
	f.cleared++
	if f.clearErr != nil {
		return f.clearErr
	}
	return nil
}

func (f *fakePreviewer) Convert(_ context.Context, input string) (officepreview.Result, error) {
	f.calls++
	f.lastArgs = input
	if f.err != nil {
		return officepreview.Result{}, f.err
	}
	dir := filepath.Dir(input)
	// 落一个「缓存」到同目录下：真实实现落在缓存目录里，这里只要一个可读的路径。
	out := filepath.Join(dir, ".preview.pdf")
	if err := os.WriteFile(out, []byte(f.pdf), 0o600); err != nil {
		return officepreview.Result{}, err
	}
	return officepreview.Result{
		Path:         out,
		ModTime:      time.Now().Unix(),
		MissingFonts: f.missing,
		PageCount:    f.pages,
	}, nil
}

// putDoc 在工作区根下造一份文档，返回相对路径。
func putDoc(t *testing.T, root, rel, body string) {
	t.Helper()
	full := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("建目录: %v", err)
	}
	if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
		t.Fatalf("写文件: %v", err)
	}
}

// 引擎不可用时这条路必须回 503：前端据此**退回**内置解析器，所以这不能是一个
// 「像 500 那样的错误」，否则界面会把「这台机器没装可选运行时」说成「文件坏了」。
func TestFsOfficeUnavailable(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	putDoc(t, srv.d.ProjectsRoot, "a.docx", "x")

	// 没接转换器（单测装配 / 老部署）。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=a.docx", ""))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("没有转换器时应 503，得到 %d: %s", rec.Code, rec.Body.String())
	}

	// 接了，但引擎没装。
	srv.d.OfficePreview = &fakePreviewer{enabled: false}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=a.docx", ""))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("引擎不可用时应 503，得到 %d", rec.Code)
	}
}

// 转换成功：回 PDF，并带上「缺字体 / 页数」这两个界面要显示的信息。
func TestFsOfficeConvert(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	putDoc(t, srv.d.ProjectsRoot, "报告.docx", "x")
	preview := &fakePreviewer{enabled: true, pdf: "%PDF-1.4 test", missing: []string{"Courier", "Noto Sans CJK SC"}, pages: 12}
	srv.d.OfficePreview = preview

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path="+url.QueryEscape("报告.docx"), ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/pdf" {
		t.Fatalf("Content-Type = %q", ct)
	}
	// 与 /api/fs/raw 同一条规矩：inline 的内容一律沙箱兜住。
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("CSP 应带 sandbox，得到 %q", csp)
	}
	if got := rec.Header().Get("X-Office-Page-Count"); got != "12" {
		t.Fatalf("页数头 = %q", got)
	}
	if got := rec.Header().Get("X-Office-Missing-Fonts"); !strings.Contains(got, "Courier") {
		t.Fatalf("缺字体头 = %q", got)
	}
	if preview.calls != 1 {
		t.Fatalf("转换器应被调用一次，得到 %d", preview.calls)
	}
}

// 表格不走这条路：前端仍用内置解析器（表格渲染这一轮不动）。
func TestFsOfficeRejectsSpreadsheet(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	putDoc(t, srv.d.ProjectsRoot, "表.xlsx", "x")
	preview := &fakePreviewer{enabled: true, pdf: "%PDF"}
	srv.d.OfficePreview = preview

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path="+url.QueryEscape("表.xlsx"), ""))
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("xlsx 应 415，得到 %d", rec.Code)
	}
	if preview.calls != 0 {
		t.Fatalf("不该为此起一次引擎（%d 次）", preview.calls)
	}
}

// 围栏：cwd 不在授权目录里一律 403，且**不能先转再拒**（那等于给了任意读文件的旁路）。
func TestFsOfficeRequiresAuthorizedCwd(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	outside := t.TempDir()
	putDoc(t, outside, "secret.docx", "x")
	preview := &fakePreviewer{enabled: true, pdf: "%PDF"}
	srv.d.OfficePreview = preview

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+outside+"&path=secret.docx", ""))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，得到 %d", rec.Code)
	}
	if preview.calls != 0 {
		t.Fatalf("未授权目录不该发生转换（%d 次）", preview.calls)
	}

	// 符号链接逃逸同样挡住：工作区里一个 link -> 外部目录。
	link := filepath.Join(srv.d.ProjectsRoot, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("建符号链接失败（环境不支持）: %v", err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=link/secret.docx", ""))
	if rec.Code == http.StatusOK {
		t.Fatal("符号链接逃逸不该成功")
	}
}

// 未鉴权一律 401：这条接口读工作区文件，与 /api/fs/raw、/api/fs/blob 同一条边界。
func TestFsOfficeNeedsAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	srv.d.OfficePreview = &fakePreviewer{enabled: true, pdf: "%PDF"}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=a.docx", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未鉴权应 401，得到 %d", rec.Code)
	}
}

// 引擎报错要如实带出来，不能吞成「转换失败」四个字。
func TestFsOfficePropagatesError(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	putDoc(t, srv.d.ProjectsRoot, "a.docx", "x")
	srv.d.OfficePreview = &fakePreviewer{enabled: true, err: errors.New("officepreview: 转换失败: 文档已加密")}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=a.docx", ""))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("引擎失败应 500，得到 %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "文档已加密") {
		t.Fatalf("原因没带出来: %s", rec.Body.String())
	}
}

// 超时按 504 回，并说清「去下载」，而不是让前端一直转圈。
func TestFsOfficeTimeout(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	putDoc(t, srv.d.ProjectsRoot, "a.docx", "x")
	srv.d.OfficePreview = &fakePreviewer{enabled: true, err: context.DeadlineExceeded}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet,
		"/api/fs/office?cwd="+srv.d.ProjectsRoot+"&path=a.docx", ""))
	if rec.Code != http.StatusGatewayTimeout {
		t.Fatalf("超时应 504，得到 %d", rec.Code)
	}
}

// 卸载引擎要连带清空预览缓存：那些 PDF 只有这个引擎才生成得出来，引擎没了它们
// 只是占地方；而缓存目录（CCWEB_OFFICE_PREVIEW_DIR）不在 OfficeDir 下，
// `Remove` 删不到它——不在这里清，用户看到的就是「我卸载了怎么还占着几个 G」。
func TestOfficeRemoveClearsPreviewCache(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	preview := &fakePreviewer{enabled: true}
	srv.d.OfficePreview = preview

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodDelete, "/api/office", ""))
	// 这个测试服务器没装引擎，Remove 本身可能失败；那不算这条用例要验的东西——
	// 我们只需要证明「引擎删成功时缓存会被清」。所以分两种情况断言。
	if rec.Code == http.StatusOK && preview.cleared != 1 {
		t.Fatalf("引擎删除成功时应当清空缓存，cleared = %d", preview.cleared)
	}
	if rec.Code != http.StatusOK && preview.cleared != 0 {
		t.Fatalf("引擎没删成功就不该清缓存，cleared = %d", preview.cleared)
	}
}

// 工作区外的 Office 文档也走引擎（/api/fs/host-office）：路径是绝对路径、不做工作区围栏。
// 与 /api/fs/office 同一份状态码口径与元信息头。
func TestFsHostOffice(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	outside := t.TempDir()
	putDoc(t, outside, "报告.docx", "x")
	preview := &fakePreviewer{enabled: true, pdf: "%PDF-1.4 host", pages: 3}
	srv.d.OfficePreview = preview

	get := func(path string, authed bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/host-office?path="+url.QueryEscape(path), nil)
		if authed {
			req.Header.Set("Authorization", "Bearer secret")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 未鉴权 401：这组接口不做工作区围栏，鉴权是唯一的边界。
	if rec := get(filepath.Join(outside, "报告.docx"), false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	rec := get(filepath.Join(outside, "报告.docx"), true)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/pdf" {
		t.Fatalf("Content-Type = %q", ct)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("CSP 应带 sandbox，得到 %q", csp)
	}
	if got := rec.Header().Get("X-Office-Page-Count"); got != "3" {
		t.Fatalf("页数头 = %q", got)
	}
	if preview.calls != 1 {
		t.Fatalf("转换器应被调用一次，得到 %d", preview.calls)
	}

	// 表格不走这条路（与 /api/fs/office 同一条）。
	putDoc(t, outside, "表.xlsx", "x")
	if rec := get(filepath.Join(outside, "表.xlsx"), true); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("xlsx 应 415，实际 %d", rec.Code)
	}
	// 引擎不可用时 503（前端据此退回内置解析器）。
	srv.d.OfficePreview = &fakePreviewer{enabled: false}
	if rec := get(filepath.Join(outside, "报告.docx"), true); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("引擎不可用应 503，实际 %d", rec.Code)
	}
}
