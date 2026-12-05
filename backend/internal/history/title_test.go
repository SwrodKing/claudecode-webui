package history

import (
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
	path := filepath.Join(project, "id.jsonl")
	body := ""
	for _, line := range lines {
		body += line + "\n"
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	got, cliTitle, truncated, err := TitleMessages(dir, "id", 1<<20)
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
	if err := os.WriteFile(filepath.Join(project, "id.jsonl"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	got, _, truncated, err := TitleMessages(dir, "id", 5)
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
