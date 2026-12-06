package history

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 摘要缓存落盘：进程重启之后不该再把每份转录重扫一遍。
//
// 这条直接对应「冷启动后第一台设备打开前端要等十几秒」：`GET /api/conversations`
// 会走 `history.List`，而旧实现的摘要缓存只在内存里，重启即失效。40 份 × 20000 行
// 实测 8.5s，全部花在这条请求上。

// resetSummaryMemoryForTest 模拟一次进程重启：内存缓存清空、磁盘缓存标记为未读。
// 磁盘上的路径保留（那就是「上次进程留下的文件」）。
func resetSummaryMemoryForTest() {
	summaryCache.mu.Lock()
	summaryCache.m = map[string]summaryEntry{}
	summaryCache.dirty = false
	summaryCache.mu.Unlock()

	summaryDisk.mu.Lock()
	summaryDisk.loaded = false
	// 进程重启后 lastWrite 是零值：第一次回写不该被合并窗口挡掉。
	summaryDisk.lastWrite = time.Time{}
	summaryDisk.mu.Unlock()
}

// useSummaryCacheFile 给一个测试开缓存文件，并在结束时关掉（别影响同包其它用例）。
func useSummaryCacheFile(t *testing.T) string {
	t.Helper()
	// 这些用例关心的是「有没有写出去」，不是合并窗口：关掉节流，避免同一秒内的
	// 第二次 List 被挡住。合并窗口本身另有专门用例。
	prevInterval := summaryFlushMinInterval
	summaryFlushMinInterval = 0
	path := filepath.Join(t.TempDir(), "history-summaries.json")
	SetSummaryCacheFile(path)
	t.Cleanup(func() {
		summaryFlushMinInterval = prevInterval
		SetSummaryCacheFile("")
		summaryCache.mu.Lock()
		summaryCache.m = map[string]summaryEntry{}
		summaryCache.dirty = false
		summaryCache.mu.Unlock()
	})
	return path
}

func scanDelta(t *testing.T, fn func()) int {
	t.Helper()
	_, before := summaryStats()
	fn()
	_, after := summaryStats()
	return after - before
}

func TestSummaryCacheSurvivesRestart(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p", "s1.jsonl"),
		`{"type":"user","cwd":"/w1","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
	writeJSONL(t, filepath.Join(root, "p", "s2.jsonl"),
		`{"type":"user","cwd":"/w2","sessionId":"s2","timestamp":"2026-01-02T00:00:00Z","message":{"role":"user","content":"第二句"}}`)
	cachePath := useSummaryCacheFile(t)

	var first []Session
	if delta := scanDelta(t, func() {
		var err error
		first, err = List(root)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
	}); delta != 2 {
		t.Fatalf("首次应扫 2 份，实扫 %d", delta)
	}
	if len(first) != 2 {
		t.Fatalf("首次应返回 2 条，得到 %d", len(first))
	}
	if info, err := os.Stat(cachePath); err != nil || info.Size() == 0 {
		t.Fatalf("应写出缓存文件：err=%v", err)
	}

	// 模拟重启：进程内存全丢，只剩磁盘那份。
	resetSummaryMemoryForTest()
	var second []Session
	if delta := scanDelta(t, func() {
		var err error
		second, err = List(root)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
	}); delta != 0 {
		t.Fatalf("重启后不该重扫，实扫 %d 份", delta)
	}
	if len(second) != 2 || second[0] != first[0] || second[1] != first[1] {
		t.Fatalf("重启后应复用落盘摘要：%+v vs %+v", second, first)
	}
}

// 重启之后文件又追加了内容：只重扫这一份，其余照旧命中。
func TestSummaryCacheRescansOnlyChangedFileAfterRestart(t *testing.T) {
	root := t.TempDir()
	p1 := filepath.Join(root, "p", "s1.jsonl")
	p2 := filepath.Join(root, "p", "s2.jsonl")
	writeJSONL(t, p1, `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
	writeJSONL(t, p2, `{"type":"user","sessionId":"s2","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"另一条"}}`)
	useSummaryCacheFile(t)
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}

	resetSummaryMemoryForTest()
	f, err := os.OpenFile(p1, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := f.WriteString(`{"type":"assistant","timestamp":"2026-03-03T00:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"新回答"}]}}` + "\n"); err != nil {
		t.Fatalf("append: %v", err)
	}
	f.Close()

	var got []Session
	if delta := scanDelta(t, func() {
		got, err = List(root)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
	}); delta != 1 {
		t.Fatalf("只有被改的那份需要重扫，实扫 %d", delta)
	}
	for _, s := range got {
		if s.ID == "s1" && s.UpdatedAt.Month() != 3 {
			t.Fatalf("重扫后应带上新时间：%+v", s)
		}
	}
}

// 缓存文件坏掉 / 版本对不上时必须静默退回全量扫描，而不是把列表弄崩。
func TestSummaryCacheFallsBackWhenUnreadable(t *testing.T) {
	cases := map[string]string{
		"corrupt":     "not json at all",
		"old-schema":  `{"schema":0,"entries":{"x":{"size":1}}}`,
		"wrong-types": `{"schema":1,"entries":{"x":{"mod_time":"soon"}}}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeJSONL(t, filepath.Join(root, "p", "s1.jsonl"),
				`{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
			cachePath := useSummaryCacheFile(t)
			if err := os.WriteFile(cachePath, []byte(body), 0o600); err != nil {
				t.Fatalf("write cache: %v", err)
			}

			var got []Session
			delta := scanDelta(t, func() {
				var err error
				got, err = List(root)
				if err != nil {
					t.Fatalf("List: %v", err)
				}
			})
			if delta != 1 {
				t.Fatalf("缓存不可用时必须重扫，实扫 %d", delta)
			}
			if len(got) != 1 || got[0].Title != "第一句" {
				t.Fatalf("应正常返回摘要：%+v", got)
			}
		})
	}
}

// 转录被删掉之后，落盘那份也要跟着清：否则下次重启会把它当成「没变过」。
func TestSummaryCacheDiskPrunedWithFile(t *testing.T) {
	root := t.TempDir()
	p1 := filepath.Join(root, "p", "s1.jsonl")
	p2 := filepath.Join(root, "p", "s2.jsonl")
	writeJSONL(t, p1, `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
	writeJSONL(t, p2, `{"type":"user","sessionId":"s2","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第二句"}}`)
	cachePath := useSummaryCacheFile(t)
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	if err := os.Remove(p2); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}

	data, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read cache: %v", err)
	}
	var file diskSummaryFile
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatalf("解码缓存: %v", err)
	}
	if _, ok := file.Entries[p2]; ok {
		t.Fatalf("已删除的转录不该留在缓存里：%v", p2)
	}
	if _, ok := file.Entries[p1]; !ok {
		t.Fatalf("还在的转录应保留：%v", p1)
	}
}

// 密集改动合并成一次写：间隔内的第二次「有变化」不落盘，dirty 留着等下一次。
// 这条防的是批量删除 / 连续新建时把同一份文件反复整份重写。
func TestFlushCoalescesWithinInterval(t *testing.T) {
	root := t.TempDir()
	p1 := filepath.Join(root, "p", "s1.jsonl")
	writeJSONL(t, p1, `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
	cachePath := useSummaryCacheFile(t)

	// 打开一个足够长的合并窗口：第一次写（lastWrite 为零）仍然落盘。
	prev := summaryFlushMinInterval
	summaryFlushMinInterval = time.Hour
	defer func() { summaryFlushMinInterval = prev }()

	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	first, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("stat cache: %v", err)
	}

	// 追加一行 → 重扫 → dirty，但落在合并窗口内，不该重写。
	f, err := os.OpenFile(p1, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := f.WriteString(`{"type":"assistant","timestamp":"2026-02-02T00:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"回答"}]}}` + "\n"); err != nil {
		t.Fatalf("append: %v", err)
	}
	f.Close()
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	second, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("stat cache: %v", err)
	}
	if !second.ModTime().Equal(first.ModTime()) || second.Size() != first.Size() {
		t.Fatalf("合并窗口内不该重写：%v/%d → %v/%d", first.ModTime(), first.Size(), second.ModTime(), second.Size())
	}

	// 窗口关掉后的下一次 List 把攒着的改动补写出去。
	time.Sleep(5 * time.Millisecond)
	summaryFlushMinInterval = 0
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	third, err := os.Stat(cachePath)
	if err != nil {
		t.Fatalf("stat cache: %v", err)
	}
	if third.ModTime().Equal(second.ModTime()) {
		t.Fatal("窗口结束后应把 dirty 的那份补写出去")
	}
}
