package history

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestTitleMessagesFiltersInjectedRows(t *testing.T) {
	dir := t.TempDir()
	project := filepath.Join(dir, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","message":{"role":"user","content":"first"}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"reply"}]}}`,
		`{"type":"user","isMeta":true,"message":{"role":"user","content":"meta"}}`,
		`{"type":"user","isSidechain":true,"message":{"role":"user","content":"side"}}`,
		`{"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>"}}`,
		`{"type":"user","message":{"role":"user","content":"[Request interrupted by user]"}}`,
		`{"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>x</task-id>\n</task-notification>"}}`,
		`{"type":"user","message":{"role":"user","content":"[Image: source: /tmp/a.png]"}}`,
		`{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"summary"}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"block"}]}}`,
		`{"type":"user","message":{"role":"user","content":"second"}}`,
		`{"type":"ai-title","aiTitle":"AI 名字"}`,
		`{"type":"custom-title","customTitle":"CLI 名字"}`,
	}
	path := filepath.Join(project, "session-id.jsonl")
	body := ""
	for _, line := range lines {
		body += line + "\n"
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	got, cliTitle, truncated, err := TitleMessages(dir, "session-id", 1<<20)
	if err != nil {
		t.Fatalf("TitleMessages: %v", err)
	}
	if truncated {
		t.Fatal("预算充足时不应截断")
	}
	if cliTitle != "CLI 名字" {
		t.Fatalf("cliTitle = %q, custom-title 应优先于 ai-title", cliTitle)
	}
	want := []string{"first", "block", "second"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestTitleMessagesBudget(t *testing.T) {
	dir := t.TempDir()
	project := filepath.Join(dir, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"type":"user","message":{"role":"user","content":"12345"}}` + "\n" +
		`{"type":"user","message":{"role":"user","content":"67890"}}` + "\n"
	if err := os.WriteFile(filepath.Join(project, "session-id.jsonl"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	got, _, truncated, err := TitleMessages(dir, "session-id", 5)
	if err != nil {
		t.Fatalf("TitleMessages: %v", err)
	}
	if !truncated {
		t.Fatal("超过预算时应当截断")
	}
	if !reflect.DeepEqual(got, []string{"12345"}) {
		t.Fatalf("got %q", got)
	}
}

// `/goal <条件>` 的包装行要还原成用户说的话，而不是按本地命令回显丢掉。
//
// 回归的是「刷新之后侧栏变未命名」：这份转录里唯一一条 user 行如果被当成回显，
// `summarize` 的标题就停在空串，自动标题又失败时前端只能显示「未命名」；
// 而刷新前侧栏用的是本地消息流里那条已经还原过的气泡，两边对不上。
func TestGoalCommandRowRestoresAsTitle(t *testing.T) {
	root := t.TempDir()
	goalRow := `<command-name>/goal</command-name>` + "\n" +
		`            <command-message>goal</command-message>` + "\n" +
		`            <command-args>找1篇新闻</command-args>`
	goalJSON, err := json.Marshal(goalRow)
	if err != nil {
		t.Fatal(err)
	}
	writeJSONL(t, filepath.Join(root, "p", "goal-session.jsonl"),
		`{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"找1篇新闻"}}`,
		`{"type":"user","cwd":"/tmp/w","sessionId":"goal-session","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":`+string(goalJSON)+`}}`,
		`{"type":"assistant","cwd":"/tmp/w","sessionId":"goal-session","timestamp":"2026-01-01T00:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("应只有一条会话: %v", got)
	}
	if got[0].Title != "/goal 找1篇新闻" {
		t.Fatalf("标题应还原成用户敲的那句话，实际 %q", got[0].Title)
	}
	// 它同样是用户说过的一句话：要计数，否则这条对话会被当成「没有内容」。
	if got[0].Messages != 2 {
		t.Fatalf("消息数应为 2，实际 %d", got[0].Messages)
	}

	msgs, _, _, err := TitleMessages(root, "goal-session", 1<<20)
	if err != nil {
		t.Fatalf("TitleMessages: %v", err)
	}
	if !reflect.DeepEqual(msgs, []string{"/goal 找1篇新闻"}) {
		t.Fatalf("标题输入应还原成用户那句话，实际 %q", msgs)
	}
}

// 不在名单里的斜杠命令仍然整条丢掉（`/model` 有等价入口，敲它没有信息量）。
func TestUserInputCommandTextOnlyGoal(t *testing.T) {
	wrap := func(name, args string) string {
		return `<command-name>/` + name + `</command-name>` + "\n" +
			`<command-message>` + name + `</command-message>` + "\n" +
			`<command-args>` + args + `</command-args>`
	}
	if got, ok := userInputCommandText(wrap("goal", "找1篇新闻")); !ok || got != "/goal 找1篇新闻" {
		t.Fatalf("goal 应还原，实际 %q ok=%v", got, ok)
	}
	if got, ok := userInputCommandText(wrap("goal", "")); !ok || got != "/goal" {
		t.Fatalf("无参数时也要还原，实际 %q ok=%v", got, ok)
	}
	for _, name := range []string{"model", "clear", "compact"} {
		if got, ok := userInputCommandText(wrap(name, "")); ok {
			t.Fatalf("%s 不该还原，实际 %q", name, got)
		}
	}
	// 用户正文里贴了这段包装（前后还有自己的话）：不是纯包装行，不还原。
	if _, ok := userInputCommandText(wrap("goal", "x") + "\n这条是我想问的"); ok {
		t.Fatal("带正文的混合行不该还原")
	}
	if _, ok := userInputCommandText("帮我看看 /goal 怎么用"); ok {
		t.Fatal("普通正文不该命中")
	}
}
