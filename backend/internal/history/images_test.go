package history

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// testPNG 是一段最小的合法 PNG 字节（够 DetectContentType 认成 image/png）。
var testPNG = []byte{
	0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 'I', 'D', 'A', 'T',
	0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05,
	0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
	0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
}

// imageLine 造一行带内联图片的 user 消息。
func imageLine(t *testing.T, id, text string, data []byte) []byte {
	t.Helper()
	b64 := base64.StdEncoding.EncodeToString(data)
	line := map[string]any{
		"type":      "user",
		"sessionId": id,
		"cwd":       "/ws",
		"timestamp": "2026-01-01T00:00:00Z",
		"uuid":      "u-1",
		"message": map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": text},
				map[string]any{"type": "image", "source": map[string]any{
					"type": "base64", "media_type": "image/png", "data": b64,
				}},
			},
		},
	}
	out, err := json.Marshal(line)
	if err != nil {
		t.Fatalf("造行: %v", err)
	}
	return out
}

// 顶层图片要外置：`data` 清空、补上 `ccweb_sha256`，字节落到会话旁路目录。
func TestExternalizeTopLevelImage(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "11111111-2222-4333-8444-555555555555"
	line := imageLine(t, id, "看这张图", testPNG)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), append(line, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if len(tr.Lines) != 1 {
		t.Fatalf("回放 %d 行，期望 1", len(tr.Lines))
	}
	var row struct {
		Message struct {
			Content []struct {
				Type   string `json:"type"`
				Source struct {
					Type   string `json:"type"`
					Data   string `json:"data"`
					SHA256 string `json:"ccweb_sha256"`
				} `json:"source"`
			} `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(tr.Lines[0], &row); err != nil {
		t.Fatalf("解析回放行: %v", err)
	}
	if len(row.Message.Content) != 2 {
		t.Fatalf("内容块 %d 个，期望 2", len(row.Message.Content))
	}
	src := row.Message.Content[1].Source
	if src.Data != "" {
		t.Fatalf("外置后 data 应当清空，实得 %d 字符", len(src.Data))
	}
	if !validImageRef(src.SHA256) {
		t.Fatalf("ccweb_sha256 = %q，不像内容地址", src.SHA256)
	}
	// `type` / `media_type` 必须原样保留：老前端靠它们判断「这是图片」。
	if src.Type != "base64" {
		t.Fatalf("source.type 被改成了 %q", src.Type)
	}
	// 字节真的落到了会话旁路目录，且能经 ImagePath 取回。
	path, err := ImagePath(root, id, src.SHA256)
	if err != nil {
		t.Fatalf("ImagePath: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读图片: %v", err)
	}
	if string(got) != string(testPNG) {
		t.Fatalf("落盘的字节与原文不一致（%d vs %d 字节）", len(got), len(testPNG))
	}
}

// 工具结果里的图片是**嵌套**的，必须递归处理（实测一半的图走这条路）。
func TestExternalizeNestedToolResultImage(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "22222222-3333-4444-8555-666666666666"
	b64 := base64.StdEncoding.EncodeToString(testPNG)
	line := map[string]any{
		"type": "user", "sessionId": id, "cwd": "/ws",
		"timestamp": "2026-01-01T00:00:00Z", "uuid": "u-2",
		"message": map[string]any{
			"role": "user",
			"content": []any{map[string]any{
				"type": "tool_result", "tool_use_id": "tu-1",
				"content": []any{
					map[string]any{"type": "text", "text": "读到了"},
					map[string]any{"type": "image", "source": map[string]any{
						"type": "base64", "media_type": "image/png", "data": b64,
					}},
				},
			}},
		},
	}
	raw, _ := json.Marshal(line)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), append(raw, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	body := string(tr.Lines[0])
	if strings.Contains(body, b64) {
		t.Fatal("嵌套的 tool_result 图片没有被外置（base64 还在响应里）")
	}
	if !strings.Contains(body, `"ccweb_sha256"`) {
		t.Fatal("嵌套图片没有补上内容地址")
	}
}

// 同一张图出现两次只存一份（内容寻址）。
func TestExternalizeSameImageStoredOnce(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "33333333-4444-4555-8666-777777777777"
	line1 := imageLine(t, id, "第一次", testPNG)
	line2 := imageLine(t, id, "第二次", testPNG)
	body := append(append(append([]byte{}, line1...), '\n'), append(line2, '\n')...)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadTranscript(root, id); err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(dir, id, "images"))
	if err != nil {
		t.Fatalf("读图片目录: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("同一张图存了 %d 份，期望 1 份（内容寻址）", len(entries))
	}
}

// 落盘失败时**保持内联**，绝不把整行弄坏：宁可多传几 MB，也不能让消息消失。
func TestExternalizeKeepsInlineWhenStoreFails(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "44444444-5555-4666-8777-888888888888"
	line := imageLine(t, id, "图", testPNG)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), append(line, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	// 会话目录里先放一个同名**文件**占住 `images` 这个名字：MkdirAll 必然失败。
	if err := os.WriteFile(filepath.Join(dir, id), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript 不该因为图片落盘失败而报错: %v", err)
	}
	var row struct {
		Message struct {
			Content []struct {
				Source struct {
					Data   string `json:"data"`
					SHA256 string `json:"ccweb_sha256"`
				} `json:"source"`
			} `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(tr.Lines[0], &row); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if row.Message.Content[1].Source.Data == "" {
		t.Fatal("落盘失败时应当保持内联（data 不能清空，否则图片彻底丢了）")
	}
	if row.Message.Content[1].Source.SHA256 != "" {
		t.Fatal("落盘失败时不该补 ccweb_sha256（指向一个不存在的字节）")
	}
}

// 没有图片的行原样返回：不重新序列化（那会改掉字段顺序、也让老前端缓存失效）。
func TestExternalizeLeavesPlainLineUntouched(t *testing.T) {
	line := []byte(`{"type":"assistant","message":{"role":"assistant","content":"纯文字"}}`)
	store := newImageStore(t.TempDir())
	out, changed := externalizeLine(line, store)
	if changed {
		t.Fatal("没有图片的行不该被改写")
	}
	if string(out) != string(line) {
		t.Fatalf("没有图片的行被改写了：%s", out)
	}
}

// ImagePath 必须挡住路径穿越。
func TestImagePathRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	id := "55555555-6666-4777-8888-999999999999"
	for _, ref := range []string{"../../etc/passwd", "..", strings.Repeat("a", 63), strings.Repeat("g", 64)} {
		if _, err := ImagePath(root, id, ref); err == nil {
			t.Fatalf("ref %q 不该被接受", ref)
		}
	}
}

// 带空白的 base64 也要能解（手改过的转录）。
func TestDecodeBase64Lenient(t *testing.T) {
	b64 := base64.StdEncoding.EncodeToString(testPNG)
	wrapped := b64[:10] + "\n" + b64[10:20] + "\r\n" + b64[20:]
	got, err := decodeBase64Lenient(wrapped)
	if err != nil {
		t.Fatalf("解带空白的 base64: %v", err)
	}
	if string(got) != string(testPNG) {
		t.Fatal("解出来的字节不对")
	}
}
