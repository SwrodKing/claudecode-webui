package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/attachstore"
)

// serverWithAttachments 造一个带草稿附件存储的测试服务器。
func serverWithAttachments(t *testing.T) *Server {
	t.Helper()
	srv, _ := newTestServer(t, "secret")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	return srv
}

// doAuthed 发一个带 Bearer token 的请求。
func doAuthed(t *testing.T, srv *Server, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("序列化请求体: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestPutDraftAttachment保存并取回(t *testing.T) {
	srv := serverWithAttachments(t)
	data := base64.StdEncoding.EncodeToString([]byte("图片字节"))
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "a.png", "media_type": "image/png", "data": data,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT = %d: %s", rec.Code, rec.Body.String())
	}
	var put struct {
		ID   string `json:"id"`
		Size int    `json:"size"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &put); err != nil {
		t.Fatalf("解析响应: %v", err)
	}
	if put.ID == "" || !strings.HasPrefix(put.ID, "sha256:") {
		t.Fatalf("id = %q，应当是以 sha256: 开头的内容地址", put.ID)
	}

	rec = doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+put.ID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET = %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Data string `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("解析响应: %v", err)
	}
	if got.Data != data {
		t.Fatalf("取回的字节与存入的不一致")
	}
}

func TestPutDraftAttachment需要鉴权(t *testing.T) {
	srv := serverWithAttachments(t)
	// 不带 token：必须 401。这条路由和别的 /api 一样挂在 s.authed 后面。
	req := httptest.NewRequest(http.MethodPost, "/api/attachments", strings.NewReader("{}"))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token = %d, want 401", rec.Code)
	}
}

func TestPutDraftAttachment拒绝不支持的媒体类型(t *testing.T) {
	srv := serverWithAttachments(t)
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "x.zip", "media_type": "application/zip",
		"data": base64.StdEncoding.EncodeToString([]byte("zz")),
	})
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("zip = %d, want 415", rec.Code)
	}
}

func TestPutDraftAttachment拒绝超过单份上限(t *testing.T) {
	srv := serverWithAttachments(t)
	// 文本上限 1MB；给 1MB+1
	big := make([]byte, maxDraftTextBytes+1)
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "big.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString(big),
	})
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("超限 = %d, want 413", rec.Code)
	}
}

func TestPutDraftAttachment拒绝非UTF8文本(t *testing.T) {
	srv := serverWithAttachments(t)
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "bin.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe, 0x00}),
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非 UTF-8 = %d, want 400", rec.Code)
	}
}

func TestPutDraftAttachment缺少草稿键(t *testing.T) {
	srv := serverWithAttachments(t)
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "  ", "name": "a.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hi")),
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("空 key = %d, want 400", rec.Code)
	}
}

func TestGetDraftAttachment不存在(t *testing.T) {
	srv := serverWithAttachments(t)
	rec := doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+attachstore.Hash([]byte("nope")), nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的 id = %d, want 404", rec.Code)
	}
}

func TestDeleteDraftAttachment去掉引用(t *testing.T) {
	srv := serverWithAttachments(t)
	payload := map[string]any{
		"key": "s1", "name": "a.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hi")),
	}
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", payload)
	var put struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &put)

	rec = doAuthed(t, srv, http.MethodDelete, "/api/attachments", map[string]any{"key": "s1", "id": put.ID})
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE = %d: %s", rec.Code, rec.Body.String())
	}
	// 最后一个引用没了，字节应当已经删掉
	rec = doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+put.ID, nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("删掉引用后 GET = %d, want 404", rec.Code)
	}
}

func TestRebindDraftAttachments搬迁引用(t *testing.T) {
	srv := serverWithAttachments(t)
	payload := map[string]any{
		"key": "ws:/w", "name": "a.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hi")),
	}
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", payload)
	var put struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &put)

	rec = doAuthed(t, srv, http.MethodPost, "/api/attachments/rebind", map[string]any{
		"from": "ws:/w", "to": "new-1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("rebind = %d: %s", rec.Code, rec.Body.String())
	}
	// 字节还在（目标键引着）
	if rec = doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+put.ID, nil); rec.Code != http.StatusOK {
		t.Fatalf("rebind 之后 GET = %d, want 200", rec.Code)
	}
	// 源键已经没有引用了：删掉它不会带走字节
	if rec = doAuthed(t, srv, http.MethodPost, "/api/attachments/drop?key=ws:/w", nil); rec.Code != http.StatusOK {
		t.Fatalf("drop = %d: %s", rec.Code, rec.Body.String())
	}
	if rec = doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+put.ID, nil); rec.Code != http.StatusOK {
		t.Fatalf("drop 源键之后 GET = %d, want 200", rec.Code)
	}
}

func TestDropDraftAttachments删掉一个键的全部引用(t *testing.T) {
	srv := serverWithAttachments(t)
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "a.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hi")),
	})
	var put struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &put)

	rec = doAuthed(t, srv, http.MethodPost, "/api/attachments/drop?key=s1", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("drop = %d: %s", rec.Code, rec.Body.String())
	}
	if rec = doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+put.ID, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("drop 之后 GET = %d, want 404", rec.Code)
	}
}

func TestDraftAttachment未装配时返回503(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 不设 d.Attachments：功能没启用
	rec := doAuthed(t, srv, http.MethodGet, "/api/attachments?id="+attachstore.Hash([]byte("x")), nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("未装配 = %d, want 503", rec.Code)
	}
}

func TestDraftAttachment索引落在数据目录下(t *testing.T) {
	// 存储目录由装配层决定（<CCWEB_DATA_DIR>/attachments）；这条测试钉住的是
	// 「HTTP 层不自己算路径」——换目录只改 main.go 一处。
	dir := t.TempDir()
	store := attachstore.New(dir, 30*24*time.Hour)
	srv, _ := newTestServer(t, "secret")
	srv.d.Attachments = store
	rec := doAuthed(t, srv, http.MethodPost, "/api/attachments", map[string]any{
		"key": "s1", "name": "a.txt", "media_type": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hi")),
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT = %d: %s", rec.Code, rec.Body.String())
	}
	if count, _, err := store.Stats(); err != nil || count != 1 {
		t.Fatalf("Stats = %d, %v；want 1 份", count, err)
	}
}
