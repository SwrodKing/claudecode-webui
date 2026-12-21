package gateway

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func TestFsSearchRequiresAuthAndWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.MkdirAll(filepath.Join(root, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"src/main.go":              "package main",
		"src/other.ts":             "export {}",
		"node_modules/pkg/main.js": "module.exports = {}",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/search?cwd="+root+"&q=main", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/api/fs/search?cwd="+url.QueryEscape(outside)+"&q=main", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/fs/search?cwd="+url.QueryEscape(root)+"&q=main", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var listing struct {
		Entries []struct {
			Name string `json:"name"`
			Path string `json:"path"`
			Type string `json:"type"`
		} `json:"entries"`
		Truncated bool `json:"truncated"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 1 || listing.Entries[0].Path != "src/main.go" || listing.Entries[0].Type != "file" {
		t.Fatalf("listing = %+v（node_modules 不该出现）", listing)
	}

	// 空查询回空数组，不报错：搜索框清空时前端也可能发一次。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/search?cwd="+url.QueryEscape(root)+"&q=", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("空查询 code = %d: %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 0 || listing.Entries == nil {
		t.Fatalf("空查询应回 []: %+v", listing.Entries)
	}
}

func TestFsTreeRequiresAuthAndWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/tree?cwd="+root, nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/api/fs/tree?cwd="+outside, nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	if err := os.Mkdir(filepath.Join(root, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "readme.md"), []byte("# hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/fs/tree?cwd="+root, nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var listing struct {
		Entries []struct {
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 2 || listing.Entries[0].Name != "src" || listing.Entries[0].Type != "dir" {
		t.Fatalf("entries = %+v", listing.Entries)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/fs/tree?cwd="+root+"&path=../etc", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("路径穿越应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFsCompleteRequiresAuthAndWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.MkdirAll(filepath.Join(root, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "src", "main.go"), []byte("package main"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/complete?cwd="+root+"&q=src/ma", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/api/fs/complete?cwd="+outside+"&q=ma", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/fs/complete?cwd="+root+"&q=src/ma", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var listing struct {
		Path    string `json:"path"`
		Entries []struct {
			Name string `json:"name"`
			Path string `json:"path"`
			Type string `json:"type"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if listing.Path != "src" || len(listing.Entries) != 1 || listing.Entries[0].Path != "src/main.go" {
		t.Fatalf("listing = %+v", listing)
	}

	// 越界查询只回空候选，不报错（用户还在打字）。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/complete?cwd="+root+"&q=../../etc", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("越界查询应 200 空候选，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 0 {
		t.Fatalf("越界查询不该给候选: %+v", listing.Entries)
	}
}

func TestFsFileAndRawPreview(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "x.html"), []byte("<script>alert(1)</script>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "p.png"), []byte("\x89PNG\r\n\x1a\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/file?cwd="+root+"&path=a.txt", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var file struct {
		Content string `json:"content"`
		Binary  bool   `json:"binary"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &file)
	if file.Content != "hello" || file.Binary {
		t.Fatalf("file = %+v", file)
	}

	// HTML 即使被请求为 raw 也不允许同源 inline，避免工作区文件执行脚本。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/raw?cwd="+root+"&path=x.html", nil))
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("HTML raw 应 415，实际 %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/raw?cwd="+root+"&path=p.png", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("png raw: code=%d type=%q", rec.Code, rec.Header().Get("Content-Type"))
	}

	// 纯文本不走 raw：白名单只有图片/PDF，文本预览走 /api/fs/file 的 JSON。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/raw?cwd="+root+"&path=a.txt", nil))
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("txt raw 应 415，实际 %d", rec.Code)
	}
}

func TestGitStatusAPI(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	runGit(t, root, "init", "-q")
	runGit(t, root, "config", "user.email", "test@example.com")
	runGit(t, root, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, root, "add", ".")
	runGit(t, root, "commit", "-qm", "init")
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("a\nb\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/status?cwd="+root, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var status struct {
		IsRepo  bool `json:"is_repo"`
		Entries []struct {
			Path     string `json:"path"`
			XY       string `json:"xy"`
			Unstaged *struct {
				Additions int `json:"additions"`
			} `json:"unstaged"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if !status.IsRepo || len(status.Entries) != 1 || status.Entries[0].XY != " M" {
		t.Fatalf("status = %+v", status)
	}

	// POST 必须鉴权、且 body 里的 cwd 也要过工作区校验。
	outside := t.TempDir()
	body := `{"cwd":"` + outside + `","path":"a.txt"}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/git/stage", strings.NewReader(body)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权 cwd 应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestTerminalWSRejectsBeforeUpgrade(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ws/terminal?cwd="+root, nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/ws/terminal?cwd="+outside+"&token=secret", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权 cwd 应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "GIT_TERMINAL_PROMPT=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// 回归：工作区里的软链不能把右侧栏带出工作区。
//
// 授权判定曾经只做词法前缀比较，而 fsapi 又把 EvalSymlinks(cwd) 当围栏根，
// 于是 `<ws>/link -> 外部目录` 能过授权、围栏也认它，fs/git/terminal/skills
// 全部落到工作区外。现在 cwd 先解析真实路径再判授权。
func TestSidebarRejectsSymlinkEscape(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("无法创建符号链接: %v", err)
	}

	cases := []string{
		"/api/fs/tree?cwd=" + link,
		"/api/fs/file?cwd=" + link + "&path=secret.txt",
		"/api/fs/raw?cwd=" + link + "&path=secret.txt",
		"/api/git/status?cwd=" + link,
	}
	for _, u := range cases {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: code = %d, want 403: %s", u, rec.Code, rec.Body.String())
		}
	}

	// 会话创建同理：软链 cwd 必须 403，而不是把 claude 拉起来。
	body := strings.NewReader(`{"cwd":"` + link + `"}`)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/session", body)
	req.Header.Set("Content-Type", "application/json")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("软链 cwd 建会话: code = %d, want 403: %s", rec.Code, rec.Body.String())
	}

	// 工作区里的普通子目录仍然可用（别把围栏收得过紧）。
	sub := filepath.Join(root, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/tree?cwd="+sub, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("子目录: code = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFsDownloadFileAndFolder(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.MkdirAll(filepath.Join(root, "pkg", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pkg", "a.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pkg", "sub", "b.txt"), []byte("world"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path=pkg/a.txt", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+outside+"&path=a.txt", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path=pkg/a.txt", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("文件下载 code = %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != "hello" {
		t.Fatalf("body = %q", got)
	}
	if disposition := rec.Header().Get("Content-Disposition"); !strings.Contains(disposition, "attachment") || !strings.Contains(disposition, "a.txt") {
		t.Fatalf("Content-Disposition = %q", disposition)
	}

	// 目录下载是 zip：把响应体当 zip 读，条目名要带顶层目录。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path=pkg", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("目录下载 code = %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Header().Get("Content-Disposition"), "pkg.zip") {
		t.Fatalf("目录下载的文件名 = %q", rec.Header().Get("Content-Disposition"))
	}
	body := rec.Body.Bytes()
	reader, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("响应不是合法 zip: %v", err)
	}
	var names []string
	for _, f := range reader.File {
		names = append(names, f.Name)
	}
	sort.Strings(names)
	want := []string{"pkg/", "pkg/a.txt", "pkg/sub/", "pkg/sub/b.txt"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("zip 条目 = %v，期望 %v", names, want)
	}

	// 越界路径：403。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path=../etc/passwd", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("路径穿越应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 工作区里的软链指向外部：下载同样要 403（fsapi 层已有用例，这里钉住网关这段）。
	outside = t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.bin"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skipf("无法创建符号链接: %v", err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path=link/secret.bin", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("软链逃逸应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 中文文件名要走 RFC 2231（filename*），否则浏览器只能存成默认名。
	if err := os.WriteFile(filepath.Join(root, "报告 2026.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/fs/download?cwd="+root+"&path="+url.QueryEscape("报告 2026.txt"), nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("中文文件名下载 code = %d: %s", rec.Code, rec.Body.String())
	}
	if disposition := rec.Header().Get("Content-Disposition"); !strings.Contains(disposition, "filename*=") {
		t.Fatalf("中文文件名应带 filename*，实际 %q", disposition)
	}
	// 下载内容不进缓存（与 /api/fs/raw 同一条规矩）。
	if cache := rec.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cache)
	}
}

func TestFsBlobOfficeOnly(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.WriteFile(filepath.Join(root, "报告.docx"), []byte("PK\x03\x04docx"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notes.md"), []byte("# hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "deck.pptx"), 0o755); err != nil {
		t.Fatal(err)
	}
	// 稀疏文件造一份「超过上限」的 pptx，不真的写 32MB。
	big := filepath.Join(root, "big.xlsx")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(maxOfficePreviewBytes + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()

	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/blob?cwd="+url.QueryEscape(root)+"&path="+url.QueryEscape(path), nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	rec := get("报告.docx")
	if rec.Code != http.StatusOK {
		t.Fatalf("docx code = %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("Content-Type = %q，不应让浏览器按 office 类型内联渲染", ct)
	}
	if body := rec.Body.String(); body != "PK\x03\x04docx" {
		t.Fatalf("body = %q", body)
	}
	if cache := rec.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cache)
	}

	// 非 office 扩展名一律 415：这条不是通用的「读任意文件」口子。
	if code := get("notes.md").Code; code != http.StatusUnsupportedMediaType {
		t.Fatalf("md 应 415，实际 %d", code)
	}
	if code := get("missing.docx").Code; code != http.StatusBadRequest {
		t.Fatalf("不存在的文件应 400，实际 %d", code)
	}
	if code := get("deck.pptx").Code; code != http.StatusBadRequest {
		t.Fatalf("目录应 400，实际 %d", code)
	}
	if code := get("big.xlsx").Code; code != http.StatusRequestEntityTooLarge {
		t.Fatalf("超限应 413，实际 %d", code)
	}

	// 未授权目录与路径穿越同样要挡。
	req := httptest.NewRequest(http.MethodGet, "/api/fs/blob?cwd="+url.QueryEscape(t.TempDir())+"&path=a.docx", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d", rec.Code)
	}
	if code := get("../etc/passwd.docx").Code; code != http.StatusForbidden {
		t.Fatalf("路径穿越应 403，实际 %d", code)
	}

	// 无 token 一律 401。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/blob?cwd="+url.QueryEscape(root)+"&path=报告.docx", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
}

// 非仓库目录上 `/api/git/log` 要带上分类：前端据此认出「这不需要报错，空态已经说了」，
// 否则面板会顶一条 `fatal: not a git repository …` 的英文红条（用户截图里的那条）。
func TestGitLogOnNonRepoCarriesIssue(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	srv, _ := newTestServer(t, "")
	root := filepath.Join(srv.d.ProjectsRoot, "not-a-repo")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/log?cwd="+root, nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Error string `json:"error"`
		Issue *struct {
			Kind string `json:"kind"`
		} `json:"issue"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Issue == nil || body.Issue.Kind != "not_repo" {
		t.Fatalf("issue = %+v (body=%s)", body.Issue, rec.Body.String())
	}
	// 原文照旧要回：认不出的错误界面只能靠它，分类不能替代它。
	if body.Error == "" {
		t.Fatal("原文丢了")
	}
}

// /api/fs/host-stat 只回工作区外路径还在不在（轮末改动卡剔除已删除文件用）。
//
// 边界与 host-read 那组一致：绝对路径 / 挂 authed / 不做围栏。差别是它**不要求普通
// 文件**（「存在」也包括目录），且不存在回 404（与 /api/fs/stat 同一条判据）。
func TestFsHostStat(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	dir := t.TempDir()
	file := filepath.Join(dir, "notes.md")
	if err := os.WriteFile(file, []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}

	get := func(path string, authed bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/host-stat?path="+url.QueryEscape(path), nil)
		if authed {
			req.Header.Set("Authorization", "Bearer secret")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	if rec := get(file, false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	rec := get(file, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Path string `json:"path"`
		Dir  bool   `json:"dir"`
		Size int64  `json:"size"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Path != file || body.Dir || body.Size != 2 {
		t.Fatalf("body = %+v", body)
	}

	// 目录也算「存在」：只要还在，就不该被改动卡剔掉。
	if rec := get(dir, true); rec.Code != http.StatusOK {
		t.Fatalf("目录应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	// 不存在回 404（前端只认这一条判据剔除文件）。
	if rec := get(filepath.Join(dir, "missing.md"), true); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在应 404，实际 %d: %s", rec.Code, rec.Body.String())
	}
	// 相对路径 400：这条接口只收绝对路径，不做 cwd 折算。
	if rec := get("notes.md", true); rec.Code != http.StatusBadRequest {
		t.Fatalf("相对路径应 400，实际 %d", rec.Code)
	}
}

// 工作区外文件的只读预览（/api/fs/host-read|host-raw|host-blob|host-download|host-office）。
//
// 为什么有这一组：思维链里读写的常常是 `/tmp` 下的临时产物，而飞牛文件管理器只认
// 存储卷、打不开系统盘上的路径——以前那几条交给宿主（openFnosFile），在 NAS 上等于
// 「点了没反应」。边界与 /api/fs/host-file 完全一致：绝对路径 / 普通文件 / 挂 authed。
func TestFsHostRead(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	dir := t.TempDir()
	txt := filepath.Join(dir, "notes.md")
	if err := os.WriteFile(txt, []byte("# hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "blob.bin")
	if err := os.WriteFile(bin, []byte{0x00, 0x01, 0x02}, 0o600); err != nil {
		t.Fatal(err)
	}

	get := func(path string, authed bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/host-read?path="+url.QueryEscape(path), nil)
		if authed {
			req.Header.Set("Authorization", "Bearer secret")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 未鉴权一律 401：这组接口不做工作区围栏，鉴权是唯一的边界。
	if rec := get(txt, false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	rec := get(txt, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var file struct {
		Path    string `json:"path"`
		Binary  bool   `json:"binary"`
		Content string `json:"content"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}
	if file.Binary || file.Content != "# hi\n" {
		t.Fatalf("file = %+v", file)
	}

	// 二进制只回元数据（与 /api/fs/file 同一条口径：不把二进制塞进 JSON）。
	rec = get(bin, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("bin code = %d: %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}
	if !file.Binary || file.Content != "" {
		t.Fatalf("二进制不该带正文: %+v", file)
	}

	// 相对路径一律 400（这组接口只收绝对路径，不做任何 cwd 折算）。
	if rec := get("notes.md", true); rec.Code != http.StatusBadRequest {
		t.Fatalf("相对路径应 400，实际 %d", rec.Code)
	}
	if rec := get(dir, true); rec.Code != http.StatusBadRequest {
		t.Fatalf("目录应 400，实际 %d", rec.Code)
	}
	if rec := get(filepath.Join(dir, "missing.txt"), true); rec.Code != http.StatusBadRequest {
		t.Fatalf("不存在的文件应 400，实际 %d", rec.Code)
	}
}

func TestFsHostRaw(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	dir := t.TempDir()
	png := filepath.Join(dir, "shot.png")
	if err := os.WriteFile(png, append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...), 0o644); err != nil {
		t.Fatal(err)
	}
	// 扩展名不在白名单里的一律 415（与 /api/fs/raw 同一份白名单：只有图片与 PDF）。
	fake := filepath.Join(dir, "page.html")
	if err := os.WriteFile(fake, []byte("<html><script>alert(1)</script></html>"), 0o644); err != nil {
		t.Fatal(err)
	}

	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/host-raw?path="+url.QueryEscape(path), nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	rec := get(png)
	if rec.Code != http.StatusOK {
		t.Fatalf("png code = %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type = %q", ct)
	}
	// 与 /api/fs/raw 同一条：inline 的内容一律沙箱兜住。
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("CSP 应带 sandbox，得到 %q", csp)
	}
	if cache := rec.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cache)
	}

	// 伪装 png 的 HTML 走 415（不是 200）。
	if rec := get(fake); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("伪装 png 应 415，实际 %d", rec.Code)
	}
	// 未鉴权 401。
	req := httptest.NewRequest(http.MethodGet, "/api/fs/host-raw?path="+url.QueryEscape(png), nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
}

func TestFsHostBlobAndDownload(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	dir := t.TempDir()
	docx := filepath.Join(dir, "报告.docx")
	if err := os.WriteFile(docx, []byte("PK\x03\x04docx"), 0o600); err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(dir, "notes.md")
	if err := os.WriteFile(notes, []byte("# hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	get := func(route, path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, route+"?path="+url.QueryEscape(path), nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// host-blob：与 /api/fs/blob 同一份扩展名白名单。
	rec := get("/api/fs/host-blob", docx)
	if rec.Code != http.StatusOK {
		t.Fatalf("docx code = %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("Content-Type = %q", ct)
	}
	if body := rec.Body.String(); body != "PK\x03\x04docx" {
		t.Fatalf("body = %q", body)
	}
	if rec := get("/api/fs/host-blob", notes); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("md 应 415，实际 %d", rec.Code)
	}

	// host-download：attachment + 中文文件名走 RFC 2231。
	rec = get("/api/fs/host-download", docx)
	if rec.Code != http.StatusOK {
		t.Fatalf("download code = %d: %s", rec.Code, rec.Body.String())
	}
	if d := rec.Header().Get("Content-Disposition"); !strings.Contains(d, "attachment") || !strings.Contains(d, "filename*=") {
		t.Fatalf("Content-Disposition = %q", d)
	}
	if cache := rec.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cache)
	}
}

func TestFsStatCarriesMillis(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	path := filepath.Join(root, "s.txt")
	if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=s.txt", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("stat code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Mtime   int64 `json:"mtime"`
		MtimeMs int64 `json:"mtime_ms"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if want := st.ModTime().UnixMilli(); body.MtimeMs != want {
		t.Fatalf("mtime_ms = %d, want %d", body.MtimeMs, want)
	}
	if body.Mtime != body.MtimeMs/1000 {
		t.Fatalf("秒级 mtime = %d 与 mtime_ms=%d 不一致", body.Mtime, body.MtimeMs)
	}
}

func postFsWrite(t *testing.T, srv *Server, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, "/api/fs/write", bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer secret")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestFsWriteRoundTripAndConflicts(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}

	readMtime := func() int64 {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/file?cwd="+url.QueryEscape(root)+"&path=a.txt", nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("读文件 code = %d: %s", rec.Code, rec.Body.String())
		}
		var read struct {
			MtimeMs int64 `json:"mtime_ms"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &read); err != nil {
			t.Fatal(err)
		}
		if read.MtimeMs <= 0 {
			t.Fatalf("mtime_ms 应为正数，实际 %+v", read)
		}
		return read.MtimeMs
	}

	firstExpected := readMtime()
	rec := postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": "new", "expected_mtime_ms": firstExpected})
	if rec.Code != http.StatusOK {
		t.Fatalf("写回应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var written struct {
		Size    int64 `json:"size"`
		MtimeMs int64 `json:"mtime_ms"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &written); err != nil {
		t.Fatal(err)
	}
	if written.Size != 3 || written.MtimeMs <= firstExpected {
		t.Fatalf("写回响应 = %+v（firstExpected=%d）", written, firstExpected)
	}
	got, _ := os.ReadFile(filepath.Join(root, "a.txt"))
	if string(got) != "new" {
		t.Fatalf("内容 = %q", got)
	}

	// 拿着返回的新 mtime_ms 立刻再保存一次：必须成功（不是「本进程刚写过」就冲突）。
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": "second", "expected_mtime_ms": written.MtimeMs})
	if rec.Code != http.StatusOK {
		t.Fatalf("连续第二次保存应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var second struct {
		MtimeMs int64 `json:"mtime_ms"`
	}
	json.Unmarshal(rec.Body.Bytes(), &second)

	// 旧 expected 再写：409，且不改磁盘。
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": "stale", "expected_mtime_ms": firstExpected})
	if rec.Code != http.StatusConflict {
		t.Fatalf("过期 mtime 应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	got, _ = os.ReadFile(filepath.Join(root, "a.txt"))
	if string(got) != "second" {
		t.Fatalf("冲突时不该改动磁盘，实际 %q", got)
	}

	// 清空是合法内容，但仍要带 expected_mtime_ms。
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": "", "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusOK {
		t.Fatalf("清空应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 content 应 400，实际 %d", rec.Code)
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "content": "x", "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 path 应 400，实际 %d", rec.Code)
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": "x"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 expected_mtime_ms 应 400，实际 %d", rec.Code)
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "nope.txt", "content": "x", "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在应 404，实际 %d: %s", rec.Code, rec.Body.String())
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "../x.txt", "content": "x", "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("越界应 403，实际 %d", rec.Code)
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": t.TempDir(), "path": "x.txt", "content": "x", "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d", rec.Code)
	}

	// 非文本目标 / 超限内容。
	binPath := filepath.Join(root, "bin.dat")
	os.WriteFile(binPath, []byte{0, 1, 2}, 0o600)
	binInfo, _ := os.Stat(binPath)
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "bin.dat", "content": "x", "expected_mtime_ms": binInfo.ModTime().UnixMilli()})
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("二进制目标应 415，实际 %d: %s", rec.Code, rec.Body.String())
	}
	rec = postFsWrite(t, srv, map[string]any{"cwd": root, "path": "a.txt", "content": strings.Repeat("a", 1<<20+1), "expected_mtime_ms": second.MtimeMs})
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("超限应 413，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFsWriteRequiresAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	raw, _ := json.Marshal(map[string]any{"cwd": srv.d.ProjectsRoot, "path": "a.txt", "content": "x", "expected_mtime_ms": 1})
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/write", bytes.NewReader(raw)))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
}
