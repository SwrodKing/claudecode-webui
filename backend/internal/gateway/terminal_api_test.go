package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"ccweb/backend/internal/terminal"
)

func TestTerminalAPIRequiresAuthAndAuthorizedCwd(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot
	outside := t.TempDir()

	// 未带令牌：所有终端接口都要求鉴权。
	for _, tc := range []struct{ method, url string }{
		{http.MethodPost, "/api/terminals"},
		{http.MethodGet, "/api/terminals"},
		{http.MethodGet, "/api/terminals/t-1"},
		{http.MethodDelete, "/api/terminals/t-1"},
		{http.MethodPost, "/api/terminals/t-1/conversation"},
		{http.MethodGet, "/api/terminal/slots"},
	} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(tc.method, tc.url, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s 无 token 应 401，得到 %d", tc.method, tc.url, rec.Code)
		}
	}

	// 创建：未授权 cwd 必须在分配 PTY 之前拒绝。
	body := `{"cwd":` + quoteJSON(outside) + `,"cols":80,"rows":24}`
	req := httptest.NewRequest(http.MethodPost, "/api/terminals", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权 cwd 应 403，得到 %d: %s", rec.Code, rec.Body.String())
	}

	// 列表 / 读取 / 删除都按 id 或 cwd 过授权。
	req = httptest.NewRequest(http.MethodGet, "/api/terminals?cwd="+outside, nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("列表未授权 cwd 应 403，得到 %d", rec.Code)
	}
	for _, tc := range []struct{ method, url string }{
		{http.MethodGet, "/api/terminals/missing"},
		{http.MethodDelete, "/api/terminals/missing"},
	} {
		req := httptest.NewRequest(tc.method, tc.url, nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s %s 未知 id 应 404，得到 %d", tc.method, tc.url, rec.Code)
		}
	}

	req = httptest.NewRequest(http.MethodGet, "/api/terminals?cwd="+root, nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表 code = %d: %s", rec.Code, rec.Body.String())
	}
	var list []terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("列表不是 JSON 数组: %v (%s)", err, rec.Body.String())
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("空列表应是 []，得到 %#v", list)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/terminal/slots", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("slots code = %d", rec.Code)
	}
	var slots struct {
		Used  int `json:"used"`
		Limit int `json:"limit"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &slots); err != nil || slots.Limit != maxTerminals {
		t.Fatalf("slots = %+v err=%v", slots, err)
	}
}

func TestTerminalAPICreateGetDeleteLifecycle(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	shell, err := terminal.FindShell("")
	if err != nil {
		t.Skipf("没有可用 shell: %v", err)
	}
	// PTY 不可用（容器缺 /dev/pts 等）时跳过整个生命周期用例。
	if probe, err := terminal.Start(shell, root, 80, 24); err != nil {
		t.Skipf("无法启动 PTY: %v", err)
	} else {
		_ = probe.Close()
	}

	body := `{"cwd":` + quoteJSON(root) + `,"cols":100,"rows":30,"conversation":"conv-1"}`
	req := httptest.NewRequest(http.MethodPost, "/api/terminals", bytes.NewBufferString(body))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建 code = %d: %s", rec.Code, rec.Body.String())
	}
	var created terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.State != terminal.StateRunning || created.Conversation != "conv-1" {
		t.Fatalf("created = %+v", created)
	}
	wantCwd, err := filepath.EvalSymlinks(root)
	if err != nil {
		wantCwd = root
	}
	if created.Cwd != wantCwd {
		t.Fatalf("cwd = %q，期望 realpath %q", created.Cwd, wantCwd)
	}

	// 按 id 读取，并可按 conversation 过滤列表。
	req = httptest.NewRequest(http.MethodGet, "/api/terminals/"+created.ID, nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET code = %d: %s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodGet, "/api/terminals?cwd="+quoteQuery(root)+"&conversation=conv-1", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("LIST code = %d: %s", rec.Code, rec.Body.String())
	}
	var listed []terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &listed); err != nil || len(listed) != 1 || listed[0].ID != created.ID {
		t.Fatalf("listed = %+v err=%v", listed, err)
	}

	// 新对话页落地：把归属改到新对话。
	req = httptest.NewRequest(http.MethodPost, "/api/terminals/"+created.ID+"/conversation",
		bytes.NewBufferString(`{"conversation":"conv-2"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("conversation code = %d: %s", rec.Code, rec.Body.String())
	}
	var updated terminal.Info
	_ = json.Unmarshal(rec.Body.Bytes(), &updated)
	if updated.Conversation != "conv-2" {
		t.Fatalf("updated conversation = %q", updated.Conversation)
	}

	// `/clear` 迁移归属。
	srv.NoteSessionReplaced("conv-2", "conv-3")
	got, ok := srv.terminals.Get(created.ID)
	if !ok || got.Conversation != "conv-3" {
		t.Fatalf("NoteSessionReplaced 后归属 = %+v", got)
	}

	// 显式关闭：等待清理完成后记录消失，槽位释放。
	req = httptest.NewRequest(http.MethodDelete, "/api/terminals/"+created.ID, nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE code = %d: %s", rec.Code, rec.Body.String())
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := srv.terminals.Get(created.ID); !ok {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("DELETE 后终端记录应消失")
}

func quoteJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func quoteQuery(s string) string { return url.QueryEscape(s) }
