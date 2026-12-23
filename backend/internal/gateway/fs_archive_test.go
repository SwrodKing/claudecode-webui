package gateway

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/fsapi"
)

func postArchiveJob(t *testing.T, srv *Server, cwd, path string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]string{"cwd": cwd, "path": path})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/fs/download/job", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func waitArchiveJob(t *testing.T, srv *Server, id string, done func(fsArchiveJobView) bool) fsArchiveJobView {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var last fsArchiveJobView
	for {
		req := httptest.NewRequest(http.MethodGet, "/api/fs/download/job?id="+url.QueryEscape(id), nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("任务状态 code = %d: %s", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &last); err != nil {
			t.Fatal(err)
		}
		if done(last) {
			return last
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待任务状态超时，最后状态 = %+v", last)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestFsArchiveJobScanThenStreamZip(t *testing.T) {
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

	// 未鉴权：401。
	body, _ := json.Marshal(map[string]string{"cwd": root, "path": "pkg"})
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/download/job", bytes.NewReader(body)))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	// 不是目录 / 越界 / 未授权目录。
	if rec := postArchiveJob(t, srv, root, "pkg/a.txt"); rec.Code != http.StatusBadRequest {
		t.Fatalf("文件不该创建打包任务，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if rec := postArchiveJob(t, srv, root, "../etc"); rec.Code != http.StatusForbidden {
		t.Fatalf("路径穿越应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
	outside := t.TempDir()
	if rec := postArchiveJob(t, srv, outside, "."); rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}

	rec = postArchiveJob(t, srv, root, "pkg")
	if rec.Code != http.StatusOK {
		t.Fatalf("创建任务 code = %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("创建任务响应 = %s（err=%v）", rec.Body.String(), err)
	}

	ready := waitArchiveJob(t, srv, created.ID, func(v fsArchiveJobView) bool {
		return v.Phase == "ready" || v.Phase == "error"
	})
	if ready.Phase != "ready" {
		t.Fatalf("扫描结果 = %+v", ready)
	}
	if ready.Name != "pkg.zip" || ready.TotalEntries != 3 || ready.TotalBytes != 10 {
		t.Fatalf("扫描清单 = %+v，期望 pkg.zip / 3 项 / 10 字节", ready)
	}

	// iframe 走 query token（与其它下载地址同一条）。
	req := httptest.NewRequest(http.MethodGet, "/api/fs/download/archive?id="+url.QueryEscape(created.ID)+"&token=secret", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("拉取 zip code = %d: %s", rec.Code, rec.Body.String())
	}
	if disposition := rec.Header().Get("Content-Disposition"); !strings.Contains(disposition, "attachment") || !strings.Contains(disposition, "pkg.zip") {
		t.Fatalf("Content-Disposition = %q", disposition)
	}
	raw := rec.Body.Bytes()
	reader, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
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

	done := waitArchiveJob(t, srv, created.ID, func(v fsArchiveJobView) bool {
		return v.Phase == "done"
	})
	if done.Entries != 3 || done.Bytes != 10 {
		t.Fatalf("完成状态 = %+v", done)
	}

	// 同一个任务只能消费一次。
	req = httptest.NewRequest(http.MethodGet, "/api/fs/download/archive?id="+url.QueryEscape(created.ID)+"&token=secret", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("重复拉取应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFsArchiveJobOverBudgetReportsError(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	dir := filepath.Join(root, "big")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(filepath.Join(dir, "huge.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(fsapi.MaxArchiveBytes + 1); err != nil {
		_ = f.Close()
		t.Skipf("当前环境不支持稀疏文件: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	rec := postArchiveJob(t, srv, root, "big")
	if rec.Code != http.StatusOK {
		t.Fatalf("创建任务 code = %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("创建任务响应 = %s（err=%v）", rec.Body.String(), err)
	}
	failed := waitArchiveJob(t, srv, created.ID, func(v fsArchiveJobView) bool {
		return v.Phase == "error"
	})
	if failed.Code != "too_large" || !strings.Contains(failed.Error, "目录太大") {
		t.Fatalf("超预算状态 = %+v", failed)
	}

	// 任务失败后不会再写 zip：拉流也回 413，而不是 200 + 半包。
	req := httptest.NewRequest(http.MethodGet, "/api/fs/download/archive?id="+url.QueryEscape(created.ID)+"&token=secret", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("失败任务拉流应 413，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

// HEAD 是普通浏览器下载前的轻量校验：只回头部，不传文件正文。
func TestFsDownloadHeadFile(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodHead, "/api/fs/download?cwd="+url.QueryEscape(root)+"&path=a.txt&token=secret", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD code = %d: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("HEAD 不该返回正文，实际 %d 字节", rec.Body.Len())
	}
	if disposition := rec.Header().Get("Content-Disposition"); !strings.Contains(disposition, "attachment") {
		t.Fatalf("Content-Disposition = %q", disposition)
	}
}
