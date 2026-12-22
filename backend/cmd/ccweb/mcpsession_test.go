package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/conversation"
)

func setupSessionSearchEnv(t *testing.T, currentID string) (string, string) {
	t.Helper()
	dataDir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dataDir)
	t.Setenv("CCWEB_CLAUDE_HOME", "")
	t.Setenv("CCWEB_HOME", "")
	t.Setenv("CCWEB_CONVERSATIONS_FILE", filepath.Join(dataDir, "conversations.json"))
	t.Setenv("CCWEB_BOTS_FILE", filepath.Join(dataDir, "bots.json"))
	t.Setenv("CCWEB_SCHEDULES_FILE", filepath.Join(dataDir, "schedules.json"))
	t.Setenv(envConversationID, currentID)
	ws := t.TempDir()
	t.Setenv(envSessionCWD, ws)
	return filepath.Join(dataDir, "claude", ".claude", "projects"), ws
}

func writeSessionTranscript(t *testing.T, projects, project, id string, rows ...string) {
	t.Helper()
	dir := filepath.Join(projects, project)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(rows, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestMCPCcwebSessionSearchAndRead(t *testing.T) {
	const currentID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
	projects, ws := setupSessionSearchEnv(t, currentID)
	other := t.TempDir()
	const pastID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
	const otherID = "cccccccc-cccc-cccc-cccc-cccccccccccc"

	conv, err := conversation.Open(os.Getenv("CCWEB_CONVERSATIONS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: pastID, Cwd: ws, Title: "连接池修复"}); err != nil {
		t.Fatal(err)
	}

	writeSessionTranscript(t, projects, "-ws", pastID,
		`{"type":"user","sessionId":"`+pastID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":[{"type":"text","text":"上周我们是怎么修好连接池泄漏的？"}]}}`,
		`{"type":"assistant","sessionId":"`+pastID+`","cwd":"`+ws+`","timestamp":"2026-12-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"text","text":"在 finally 块中释放连接，修复了连接池泄漏。"}]}}`,
	)
	writeSessionTranscript(t, projects, "-ws", currentID,
		`{"type":"user","sessionId":"`+currentID+`","cwd":"`+ws+`","timestamp":"2026-12-01T11:00:00Z","message":{"role":"user","content":[{"type":"text","text":"当前对话里的连接池"}]}}`,
	)
	writeSessionTranscript(t, projects, "-other", otherID,
		`{"type":"user","sessionId":"`+otherID+`","cwd":"`+other+`","timestamp":"2026-12-01T12:00:00Z","message":{"role":"user","content":[{"type":"text","text":"别的工作区的连接池"}]}}`,
	)

	text, isErr := callCcwebMCP(t, "session_search", map[string]any{"query": "连接池"})
	if isErr {
		t.Fatalf("session_search 失败: %s", text)
	}
	if !strings.Contains(text, pastID) || !strings.Contains(text, "连接池修复") || !strings.Contains(text, "连接池泄漏") {
		t.Fatalf("搜索结果不对: %s", text)
	}
	if strings.Contains(text, currentID) || strings.Contains(text, otherID) {
		t.Fatalf("搜索结果混入了当前/其他工作区会话: %s", text)
	}

	read, isErr := callCcwebMCP(t, "session_read", map[string]any{"session_id": pastID, "line": 2, "limit": 2})
	if isErr {
		t.Fatalf("session_read 失败: %s", read)
	}
	if !strings.Contains(read, "finally 块") || !strings.Contains(read, pastID) {
		t.Fatalf("读取结果不对: %s", read)
	}

	if _, isErr := callCcwebMCP(t, "session_read", map[string]any{"session_id": otherID}); !isErr {
		t.Fatal("跨工作区 session_read 应当失败")
	}
	if _, isErr := callCcwebMCP(t, "session_search", map[string]any{"query": " "}); !isErr {
		t.Fatal("空 query 应当报错")
	}
}
