package gateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/conversation"
)

var testPNG = []byte{
	0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n',
	0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
}

func TestResolveBotAnswerImages(t *testing.T) {
	cwd := t.TempDir()
	if err := os.MkdirAll(filepath.Join(cwd, "generated-images"), 0o755); err != nil {
		t.Fatal(err)
	}
	cat := filepath.Join(cwd, "generated-images", "cat.png")
	if err := os.WriteFile(cat, testPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	// 工作区外的图片：绝对路径与「工作区内符号链接指向外部」两条都不该被推出去。
	outsideDir := t.TempDir()
	outside := filepath.Join(outsideDir, "secret.png")
	if err := os.WriteFile(outside, testPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(cwd, "link.png")); err != nil {
		t.Fatal(err)
	}

	answer := strings.Join([]string{
		"这是结果：",
		"![猫](generated-images/cat.png)",
		"![重复](" + cat + ")",
		"![外部](" + outside + ")",
		"![链接](link.png)",
		"![远程](https://example.com/x.png)",
		"```md",
		"![代码](generated-images/cat.png)",
		"```",
		"结尾",
	}, "\n")

	text, media := resolveBotAnswerImages(answer, cwd)
	if len(media) != 1 {
		t.Fatalf("应只推 1 张工作区图片（去重、排除代码围栏/外部/符号链接/远程），得到 %d: %+v", len(media), media)
	}
	if media[0].Name != "cat.png" || media[0].MediaType != "image/png" || string(media[0].Data) != string(testPNG) {
		t.Fatalf("media = %+v", media[0])
	}
	if !strings.Contains(text, "这是结果：") || !strings.Contains(text, "结尾") {
		t.Fatalf("正文丢了: %q", text)
	}
	if strings.Contains(text, "![猫]") || strings.Contains(text, "![重复]") {
		t.Fatalf("有效图片语法应从正文摘掉: %q", text)
	}
	// 代码围栏里的示例、工作区外路径与远程链接保持原样。
	if !strings.Contains(text, "![代码](generated-images/cat.png)") || !strings.Contains(text, "![外部]("+outside+")") ||
		!strings.Contains(text, "![链接](link.png)") || !strings.Contains(text, "![远程](https://example.com/x.png)") {
		t.Fatalf("不该改动的图片语法被改了: %q", text)
	}
	if strings.Contains(text, "\n\n\n") {
		t.Fatalf("删除整行图片后应折叠多余空行: %q", text)
	}
}

func TestResolveBotAnswerImagesNoSideEffectsWithoutImage(t *testing.T) {
	answer := "普通回答\n![缺失](missing.png)"
	text, media := resolveBotAnswerImages(answer, t.TempDir())
	if len(media) != 0 || text != answer {
		t.Fatalf("没有有效图片时应原样返回: text=%q media=%+v", text, media)
	}
}

func TestMediaProviderUsesConversationCwd(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	cwd := t.TempDir()
	if err := os.WriteFile(filepath.Join(cwd, "cat.png"), testPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	store, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Ensure(conversation.Record{ID: "conv-1", Cwd: cwd}); err != nil {
		t.Fatal(err)
	}
	srv.d.Conversations = store

	text, media := srv.resolveBotMedia("conv-1", "图：![猫](cat.png)")
	if len(media) != 1 || media[0].Name != "cat.png" {
		t.Fatalf("media = %+v", media)
	}
	if strings.Contains(text, "![猫]") {
		t.Fatalf("有效图片语法应摘掉: %q", text)
	}
	// 未知对话：不改正文、不推图。
	if got, m := srv.resolveBotMedia("missing", "![猫](cat.png)"); got != "![猫](cat.png)" || len(m) != 0 {
		t.Fatalf("未知对话 = %q %+v", got, m)
	}
}
