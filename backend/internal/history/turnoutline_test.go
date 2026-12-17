package history

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	got := mergeAgentCalls(states, []agentCallRef{{toolUseID: "t1", description: "主转录里的", startedAt: 123}}, nil)
	if len(got) != 1 {
		t.Fatalf("不该新增条目: %+v", got)
	}
	if got[0].Failed || got[0].AgentID != "a1" || got[0].Description != "真的" {
		t.Fatalf("已有转录的那条被改坏了: %+v", got[0])
	}
	// 发起时刻仍然要补：它只写在主转录那条 tool_use 上。
	if got[0].StartedAt != 123 {
		t.Fatalf("应补上发起时刻: %+v", got[0])
	}
}

// 结论（`<task-notification>`）必须随转录下发，且与分页无关。
//
// 回归用例（用户截图「三个已完成的子代理状态灯不是绿的」）：成败只写在
// `<task-notification>` 那条 user 行里，而它落在哪一页是随机的。翻出窗口之后前端
// 只剩 `finished`（收尾 ≠ 成功），于是三个跑完的子代理全显示成「已停止」。
func TestSubagentOutcomeSurvivesPagination(t *testing.T) {
	const ts = "2026-03-01T10:00:"
	lines := []string{
		userLine("第一问", ts+"00Z"),
		assistantToolLine("msg-1", ts+"01Z", "Agent"),
		// 通知落在更早的页里（下面用 `Before` 把它挡在窗口外）。
		`{"type":"user","uuid":"u-notif","timestamp":"` + ts + `02Z","message":{"role":"user","content":"<task-notification>\n<task-id>tu-msg-1</task-id>\n<tool-use-id>tu-msg-1</tool-use-id>\n<status>completed</status>\n<summary>Agent \"跑完了\" finished</summary>\n</task-notification>"}}`,
		userLine("第二问", ts+"03Z"),
		userLine("第三问", ts+"04Z"),
		userLine("第四问", ts+"05Z"),
	}
	dir, sid := writeTranscript(t, lines)

	// 只回最后一轮：那条通知（第 3 行）被窗口挡在外面。
	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{Before: 4, PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	for _, l := range tr.Lines {
		if strings.Contains(string(l), "<task-notification>") {
			t.Fatalf("这一页不该包含通知行（前提没成立，测不到要测的东西）")
		}
	}
	var got *SubagentState
	for i := range tr.Subagents {
		if tr.Subagents[i].ToolUseID == "tu-msg-1" {
			got = &tr.Subagents[i]
		}
	}
	if got == nil {
		t.Fatalf("窗口外的 Agent 调用应仍出现在 subagents 里: %+v", tr.Subagents)
	}
	if got.Status != "completed" {
		t.Fatalf("结论必须与分页无关，得到 %q（前端会因此画成「已停止」）", got.Status)
	}
	if got.StartedAt == 0 {
		t.Fatal("应带上发起时刻（否则占位卡的运行时长算成 0 秒）")
	}
}

// `context: fork` 的技能（Skill 工具）由 CLI 跑成真正的子代理：转录落在
// `subagents/agent-<id>.jsonl`，meta.json 却没有 toolUseId / description。
// 必须靠 tool_result 上的 `toolUseResult`（status=forked + agentId）把它对回
// 那张 Skill 卡片——否则刷新之后前端会补出一张「创建子智能体 子代理 已停止」的假卡。
func TestForkedSkillSubagentLinksToSkillCall(t *testing.T) {
	const ts = "2026-03-01T10:00:00Z"
	dir, sid := writeTranscript(t, []string{
		userLine("审查修改", ts),
		`{"type":"assistant","uuid":"a-skill","timestamp":"2026-03-01T10:00:05Z","message":{"id":"msg-skill","role":"assistant","content":[{"type":"tool_use","id":"call_skill","name":"Skill","input":{"skill":"code-review"}}]}}`,
		`{"type":"user","uuid":"u-skill","timestamp":"2026-03-01T10:25:10Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call_skill","content":"Skill \"code-review\" completed (forked execution).\n\nResult:\n[]"}]},"toolUseResult":{"success":true,"commandName":"code-review","status":"forked","agentId":"a386"}}`,
	})
	sub := filepath.Join(dir, "proj", sid, "subagents")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// 与真实 CLI 写出的 meta 一致：没有 toolUseId / description / finished。
	if err := os.WriteFile(filepath.Join(sub, "agent-a386.meta.json"),
		[]byte(`{"agentType":"general-purpose","isBuiltIn":true,"spawnDepth":1,"requestShape":"foreground"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "agent-a386.jsonl"),
		[]byte(`{"type":"assistant","timestamp":"2026-03-01T10:25:09Z","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"[]"}]}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Subagents) != 1 {
		t.Fatalf("应只有一条子代理（不能多出启动失败的假条目）: %+v", tr.Subagents)
	}
	got := tr.Subagents[0]
	if got.AgentID != "a386" || got.ToolUseID != "call_skill" || got.Description != "/code-review" {
		t.Fatalf("身份没有从 Skill 调用补上: %+v", got)
	}
	if got.StartedAt != time.Date(2026, 3, 1, 10, 0, 5, 0, time.UTC).UnixMilli() {
		t.Fatalf("started_at = %d", got.StartedAt)
	}
	if got.Status != "completed" || !got.Finished || got.Failed || !got.AgentCall {
		t.Fatalf("状态应是对齐 live 的 completed: %+v", got)
	}

	// 分页把 Skill 调用所在行裁掉之后，subagents 里仍要带着身份与发起时刻
	// （前端据此补出的占位卡才不会是「已停止 / 00:00」）。
	page, err := LoadTranscriptPage(dir, sid, ScanOptions{Before: 2, PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage(page): %v", err)
	}
	if len(page.Subagents) != 1 || page.Subagents[0].ToolUseID != "call_skill" || page.Subagents[0].StartedAt == 0 {
		t.Fatalf("分页后子代理身份丢了: %+v", page.Subagents)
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
