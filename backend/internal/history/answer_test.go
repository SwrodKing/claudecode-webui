package history

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writeAnswerTranscript 在 projectsDir 下造一份转录（一行一条 JSON）。
//
// 目录名用 `-w-proj`（claude 把 cwd 编码成这种形状），findTranscript 会遍历所有
// 子目录找 `<id>.jsonl`。
func writeAnswerTranscript(t *testing.T, dir, id string, rows []map[string]any) {
	t.Helper()
	projectDir := filepath.Join(dir, "-w-proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, row := range rows {
		raw, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(projectDir, id+".jsonl"), []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}

func userRow(text string) map[string]any {
	return map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": text}}
}

func assistantRow(text string) map[string]any {
	return map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant", "content": text}}
}

// 一轮里有多段 assistant 文本（工具调用把 content 切开了）：要全部拼起来，
// 而不是只取最后一段——最后一段常常是「已完成」这类短句。
func TestLoadAnswerAfterJoinsBlocks(t *testing.T) {
	dir := t.TempDir()
	id := "aaaaaaaa-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("看下磁盘"),
		assistantRow("先查一下占用。"),
		assistantRow("根分区用了 92%。"),
	})
	tail, err := LoadAnswerAfter(dir, id, 0)
	if err != nil {
		t.Fatalf("LoadAnswerAfter: %v", err)
	}
	if !strings.Contains(tail.Text, "先查一下占用") || !strings.Contains(tail.Text, "根分区用了 92%") {
		t.Fatalf("正文 = %q", tail.Text)
	}
	if tail.Lines != 3 {
		t.Fatalf("Lines = %d，应为 3", tail.Lines)
	}
}

// 游标：从上次读到的行之后开始，不能把上一轮的回答再发一遍。
func TestLoadAnswerAfterHonorsCursor(t *testing.T) {
	dir := t.TempDir()
	id := "bbbbbbbb-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("第一轮问题"),
		assistantRow("第一轮回答"),
	})
	first, err := LoadAnswerAfter(dir, id, 0)
	if err != nil {
		t.Fatal(err)
	}
	if first.Text != "第一轮回答" {
		t.Fatalf("第一轮 = %q", first.Text)
	}
	// 还没有新一轮：从游标之后读应当报「没有答案」。
	if _, err := LoadAnswerAfter(dir, id, first.Lines); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("应当 ErrNoAnswer，得到 %v", err)
	}

	// 追加第二轮后从游标读，只拿到第二轮的答案。
	projectDir := filepath.Join(dir, "-w-proj")
	f, err := os.OpenFile(filepath.Join(projectDir, id+".jsonl"), os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []map[string]any{userRow("第二轮问题"), assistantRow("第二轮回答")} {
		raw, _ := json.Marshal(row)
		if _, err := f.Write(append(raw, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	_ = f.Close()

	second, err := LoadAnswerAfter(dir, id, first.Lines)
	if err != nil {
		t.Fatalf("第二轮: %v", err)
	}
	if second.Text != "第二轮回答" {
		t.Fatalf("第二轮 = %q（不该把第一轮再发一遍）", second.Text)
	}
	if second.Lines != 4 {
		t.Fatalf("Lines = %d，应为 4", second.Lines)
	}
}

// 被过滤的行不该被当成「新一轮开始」：sidechain（子代理）、meta、压缩续接提示、
// 本地命令回显、中断标记、图片标注、注入的用户行。
// 判错的后果是「子代理跑完一轮，群里收到一条空回答」或「答案被截成半句」。
func TestLoadAnswerAfterIgnoresInjectedRows(t *testing.T) {
	dir := t.TempDir()
	id := "cccccccc-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("帮我看下磁盘"),
		assistantRow("正在检查。"),
		// 子代理的转录行：不是用户说的话，不该清空已收集的正文。
		{"type": "user", "isSidechain": true, "message": map[string]any{"role": "user", "content": "子代理内部提示"}},
		// meta 行（CLI 自己写的提示）。
		{"type": "user", "isMeta": true, "message": map[string]any{"role": "user", "content": "meta"}},
		// 压缩后的续接提示。
		{"type": "user", "isCompactSummary": true, "message": map[string]any{"role": "user", "content": "This session is being continued"}},
		// 本地命令回显（`/compact` 这类）。
		userRow("<command-name>/compact</command-name>"),
		// 中断标记。
		userRow("[Request interrupted by user]"),
		assistantRow("根分区用了 92%。"),
	})
	tail, err := LoadAnswerAfter(dir, id, 0)
	if err != nil {
		t.Fatalf("LoadAnswerAfter: %v", err)
	}
	if !strings.Contains(tail.Text, "正在检查") || !strings.Contains(tail.Text, "根分区用了 92%") {
		t.Fatalf("注入行把正文清掉了: %q", tail.Text)
	}
	if strings.Contains(tail.Text, "子代理内部提示") || strings.Contains(tail.Text, "command-name") {
		t.Fatalf("注入行的正文混进来了: %q", tail.Text)
	}
}

// 合成空回答（CLI 在中断 / 报错时补的一条空 assistant 行）不算答案。
func TestLoadAnswerAfterSkipsSyntheticEmpty(t *testing.T) {
	dir := t.TempDir()
	id := "dddddddd-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("帮我重启服务"),
		{"type": "assistant", "message": map[string]any{"role": "assistant", "model": "<synthetic>", "content": ""}},
	})
	if _, err := LoadAnswerAfter(dir, id, 0); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("应当 ErrNoAnswer，得到 %v", err)
	}
}

// 只有用户消息、还没有回答（模型正在跑）：ErrNoAnswer，而不是空串成功。
func TestLoadAnswerAfterNoAnswerYet(t *testing.T) {
	dir := t.TempDir()
	id := "eeeeeeee-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{userRow("在吗")})
	if _, err := LoadAnswerAfter(dir, id, 0); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("应当 ErrNoAnswer，得到 %v", err)
	}
}

// 转录不存在 / id 非法：ErrTranscriptNotFound（调用方据此静默跳过，不刷日志）。
func TestLoadAnswerAfterMissingTranscript(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadAnswerAfter(dir, "ffffffff-1111-2222-3333-444444444444", 0); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("应当 ErrTranscriptNotFound，得到 %v", err)
	}
	if _, err := LoadAnswerAfter(dir, "../etc/passwd", 0); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("非法 id 应当 ErrTranscriptNotFound，得到 %v", err)
	}
}

// LoadAnswerText 是不带游标的一次性读取。
func TestLoadAnswerText(t *testing.T) {
	dir := t.TempDir()
	id := "11111111-2222-3333-4444-555555555555"
	writeAnswerTranscript(t, dir, id, []map[string]any{userRow("问"), assistantRow("答")})
	text, err := LoadAnswerText(dir, id)
	if err != nil {
		t.Fatalf("LoadAnswerText: %v", err)
	}
	if text != "答" {
		t.Fatalf("text = %q", text)
	}
}

// 后台任务通知是 CLI 写的合成 user 行，不是用户又发了一句：不能清空已收集的回答。
func TestLoadAnswerAfterIgnoresTaskNotification(t *testing.T) {
	dir := t.TempDir()
	id := "22222222-3333-4444-8555-666666666666"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("跑一下后台任务"),
		assistantRow("我先查一下。"),
		userRow("<task-notification>\n<task-id>x</task-id>\n</task-notification>"),
		assistantRow("根分区用了 92%。"),
	})
	tail, err := LoadAnswerAfter(dir, id, 0)
	if err != nil {
		t.Fatalf("LoadAnswerAfter: %v", err)
	}
	if !strings.Contains(tail.Text, "我先查一下") || !strings.Contains(tail.Text, "根分区用了 92%") {
		t.Fatalf("后台任务通知把回答清掉了: %q", tail.Text)
	}
}

// 单行超限只丢那一行，不能让整份答案永久读不出来（旧实现用 bufio.Scanner，
// 一条带大 base64 的行就会让 ErrTooLong 一直失败）。
func TestLoadAnswerAfterSkipsOverlongLine(t *testing.T) {
	dir := t.TempDir()
	id := "33333333-4444-5555-8666-777777777777"
	projectDir := filepath.Join(dir, "-w-proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	huge := strings.Repeat("x", 17<<20)
	body := `{"type":"user","message":{"role":"user","content":"问"}}` + "\n" +
		`{"type":"assistant","message":{"role":"assistant","content":"` + huge + `"}}` + "\n" +
		`{"type":"assistant","message":{"role":"assistant","content":"答"}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, id+".jsonl"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	tail, err := LoadAnswerAfter(dir, id, 0)
	if err != nil {
		t.Fatalf("LoadAnswerAfter: %v", err)
	}
	if tail.Text != "答" {
		t.Fatalf("text = %q，want 答", tail.Text)
	}
}
