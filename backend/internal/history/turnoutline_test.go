package history

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 轮清单必须覆盖**整份**转录，并且带每轮的工具 / 子代理计数。
//
// 回归用例（用户截图）：轨迹显示「共 15 轮」，但窗口只有尾部 8 轮——前面几轮在
// 列表里根本不存在；窗口第一轮还是半截的，于是写「（这一轮没有用户输入）」+ 一堆
// +0ms。整份轮清单（对齐 DSH 的 turnOutline）是唯一能回答这些的地方。
func TestTurnOutlineCoversWholeFileWithCounts(t *testing.T) {
	dir, sid := writeTranscript(t, []string{
		userLine("第一问", "2026-03-01T10:00:00Z"),
		assistantToolLine("msg-1", "2026-03-01T10:00:01Z", "Agent"),
		assistantToolLine("msg-2", "2026-03-01T10:00:02Z", "Bash"),
		assistantToolLine("msg-3", "2026-03-01T10:00:03Z", "Bash"),
		userLine("第二问", "2026-03-01T10:01:00Z"),
		assistantToolLine("msg-4", "2026-03-01T10:01:01Z", "Read"),
		userLine("第三问", "2026-03-01T10:02:00Z"),
		assistantToolLine("msg-5", "2026-03-01T10:02:01Z", "Agent"),
	})

	// 只要最后 1 轮。
	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Turns) != 3 {
		t.Fatalf("轮清单应覆盖整份（3 轮），得到 %d", len(tr.Turns))
	}
	if tr.Turns[0].Tools != 3 || tr.Turns[0].Subagents != 1 {
		t.Fatalf("第一轮计数 = tools %d / subagents %d，want 3 / 1", tr.Turns[0].Tools, tr.Turns[0].Subagents)
	}
	if tr.Turns[1].Tools != 1 || tr.Turns[1].Subagents != 0 {
		t.Fatalf("第二轮计数 = tools %d / subagents %d，want 1 / 0", tr.Turns[1].Tools, tr.Turns[1].Subagents)
	}
	if tr.Turns[2].Tools != 1 || tr.Turns[2].Subagents != 1 {
		t.Fatalf("第三轮计数 = tools %d / subagents %d，want 1 / 1", tr.Turns[2].Tools, tr.Turns[2].Subagents)
	}
	// 窗口确实只有最后那一轮。
	if !tr.MoreBefore {
		t.Fatal("PageTurns=1 时应当还有更早的内容")
	}
}

// `<task-notification>` 不能把整段 XML 当提问预览。
//
// 回归用例：后台任务结束时 CLI 会写一条普通 user 行。以前 `setPrompt` 直接取原文，
// 于是轨迹与悬停卡片里出现一整段 XML（用户截图报过：
// `<task-notification> <task-id>a9de4b09…`）。
//
// 现在的处理是**两层**：`isTurnStartRow` 不把任务通知当轮首（它不是人说的话），
// 而万一它落在轮首（比如文件开头），`turnPromptOf` 走 `userRowText` 也会把它过滤成空。
func TestTurnOutlineSkipsTaskNotificationPrompt(t *testing.T) {
	notif := `<task-notification>
<task-id>a9de4b09c75e833fd</task-id>
<status>completed</status>
<summary>Agent "审查" finished</summary>
</task-notification>`
	dir, sid := writeTranscript(t, []string{
		userLine("真正的问题", "2026-03-01T10:00:00Z"),
		userLine(notif, "2026-03-01T10:01:00Z"),
	})

	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	// 任务通知不新开一轮：它并进当前回合（与前端「实时不造刷新后消失的轮」同一口径）。
	if len(tr.Turns) != 1 {
		t.Fatalf("任务通知不该开新轮，得到 %d 轮", len(tr.Turns))
	}
	if tr.Turns[0].Prompt != "真正的问题" {
		t.Fatalf("提问预览被任务通知污染了: %q", tr.Turns[0].Prompt)
	}
	for _, turn := range tr.Turns {
		if strings.Contains(turn.Prompt, "task-notification") {
			t.Fatalf("轮清单里不该出现任务通知 XML: %q", turn.Prompt)
		}
	}
}

// 启动失败的 Agent 调用也必须进 subagents（它没有转录目录，只能从主转录补）。
//
// 回归用例（用户截图「子代理列表还是会缺东西」）：并发子代理打满上限时 CLI 直接回
// is_error，那次调用没有 agentId、没有 subagents/ 目录，按目录枚举永远找不到；
// 分页又常把它翻出窗口——两头都够不着，列表就少一条。
func TestSubagentsIncludeFailedAgentCalls(t *testing.T) {
	dir, sid := writeTranscript(t, []string{
		userLine("第一问", "2026-03-01T10:00:00Z"),
		assistantToolLine("msg-1", "2026-03-01T10:00:01Z", "Agent"),
	})

	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	var failed *SubagentState
	for i := range tr.Subagents {
		if tr.Subagents[i].Failed {
			failed = &tr.Subagents[i]
		}
	}
	if failed == nil {
		t.Fatalf("启动失败的 Agent 调用应出现在 subagents 里: %+v", tr.Subagents)
	}
	if failed.ToolUseID == "" {
		t.Fatal("失败条目必须带 tool_use_id（前端靠它认领卡片）")
	}
	if failed.AgentID != "" {
		t.Fatalf("失败条目不该有 agent_id（CLI 没给）: %q", failed.AgentID)
	}
	if !failed.AgentCall {
		t.Fatal("应标记 agent_call")
	}
}

// 有转录目录的那条不能被「主转录里的同名调用」覆盖成 failed。
func TestMergeAgentCallsKeepsRealState(t *testing.T) {
	states := []SubagentState{{AgentID: "a1", ToolUseID: "t1", Description: "真的"}}
	got := mergeAgentCalls(states, []agentCallRef{{toolUseID: "t1", description: "主转录里的"}})
	if len(got) != 1 {
		t.Fatalf("不该新增条目: %+v", got)
	}
	if got[0].Failed || got[0].AgentID != "a1" || got[0].Description != "真的" {
		t.Fatalf("已有转录的那条被改坏了: %+v", got[0])
	}
}

// 测试辅助：写一份转录并返回 (projectsDir, sessionID)。
func writeTranscript(t *testing.T, lines []string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	const proj = "proj"
	const sid = "11111111-2222-4333-8444-555555555555"
	if err := os.MkdirAll(filepath.Join(dir, proj), 0o700); err != nil {
		t.Fatal(err)
	}
	body := strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(dir, proj, sid+".jsonl"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, sid
}

func userLine(text, ts string) string {
	return `{"type":"user","uuid":"u-` + ts + `","timestamp":"` + ts + `","message":{"role":"user","content":[{"type":"text","text":"` + text + `"}]}}`
}

func assistantToolLine(msgID, ts, tool string) string {
	return `{"type":"assistant","uuid":"a-` + msgID + `","timestamp":"` + ts + `","message":{"id":"` + msgID + `","role":"assistant","content":[{"type":"tool_use","id":"tu-` + msgID + `","name":"` + tool + `","input":{}}]}}`
}
