package history

import (
	"path/filepath"
	"testing"
)

// 启动预热：扫描由后端自己在启动时发起，第一个列表请求只是**搭车等待**，
// 不再自己发起第二次。
func TestWarmSummaryCacheServesFirstListWithoutRescan(t *testing.T) {
	root := t.TempDir()
	for _, id := range []string{"s1", "s2", "s3"} {
		writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
			`{"type":"user","sessionId":"`+id+`","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"问题 `+id+`"}}`)
	}
	useSummaryCacheFile(t)
	resetSummaryMemoryForTest()

	_, before := summaryStats()
	WarmSummaryCache(root)

	// 这次调用会 join 预热那次扫描（或直接命中已完成的缓存），两种时序下
	// 实际扫描次数都应当只有 3 次。
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	_, after := summaryStats()
	if after-before != 3 {
		t.Fatalf("预热 + 首个请求应只扫 3 份（每份一次），实扫 %d", after-before)
	}
	if len(got) != 3 {
		t.Fatalf("应返回 3 条，得到 %d", len(got))
	}

	// 再调一次：全部命中内存/磁盘缓存，不该再扫。
	if delta := scanDelta(t, func() {
		if _, err := List(root); err != nil {
			t.Fatalf("List: %v", err)
		}
	}); delta != 0 {
		t.Fatalf("第二次不应重扫，实扫 %d", delta)
	}
}

// 同一目录同一时刻只有一次扫描：后到的调用方等它，而不是并行再扫一遍。
// 这条直接测机制本身，不依赖 goroutine 调度。
func TestBeginListSharesInflightCall(t *testing.T) {
	dir := t.TempDir()
	c1, owner1 := beginList(dir)
	if !owner1 {
		t.Fatal("第一次登记应当是 owner")
	}
	c2, owner2 := beginList(dir)
	if owner2 {
		t.Fatal("同一目录已有在跑的扫描，第二个调用方不该是 owner")
	}
	if c1 != c2 {
		t.Fatal("等待方应拿到同一次在跑的扫描")
	}

	finishList(dir, c1, []Session{{ID: "shared"}}, nil)
	<-c2.done
	if len(c2.out) != 1 || c2.out[0].ID != "shared" {
		t.Fatalf("等待方应拿到同一次扫描的结果：%+v", c2.out)
	}

	// 这一次结束后，下一次登记应当重新成为 owner。
	if _, owner3 := beginList(dir); !owner3 {
		t.Fatal("上一次扫描结束后，新的调用方应当成为 owner")
	}
}
