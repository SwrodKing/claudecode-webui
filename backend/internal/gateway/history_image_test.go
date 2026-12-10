package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/conversation"
)

// tinyPNG 是一段最小的合法 PNG（够 DetectContentType 认成 image/png）。
var tinyPNG = []byte{
	0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 'I', 'D', 'A', 'T',
	0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05,
	0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
	0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
}

// writeImageTranscript 在测试服务器的转录目录里写一条带内联图片的对话，
// 返回会话 id。
func writeImageTranscript(t *testing.T, srv *Server, id string) {
	t.Helper()
	dir := filepath.Join(srv.d.HistoryDir, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("建转录目录: %v", err)
	}
	line := map[string]any{
		"type": "user", "sessionId": id, "cwd": "/ws",
		"timestamp": "2026-01-01T00:00:00Z", "uuid": "u-1",
		"message": map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": "看图"},
				map[string]any{"type": "image", "source": map[string]any{
					"type": "base64", "media_type": "image/png",
					"data": base64.StdEncoding.EncodeToString(tinyPNG),
				}},
			},
		},
	}
	raw, err := json.Marshal(line)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), append(raw, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

// 回放响应里不该再有内联 base64：它被换成了内容地址（这是首屏体积的大头）。
func TestTranscriptExternalizesInlineImages(t *testing.T) {
	srv, _ := newTestServer(t, "")
	id := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	writeImageTranscript(t, srv, id)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	b64 := base64.StdEncoding.EncodeToString(tinyPNG)
	if strings.Contains(rec.Body.String(), b64) {
		t.Fatal("响应里还有内联 base64（图片没有外置）")
	}
	if !strings.Contains(rec.Body.String(), `"ccweb_sha256"`) {
		t.Fatal("响应里没有内容地址（前端拼不出图片 URL）")
	}
}

// `/api/history/image` 返回原始字节，且带长期缓存头（内容寻址，字节永不改变）。
func TestHistoryImageServesBytes(t *testing.T) {
	srv, _ := newTestServer(t, "")
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeImageTranscript(t, srv, id)

	// 先从转录里拿内容地址（前端也是这么拿的）。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+id, nil))
	var tr struct {
		Lines []struct {
			Message struct {
				Content []struct {
					Source struct {
						SHA string `json:"ccweb_sha256"`
					} `json:"source"`
				} `json:"content"`
			} `json:"message"`
		} `json:"lines"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &tr); err != nil {
		t.Fatalf("解析转录: %v", err)
	}
	ref := tr.Lines[0].Message.Content[1].Source.SHA
	if len(ref) != 64 {
		t.Fatalf("内容地址 = %q", ref)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/image?id="+id+"&ref="+ref, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if !bytes.Equal(rec.Body.Bytes(), tinyPNG) {
		t.Fatalf("字节不一致：%d vs %d", rec.Body.Len(), len(tinyPNG))
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "image/png") {
		t.Fatalf("Content-Type = %q", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Fatalf("Cache-Control = %q，内容寻址应当可长期缓存", cc)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("CSP = %q，应当带 sandbox（与 /api/fs/raw 同一条规矩）", csp)
	}
	if xcto := rec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q", xcto)
	}
}

// 路径穿越必须被挡住：ref 只接受 64 位十六进制。
func TestHistoryImageRejectsTraversal(t *testing.T) {
	srv, _ := newTestServer(t, "")
	id := "88888888-9999-4aaa-8bbb-cccccccccccc"
	writeImageTranscript(t, srv, id)
	for _, ref := range []string{"../../etc/passwd", "..%2f..%2fetc%2fpasswd", strings.Repeat("a", 63)} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/history/image?id="+id+"&ref="+ref, nil)
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("ref %q 不该成功", ref)
		}
	}
}

// 不存在的 ref 回 404（前端会退化成不渲染，不该报 500）。
func TestHistoryImageMissingIs404(t *testing.T) {
	srv, _ := newTestServer(t, "")
	id := "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	writeImageTranscript(t, srv, id)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(
		http.MethodGet, "/api/history/image?id="+id+"&ref="+strings.Repeat("0", 64), nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("code = %d, want 404", rec.Code)
	}
}

// 删掉对话时图片跟着走（它们在会话旁路目录里）。
func TestDeleteTranscriptRemovesExternalizedImages(t *testing.T) {
	srv, _ := newTestServer(t, "")
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatalf("conversation.Open: %v", err)
	}
	srv.d.Conversations = conv
	id := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	writeImageTranscript(t, srv, id)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("transcript code = %d", rec.Code)
	}
	imgDir := filepath.Join(srv.d.HistoryDir, "proj", id, "images")
	entries, err := os.ReadDir(imgDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("图片没有落到会话目录: %v", err)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(imgDir); !os.IsNotExist(err) {
		t.Fatalf("删对话之后图片目录还在: %v", err)
	}
}
