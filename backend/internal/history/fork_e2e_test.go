package history

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 这条用例真的起一个 claude 进程验证「分叉后历史立刻可读、之后能继续追加」。
//
// 为什么要它：`--fork-session` 那个坑（分叉会话发第一条 user 消息之前不写转录）
// 只有在真 CLI 上才暴露，单测里 fakeMgr + 自己造文件是看不出差别的。没有设置
// `CCWEB_TEST_CLAUDE_BIN` 时跳过——开发机上不带托管二进制时不该因此变红。
//
//	CCWEB_TEST_CLAUDE_BIN=/path/to/claude go test ./internal/history -run E2E
func TestForkCloneThenResumeE2E(t *testing.T) {
	bin := os.Getenv("CCWEB_TEST_CLAUDE_BIN")
	if bin == "" {
		t.Skip("未设置 CCWEB_TEST_CLAUDE_BIN，跳过真 CLI 分叉用例")
	}
	home := t.TempDir()
	root := filepath.Join(home, ".claude", "projects")
	proj := filepath.Join(root, "-tmp-fork-e2e")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	oldID := "11111111-2222-4333-8444-aaaaaaaaaaaa"
	newID := "99999999-8888-4777-8666-aaaaaaaaaaaa"
	lines := []string{
		`{"type":"user","sessionId":"` + oldID + `","cwd":"/tmp","timestamp":"2026-12-04T10:00:00Z","message":{"role":"user","content":"E2E-OLD-QUESTION"}}`,
		`{"type":"assistant","sessionId":"` + oldID + `","cwd":"/tmp","timestamp":"2026-12-04T10:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"E2E-OLD-ANSWER"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1) 我们自己的复制：完成后**立刻**能回放（这就是修掉的那个 bug）。
	if _, err := CloneTranscript(root, oldID, newID, 0); err != nil {
		t.Fatalf("CloneTranscript: %v", err)
	}
	tr, err := LoadTranscript(root, newID)
	if err != nil {
		t.Fatalf("复制后立刻回放失败: %v", err)
	}
	if len(tr.Lines) != 2 {
		t.Fatalf("回放行数 = %d，期望 2", len(tr.Lines))
	}

	// 2) 用普通 `--resume 新id` 起进程，确认 CLI 接受这份复制出来的转录
	//    并往同一个文件里追加（不是另起一份、也不是报 No conversation found）。
	cmd := exec.Command(bin,
		"--resume", newID,
		"--input-format", "stream-json", "--output-format", "stream-json",
		"--verbose", "--permission-prompt-tool", "stdio")
	cmd.Dir = "/tmp"
	cmd.Env = append(os.Environ(), "HOME="+home)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("起进程: %v", err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}()

	// 只发 initialize（与网关一致），然后发一条 user 消息让 CLI 真正落盘。
	_, _ = stdin.Write([]byte(`{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}` + "\n"))
	time.Sleep(2 * time.Second)
	_, _ = stdin.Write([]byte(`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"E2E-NEW-QUESTION"}]}}` + "\n"))

	path := filepath.Join(proj, newID+".jsonl")
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil && strings.Contains(string(data), "E2E-NEW-QUESTION") {
			// 旧历史必须还在：CLI 是**追加**，不是覆盖。
			if !strings.Contains(string(data), "E2E-OLD-QUESTION") {
				t.Fatal("追加之后旧历史丢了")
			}
			// 行内 sessionId 不能残留旧 id。
			if strings.Contains(string(data), oldID) {
				t.Fatal("转录里还留着旧会话 id")
			}
			var last map[string]any
			for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
				var rec map[string]any
				if json.Unmarshal([]byte(line), &rec) == nil {
					last = rec
				}
			}
			if last != nil {
				if sid, _ := last["sessionId"].(string); sid != "" && sid != newID {
					t.Fatalf("最后一行的 sessionId = %q，期望 %q", sid, newID)
				}
			}
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("30 秒内没看到新消息落盘")
}
