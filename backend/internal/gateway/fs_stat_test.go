package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestFsStatRequiresAuthWorkspaceAndReportsSize(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.MkdirAll(filepath.Join(root, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "src/main.go"), []byte("package main\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=src/main.go", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	outside := t.TempDir()
	req := httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(outside)+"&path=src/main.go", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 越出工作区的相对路径（`..`）同样被围栏拦住。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=../secret.txt", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("越界路径应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=src/main.go", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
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
	if body.Path != "src/main.go" || body.Dir || body.Size != int64(len("package main\n")) {
		t.Fatalf("unexpected body: %+v", body)
	}

	// 不存在的文件是 404，不是 500，也不是「0 字节」。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=src/none.go", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在应 404，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 符号链接指向工作区外：`Stat` 走 `fsapi.Root.Resolve`（EvalSymlinks + within），
	// 不因为「路径字符串看着在工作区里」就放行。这条与 `/api/fs/file` 同一个围栏，
	// 而 stat 只回元数据，泄漏面是「文件存不存在 + 多大」——仍然是信息。
	outsideFile := filepath.Join(t.TempDir(), "secret.bin")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(root, "src", "link.bin")); err != nil {
		t.Skipf("当前环境不支持符号链接：%v", err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/fs/stat?cwd="+url.QueryEscape(root)+"&path=src/link.bin", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("符号链接逃逸应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
}
