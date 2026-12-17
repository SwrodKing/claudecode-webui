package usagestat

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func toolEventAt(t *testing.T, dir string, ev ToolEvent) {
	t.Helper()
	if err := AppendToolEvent(dir, ev); err != nil {
		t.Fatalf("AppendToolEvent: %v", err)
	}
}

func TestToolUsageAppendAndQuery(t *testing.T) {
	dir := t.TempDir()
	ts := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)
	toolEventAt(t, dir, ToolEvent{
		TS: ts, Tool: "web_search", Source: "deepseek", Endpoint: "official", Calls: 1, ConversationID: "c1",
	})
	toolEventAt(t, dir, ToolEvent{
		TS: ts.Add(time.Minute), Tool: "web_search", Source: "deepseek", Endpoint: "official", Calls: 1,
	})
	toolEventAt(t, dir, ToolEvent{
		TS: ts.Add(time.Hour), Tool: "web_search", Source: "free",
	})
	// 不带 Calls / TotalTokens：Append 应补 Calls=1 与 total=in+out。
	toolEventAt(t, dir, ToolEvent{
		TS: ts.Add(2 * time.Hour), Tool: "generate_image", Source: "provider", Provider: "网关", Model: "img-1",
		Images: 1, InputTokens: 10, OutputTokens: 20, UsageReported: true,
	})
	// 区间外：不应计入。
	toolEventAt(t, dir, ToolEvent{
		TS: ts.AddDate(0, 1, 1), Tool: "web_search", Source: "free", Calls: 1,
	})

	// 一行坏数据不能让整个查询失败。
	f, err := os.OpenFile(filepath.Join(dir, "tools-202603.jsonl"), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("{bad json\n")
	_ = f.Close()

	out := QueryToolUsage(dir, RangeOptions{From: ts, To: ts.Add(3 * time.Hour)})
	if out.Calls != 4 || out.Images != 1 {
		t.Fatalf("总览不对: calls=%d images=%d", out.Calls, out.Images)
	}
	if out.TotalTokens != 30 || out.InputTokens != 10 || out.OutputTokens != 20 || out.UsageCalls != 1 {
		t.Fatalf("token 合计不对: %+v", out)
	}
	if len(out.Groups) != 3 {
		t.Fatalf("分组数 = %d, want 3: %+v", len(out.Groups), out.Groups)
	}
	// 按 tool/source/endpoint 排序：generate_image → web_search(deepseek) → web_search(free)。
	if out.Groups[0].Tool != "generate_image" || out.Groups[0].Model != "img-1" ||
		out.Groups[0].Provider != "网关" || out.Groups[0].Calls != 1 || out.Groups[0].TotalTokens != 30 {
		t.Fatalf("生图分组不对: %+v", out.Groups[0])
	}
	if g := out.Groups[1]; g.Tool != "web_search" || g.Source != "deepseek" || g.Endpoint != "official" ||
		g.Calls != 2 || g.UsageCalls != 0 || g.TotalTokens != 0 {
		t.Fatalf("DeepSeek 搜索分组不对: %+v", g)
	}
	if g := out.Groups[2]; g.Tool != "web_search" || g.Source != "free" || g.Calls != 1 {
		t.Fatalf("免费搜索分组不对: %+v", g)
	}
}

func TestToolUsageRangeAndMissingDir(t *testing.T) {
	dir := t.TempDir()
	ts := time.Date(2026, 3, 10, 10, 0, 0, 0, time.UTC)
	toolEventAt(t, dir, ToolEvent{TS: ts, Tool: "web_fetch", Source: "direct"})
	toolEventAt(t, dir, ToolEvent{TS: ts.AddDate(0, 0, 10), Tool: "web_fetch", Source: "direct"})

	// 只取前半段。
	out := QueryToolUsage(dir, RangeOptions{
		From: ts.Add(-time.Minute),
		To:   ts.Add(5 * time.Minute),
	})
	if out.Calls != 1 || len(out.Groups) != 1 {
		t.Fatalf("区间裁剪不对: %+v", out)
	}
	// 目录 / 月份文件都不存在时返回空，不报错。
	empty := QueryToolUsage(filepath.Join(t.TempDir(), "nope"), RangeOptions{
		From: ts, To: ts.Add(time.Hour),
	})
	if empty.Calls != 0 || len(empty.Groups) != 0 {
		t.Fatalf("空目录应返回空: %+v", empty)
	}
	// 倒置区间返回空。
	if got := QueryToolUsage(dir, RangeOptions{From: ts, To: ts.Add(-time.Hour)}); got.Calls != 0 {
		t.Fatalf("倒置区间应返回空: %+v", got)
	}
}

func TestAppendToolEventValidation(t *testing.T) {
	if err := AppendToolEvent("", ToolEvent{Tool: "web_search"}); err == nil {
		t.Fatal("空目录应报错")
	}
	if err := AppendToolEvent(t.TempDir(), ToolEvent{}); err == nil {
		t.Fatal("空工具名应报错")
	}
}
