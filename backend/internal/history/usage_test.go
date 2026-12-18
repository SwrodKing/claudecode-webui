package history

import (
	"os"
	"path/filepath"
	"testing"
)

// 会话累计用量必须覆盖**整份**转录，与回放窗口无关。
//
// 回归用例（用户实测报告）：回放是分页的（默认最近 8 轮），前端拿这一页算会话总量
// 得到的是零头——一条真实对话整份 105.3M、8 轮窗口 30.6M，界面上显示的累计因此
// 掉了三分之二。对齐 DSH 的 sessionStats 投影：整份统计由 host 算好整值下发。
func TestTranscriptUsageCoversWholeFile(t *testing.T) {
	dir := t.TempDir()
	proj := "proj"
	sid := "11111111-2222-4333-8444-555555555555"
	if err := os.MkdirAll(filepath.Join(dir, proj), 0o700); err != nil {
		t.Fatal(err)
	}
	// 造 3 轮，每轮一条 assistant。同一条 message 写两行（CLI 的真实形态），
	// 必须按 message.id 去重——否则总量翻倍。
	lines := ""
	for turn := 0; turn < 3; turn++ {
		lines += `{"type":"user","uuid":"u` + itoa(turn) + `","timestamp":"2026-03-01T10:0` + itoa(turn) + `:00Z","message":{"role":"user","content":[{"type":"text","text":"问题` + itoa(turn) + `"}]}}` + "\n"
		usage := `{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":5}`
		lines += `{"type":"assistant","uuid":"a` + itoa(turn) + `x","timestamp":"2026-03-01T10:0` + itoa(turn) + `:01Z","message":{"id":"msg-` + itoa(turn) + `","role":"assistant","content":[{"type":"text","text":"答"}] ,"usage":` + usage + `}}` + "\n"
		// 同一条消息的第二个内容块行：usage 逐字相同，不能再累加一遍。
		lines += `{"type":"assistant","uuid":"a` + itoa(turn) + `y","timestamp":"2026-03-01T10:0` + itoa(turn) + `:02Z","message":{"id":"msg-` + itoa(turn) + `","role":"assistant","content":[{"type":"tool_use","id":"t` + itoa(turn) + `","name":"Read","input":{}}],"usage":` + usage + `}}` + "\n"
	}
	path := filepath.Join(dir, proj, sid+".jsonl")
	if err := os.WriteFile(path, []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}

	// 只回 1 轮：窗口很小，但 usage 必须是整份的。
	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if tr.Usage == nil {
		t.Fatal("没有下发整份用量")
	}
	// 3 轮 × (100 + 900) 输入、3 × 5 输出。
	if got, want := tr.Usage.SessionInputTokens, int64(3*1000); got != want {
		t.Fatalf("InputTokens = %d，want %d（整份 3 轮，不是窗口里的那 1 轮）", got, want)
	}
	if got, want := tr.Usage.SessionOutputTokens, int64(3*5); got != want {
		t.Fatalf("OutputTokens = %d，want %d", got, want)
	}
	// 窗口确实被裁了：证明上面那个数是整份、不是「刚好只有一轮」。
	if !tr.MoreBefore {
		t.Fatal("PageTurns=1 时应当还有更早的内容（窗口被裁过）")
	}
}

// 一次请求都没有时不下发 usage（不是给 0）：前端据此走「不显示累计」的老路。
func TestTranscriptUsageOmittedWhenEmpty(t *testing.T) {
	dir := t.TempDir()
	proj := "proj"
	sid := "11111111-2222-4333-8444-555555555555"
	if err := os.MkdirAll(filepath.Join(dir, proj), 0o700); err != nil {
		t.Fatal(err)
	}
	line := `{"type":"user","uuid":"u1","timestamp":"2026-03-01T10:00:00Z","message":{"role":"user","content":[{"type":"text","text":"只有提问"}]}}`
	if err := os.WriteFile(filepath.Join(dir, proj, sid+".jsonl"), []byte(line+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if tr.Usage != nil {
		t.Fatalf("没有 assistant 行时不该下发 usage: %+v", tr.Usage)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

// 压缩边界（系统行）在转录里也会落盘：压完到下一次请求之间，上下文占用按
// post_tokens 报，明细与命中率摘掉；后面的请求再覆盖回来。
func TestTranscriptUsageFollowsCompactBoundary(t *testing.T) {
	dir := t.TempDir()
	proj := "proj"
	sid := "11111111-2222-4333-8444-555555555555"
	if err := os.MkdirAll(filepath.Join(dir, proj), 0o700); err != nil {
		t.Fatal(err)
	}
	lines := `{"type":"user","uuid":"u1","timestamp":"2026-03-01T10:00:00Z","message":{"role":"user","content":[{"type":"text","text":"问题"}]}}` + "\n" +
		`{"type":"assistant","uuid":"a1","timestamp":"2026-03-01T10:00:01Z","message":{"id":"msg-1","role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":5}}}` + "\n" +
		`{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto","preTokens":1000,"postTokens":120}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, proj, sid+".jsonl"), []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := LoadTranscriptPage(dir, sid, ScanOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tr.Usage == nil || tr.Usage.ContextTokens != 120 || tr.Usage.CacheReadTokens != 0 || tr.Usage.CacheHitRate != nil {
		t.Fatalf("compact 后的投影 = %+v", tr.Usage)
	}
	if tr.Usage.SessionInputTokens != 1000 || tr.Usage.SessionOutputTokens != 5 {
		t.Fatalf("compact 不该改会话累计: %+v", tr.Usage)
	}
}
