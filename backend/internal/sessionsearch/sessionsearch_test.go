package sessionsearch

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/conversation"
)

func writeTranscriptFile(t *testing.T, projectsDir, project, id string, rows ...string) string {
	t.Helper()
	dir := filepath.Join(projectsDir, project)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, id+".jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(rows, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func userRow(id, cwd, ts, text string) string {
	return `{"type":"user","sessionId":"` + id + `","cwd":"` + cwd + `","timestamp":"` + ts + `","message":{"role":"user","content":[{"type":"text","text":"` + text + `"}]}}`
}

func assistantRow(id, cwd, ts, text string) string {
	return `{"type":"assistant","sessionId":"` + id + `","cwd":"` + cwd + `","timestamp":"` + ts + `","message":{"role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}`
}

func TestSearchChineseSubstringAndScope(t *testing.T) {
	projects := t.TempDir()
	ws := t.TempDir()
	other := t.TempDir()
	link := filepath.Join(t.TempDir(), "ws-link")
	if err := os.Symlink(ws, link); err != nil {
		t.Skipf("symlink: %v", err)
	}
	cacheDir := t.TempDir()
	convFile := filepath.Join(t.TempDir(), "conversations.json")
	conv, err := conversation.Open(convFile)
	if err != nil {
		t.Fatal(err)
	}

	const (
		goodID     = "11111111-1111-1111-1111-111111111111"
		otherID    = "22222222-2222-2222-2222-222222222222"
		currentID  = "33333333-3333-3333-3333-333333333333"
		superseded = "44444444-4444-4444-4444-444444444444"
		deletedID  = "55555555-5555-5555-5555-555555555555"
		newID      = "66666666-6666-6666-6666-666666666666"
	)
	if err := conv.Ensure(conversation.Record{ID: goodID, Cwd: ws, Title: "连接池修复"}); err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: otherID, Cwd: other, Title: "别的工作区"}); err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: superseded, Cwd: ws, Title: "清空前", SupersededBy: newID}); err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: deletedID, Cwd: ws, Title: "已删除", Deleted: true}); err != nil {
		t.Fatal(err)
	}

	goodPath := writeTranscriptFile(t, projects, "-ws", goodID,
		userRow(goodID, ws, "2026-12-01T10:00:00Z", "上周我们是怎么修好连接池泄漏的？"),
		`{"type":"assistant","sessionId":"`+goodID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"/ws/db.go","note":"连接池泄漏"}},{"type":"text","text":"在 finally 块中释放连接，修复了连接池泄漏。"}]}}`,
		`{"type":"user","sessionId":"`+goodID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:06Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"patch applied to pool.go"}]}]}}`,
		`{"type":"user","sessionId":"`+goodID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:07Z","isSidechain":true,"message":{"role":"user","content":[{"type":"text","text":"连接池 sidechain-noise"}]}}`,
		`{"type":"user","sessionId":"`+goodID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:08Z","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"连接池 meta-noise"}]}}`,
	)
	writeTranscriptFile(t, projects, "-other", otherID,
		userRow(otherID, other, "2026-12-01T11:00:00Z", "别的工作区也有连接池泄漏"),
	)
	writeTranscriptFile(t, projects, "-ws", currentID,
		userRow(currentID, ws, "2026-12-01T12:00:00Z", "当前对话里的连接池"),
	)
	writeTranscriptFile(t, projects, "-ws", superseded,
		userRow(superseded, ws, "2026-12-01T13:00:00Z", "被清空前的连接池"),
	)
	writeTranscriptFile(t, projects, "-ws", deletedID,
		userRow(deletedID, ws, "2026-12-01T14:00:00Z", "已删除的连接池"),
	)

	s, err := New(Options{
		ProjectsDir:   projects,
		CacheDir:      cacheDir,
		Workspace:     link,
		ExcludeIDs:    []string{currentID},
		Conversations: conv,
	})
	if err != nil {
		t.Fatal(err)
	}

	res, err := s.Search("连接池", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Sessions) != 1 || res.Sessions[0].ID != goodID {
		t.Fatalf("sessions = %+v, want only %s", res.Sessions, goodID)
	}
	hit := res.Sessions[0]
	if hit.Title != "连接池修复" {
		t.Fatalf("title = %q", hit.Title)
	}
	if len(hit.Matches) != 2 {
		t.Fatalf("matches = %+v, want 2", hit.Matches)
	}
	for _, m := range hit.Matches {
		if !strings.Contains(m.Snippet, "连接池") {
			t.Fatalf("snippet 缺少关键词: %+v", m)
		}
		if strings.Contains(m.Snippet, "sidechain-noise") || strings.Contains(m.Snippet, "meta-noise") {
			t.Fatalf("sidechain/meta 不应进入索引: %+v", m)
		}
	}

	// tool_use / tool_result 也能搜到，且命中行号是物理行号。
	edit, err := s.Search("Edit", goodID, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(edit.Sessions) != 1 || len(edit.Sessions[0].Matches) == 0 ||
		edit.Sessions[0].Matches[0].Role != roleToolUse || edit.Sessions[0].Matches[0].Line != 2 {
		t.Fatalf("tool_use 命中不对: %+v", edit)
	}
	toolOut, err := s.Search("patch applied", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(toolOut.Sessions) != 1 || toolOut.Sessions[0].Matches[0].Role != roleToolResult ||
		toolOut.Sessions[0].Matches[0].Line != 3 {
		t.Fatalf("tool_result 命中不对: %+v", toolOut)
	}

	// 大小写不敏感。
	if got, err := s.Search("PATCH APPLIED", "", 0); err != nil || len(got.Sessions) != 1 {
		t.Fatalf("大小写不敏感匹配失败: %+v err=%v", got, err)
	}
	// 多词 AND。
	if got, err := s.Search("连接池 泄漏", "", 0); err != nil || len(got.Sessions) != 1 {
		t.Fatalf("多词 AND 匹配失败: %+v err=%v", got, err)
	}
	if got, err := s.Search("连接池 不存在的词", "", 0); err != nil || len(got.Sessions) != 0 {
		t.Fatalf("不存在的词不应命中: %+v err=%v", got, err)
	}
	if _, err := s.Search("   ", "", 0); err == nil {
		t.Fatal("空 query 应当报错")
	}

	// 跨工作区 / 当前对话 / 墓碑都不能通过 session_id 绕过。
	for _, id := range []string{otherID, currentID, superseded, deletedID} {
		if _, err := s.Search("连接池", id, 0); err == nil {
			t.Fatalf("session_id=%s 应被拒绝", id)
		}
	}

	// 追加内容后缓存要失效重提取。
	f, err := os.OpenFile(goodPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(userRow(goodID, ws, "2026-12-02T10:00:00Z", "新增内容：连接池回归测试通过") + "\n"); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	updated, err := s.Search("回归测试", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Sessions) != 1 || updated.Sessions[0].ID != goodID {
		t.Fatalf("转录更新后缓存未失效: %+v", updated)
	}
}

func TestReadAroundLineAndWorkspace(t *testing.T) {
	projects := t.TempDir()
	ws := t.TempDir()
	other := t.TempDir()
	convFile := filepath.Join(t.TempDir(), "conversations.json")
	conv, err := conversation.Open(convFile)
	if err != nil {
		t.Fatal(err)
	}
	const id = "77777777-7777-7777-7777-777777777777"
	const otherID = "88888888-8888-8888-8888-888888888888"
	if err := conv.Ensure(conversation.Record{ID: id, Cwd: ws, Title: "测试会话"}); err != nil {
		t.Fatal(err)
	}
	writeTranscriptFile(t, projects, "-ws", id,
		userRow(id, ws, "2026-12-01T10:00:00Z", "第一句"),
		assistantRow(id, ws, "2026-12-01T10:00:05Z", "第二句回答"),
		userRow(id, ws, "2026-12-01T10:01:00Z", "第三句"),
		assistantRow(id, ws, "2026-12-01T10:01:05Z", "第四句回答"),
	)
	writeTranscriptFile(t, projects, "-other", otherID,
		userRow(otherID, other, "2026-12-01T10:00:00Z", "别的目录"),
	)
	s, err := New(Options{ProjectsDir: projects, CacheDir: t.TempDir(), Workspace: ws, Conversations: conv})
	if err != nil {
		t.Fatal(err)
	}
	res, err := s.Read(id, 2, true, 3)
	if err != nil {
		t.Fatal(err)
	}
	if res.Title != "测试会话" {
		t.Fatalf("title = %q", res.Title)
	}
	if len(res.Messages) != 3 || res.Messages[0].Line != 1 || res.Messages[2].Line != 3 {
		t.Fatalf("around line 2 = %+v", res.Messages)
	}
	if res.Messages[1].Text != "第二句回答" {
		t.Fatalf("消息正文 = %q", res.Messages[1].Text)
	}
	tail, err := s.Read(id, 0, false, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(tail.Messages) != 2 || tail.Messages[0].Text != "第三句" || tail.Messages[1].Text != "第四句回答" {
		t.Fatalf("tail = %+v", tail.Messages)
	}
	if _, err := s.Read(otherID, 0, false, 3); err == nil || !strings.Contains(err.Error(), "当前工作区") {
		t.Fatalf("跨工作区读取应拒绝: %v", err)
	}
}

func TestCacheFilesStayUnderCacheDir(t *testing.T) {
	projects := t.TempDir()
	ws := t.TempDir()
	cacheDir := filepath.Join(t.TempDir(), "session-search")
	id := "99999999-9999-9999-9999-999999999999"
	writeTranscriptFile(t, projects, "-ws", id,
		userRow(id, ws, time.Now().Format(time.RFC3339), "缓存目录检查"),
	)
	s, err := New(Options{ProjectsDir: projects, CacheDir: cacheDir, Workspace: ws})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Search("缓存目录", "", 0); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(cacheDir)
	if err != nil || len(entries) != 1 || !strings.HasSuffix(entries[0].Name(), ".bin") {
		t.Fatalf("cache entries = %v err=%v", entries, err)
	}
}
