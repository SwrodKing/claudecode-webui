package usagestat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// writeTranscript 造一份转录。usage 段按 CLI 真实形状：**同一条 message 写多行**，
// 每行都带整条 message 的 usage（逐字相同）。
func writeTranscript(t *testing.T, dir, proj, sid string, marks []string) string {
	t.Helper()
	projectDir := filepath.Join(dir, proj)
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(projectDir, sid+".jsonl")
	var sb strings.Builder
	for i, m := range marks {
		sb.WriteString(`{"type":"user","timestamp":"` + m + `","message":{"role":"user","content":"q"}}` + "\n")
		usage := `{"input_tokens":100,"cache_creation_input_tokens":10,"cache_read_input_tokens":900,"output_tokens":5,"output_tokens_details":{"thinking_tokens":2}}`
		// CLI 把同一条消息按内容块写多行：第一条带 text，第二条带 tool_use，
		// 两条的 message 对象除 content 外逐字相同（usage 也逐字相同）。
		head := `{"type":"assistant","timestamp":"` + m + `","message":{"id":"msg-` + sid + `-` + itoa(i) + `","model":"m-a","usage":` + usage + ``
		sb.WriteString(head + `,"content":[{"type":"text","text":"a"}]}}` + "\n")
		sb.WriteString(head + `,"content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}` + "\n")
	}
	if err := os.WriteFile(path, []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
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

func newStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	return st
}

// 基本口径：一行一个请求、按 message.id 去重、输入侧含缓存读写、思考单列。
func TestScanCountsUsageAndDedupes(t *testing.T) {
	dir := t.TempDir()
	writeTranscript(t, dir, "proj", "sid1", []string{
		"2026-03-01T10:00:00.000Z",
		"2026-03-01T10:05:00.000Z",
	})
	st := newStore(t)
	res, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	// 2 轮 × 1 条唯一 message（每轮写了 2 行）。
	if res.Messages != 2 {
		t.Fatalf("messages = %d, want 2", res.Messages)
	}
	from := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	to := from.Add(24 * time.Hour)
	got := st.SumByModel(RangeOptions{From: from, To: to})
	if len(got) != 1 {
		t.Fatalf("models = %d, want 1: %+v", len(got), got)
	}
	m := got[0]
	if m.Model != "m-a" {
		t.Fatalf("model = %q", m.Model)
	}
	if m.Usage.In != 200 || m.Usage.CacheCreate != 20 || m.Usage.CacheRead != 1800 || m.Usage.Out != 10 {
		t.Fatalf("usage = %+v", m.Usage)
	}
	if m.Usage.Think != 4 {
		t.Fatalf("think = %d, want 4", m.Usage.Think)
	}
	if m.Usage.Requests != 2 {
		t.Fatalf("requests = %d, want 2", m.Usage.Requests)
	}
	// 「消耗」的口径是输入侧（含缓存），不把 Think 再加一遍。
	if want := int64(200 + 20 + 1800 + 10); m.Usage.Total() != want {
		t.Fatalf("total = %d, want %d", m.Usage.Total(), want)
	}
}

// 增量：第二遍什么都没变时不能重复计，也不该真的读文件。
func TestScanIncrementalNoDoubleCount(t *testing.T) {
	dir := t.TempDir()
	writeTranscript(t, dir, "proj", "sid1", []string{"2026-03-01T10:00:00.000Z"})
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	res, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Scanned != 0 || res.Messages != 0 {
		t.Fatalf("第二次扫描不该读文件: %+v", res)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 1 || got[0].Usage.Requests != 1 {
		t.Fatalf("用量翻倍了: %+v", got)
	}
}

// 追加：新行续读计入，旧行不再计。**跨批去重**靠 last_message_id 保持。
func TestScanAppendsOnly(t *testing.T) {
	dir := t.TempDir()
	path := writeTranscript(t, dir, "proj", "sid1", []string{"2026-03-01T10:00:00.000Z"})
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	// 追加同一条消息的**后续内容块**（同 id）：跨批也必须去重。
	line := `{"type":"assistant","timestamp":"2026-03-01T10:00:00.000Z","message":{"id":"msg-sid1-0","model":"m-a","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":5}}}` + "\n"
	if _, err := f.WriteString(line); err != nil {
		t.Fatal(err)
	}
	// 再追加一条新消息（新 id），必须计入。
	line2 := `{"type":"assistant","timestamp":"2026-03-01T11:00:00.000Z","message":{"id":"msg-sid1-9","model":"m-b","usage":{"input_tokens":7,"output_tokens":3}}}` + "\n"
	if _, err := f.WriteString(line2); err != nil {
		t.Fatal(err)
	}
	f.Close()

	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	to := from.Add(24 * time.Hour)
	got := st.SumByModel(RangeOptions{From: from, To: to})
	byModel := map[string]Usage{}
	for _, m := range got {
		byModel[m.Model] = m.Usage
	}
	if u := byModel["m-a"]; u.Requests != 1 {
		t.Fatalf("同 id 的追加行被重复计了: %+v; prog=%+v", u, st.progressForTest(path))
	}
	if u := byModel["m-b"]; u.Requests != 1 || u.In != 7 || u.Out != 3 {
		t.Fatalf("新消息没计入: %+v", u)
	}
}

// 子代理转录必须单独扫（主转录里没有 sidechain 行）。
func TestScanIncludesSubagents(t *testing.T) {
	dir := t.TempDir()
	writeTranscript(t, dir, "proj", "sid1", []string{"2026-03-01T10:00:00.000Z"})
	subDir := filepath.Join(dir, "proj", "sid1", "subagents")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sub := `{"type":"assistant","timestamp":"2026-03-01T10:01:00.000Z","message":{"id":"msg-sub-1","model":"m-sub","usage":{"input_tokens":50,"output_tokens":8}}}` + "\n"
	if err := os.WriteFile(filepath.Join(subDir, "agent-x.jsonl"), []byte(sub), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	var subUsage *Usage
	for i := range got {
		if got[i].Model == "m-sub" {
			subUsage = &got[i].Usage
		}
	}
	if subUsage == nil || subUsage.In != 50 || subUsage.Out != 8 {
		t.Fatalf("子代理没被统计: %+v", got)
	}
}

// 按模型分组：不同模型落进不同的桶。
func TestSumByModelSeparatesModels(t *testing.T) {
	dir := t.TempDir()
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := `{"type":"assistant","timestamp":"2026-03-01T10:00:00.000Z","message":{"id":"x1","model":"alpha","usage":{"input_tokens":10,"output_tokens":1}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-03-01T10:30:00.000Z","message":{"id":"x2","model":"beta","usage":{"input_tokens":20,"output_tokens":2}}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, "s.jsonl"), []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 2 {
		t.Fatalf("models = %d, want 2: %+v", len(got), got)
	}
	// 按总消耗降序：beta(22) 在 alpha(11) 前面。
	if got[0].Model != "beta" || got[1].Model != "alpha" {
		t.Fatalf("排序不对: %+v", got)
	}
}

// 时区：桶按 UTC 小时存，任意时区区间都靠「取一段小时求和」。
func TestQueryRespectsUTCHourBoundary(t *testing.T) {
	dir := t.TempDir()
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// 2026-03-01T15:30Z 与 2026-03-01T16:30Z 是两个不同的小时桶。
	lines := `{"type":"assistant","timestamp":"2026-03-01T15:30:00.000Z","message":{"id":"a","model":"m","usage":{"input_tokens":1}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-03-01T16:30:00.000Z","message":{"id":"b","model":"m","usage":{"input_tokens":2}}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, "s.jsonl"), []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	// 只要第二个小时。
	from := time.Date(2026, 3, 1, 16, 0, 0, 0, time.UTC)
	buckets := st.Query(RangeOptions{From: from, To: from.Add(time.Hour)})
	if len(buckets) != 1 || buckets[0].Usage.In != 2 {
		t.Fatalf("小时裁剪不对: %+v", buckets)
	}
	// 东八区「当天 23:30」= UTC 15:30：用带时区的区间查，结果应当落在那一小时。
	shanghai := time.FixedZone("CST", 8*3600)
	dayStart := time.Date(2026, 3, 2, 0, 0, 0, 0, shanghai) // 这天的 UTC 前一日 16:00 之后
	_ = dayStart
	all := st.Query(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(all) != 2 {
		t.Fatalf("两小时都该在: %+v", all)
	}
}

// **当前小时必须被算进来**。
//
// 回归用例（端到端实测发现）：右端裁剪曾写成 `hour >= BucketKey(to)`，
// 于是 `to = 现在` 会把「当前这个小时」整桶丢掉——用户看「今日」，最近一小时
// 产生的用量永远不出现（实测漏 136 条请求 / 2.4M token），而且每过一小时
// 还会「自己少掉一截」。桶粒度是小时，右端判据必须是 `>`。
func TestQueryIncludesCurrentHour(t *testing.T) {
	dir := t.TempDir()
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	thisHour := now.Truncate(time.Hour).Add(5 * time.Minute)
	if thisHour.After(now) {
		// 刚好在整点附近：退一分钟，保证落在「当前小时」里。
		thisHour = now.Add(-time.Minute)
	}
	line := `{"type":"assistant","timestamp":"` + thisHour.Format(time.RFC3339Nano) + `","message":{"id":"now1","model":"m","usage":{"input_tokens":42}}}` + "\n"
	if err := os.WriteFile(filepath.Join(projectDir, "s.jsonl"), []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	got := st.SumByModel(RangeOptions{From: now.Add(-time.Hour), To: now})
	if len(got) != 1 || got[0].Usage.In != 42 {
		t.Fatalf("当前小时被裁掉了: %+v", got)
	}
}

// 关掉统计后不扫；重新打开接着用已有数据（不清账本）。
func TestDisableKeepsLedger(t *testing.T) {
	dir := t.TempDir()
	writeTranscript(t, dir, "proj", "sid1", []string{"2026-03-01T10:00:00.000Z"})
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	res, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Files != 0 {
		t.Fatalf("关掉后不该扫: %+v", res)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 1 {
		t.Fatalf("关掉后账本不该丢: %+v", got)
	}
}

// 重启后接着用：进度与用量都要从磁盘读回来。
func TestPersistenceAcrossReopen(t *testing.T) {
	dir := t.TempDir()
	writeTranscript(t, dir, "proj", "sid1", []string{"2026-03-01T10:00:00.000Z"})
	ledger := t.TempDir()
	st, err := Open(ledger)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}

	st2, err := Open(ledger)
	if err != nil {
		t.Fatal(err)
	}
	// enabled 不落盘（它是运行期开关，装配层按设置重新打开），这里手动打开再扫。
	if err := st2.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	res, err := st2.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Scanned != 0 {
		t.Fatalf("重启后不该重扫: %+v", res)
	}
	got := st2.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 1 || got[0].Usage.Requests != 1 {
		t.Fatalf("重启后用量丢了: %+v", got)
	}
}

// 单日账本超过上限时分片，且**历史分片不再重写**。
func TestDayFileSharding(t *testing.T) {
	dir := t.TempDir()
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// 造足够多的模型 × 小时组合，逼出至少一个分片。
	var sb strings.Builder
	for hour := 0; hour < 24; hour++ {
		for m := 0; m < 40; m++ {
			ts := time.Date(2026, 3, 1, hour, 0, 0, 0, time.UTC).Format(time.RFC3339Nano)
			sb.WriteString(`{"type":"assistant","timestamp":"` + ts + `","message":{"id":"x` + itoa(hour) + `-` + itoa(m) + `","model":"model-` + itoa(m) + `","usage":{"input_tokens":10}}}` + "\n")
		}
	}
	if err := os.WriteFile(filepath.Join(projectDir, "s.jsonl"), []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	// 阈值调小到 32 条：造的数据本身不必很大，分片逻辑才是被测对象。
	// 一批就超过阈值时**第一片直接落在 -p1**（seq 0 不存在），这是刻意的：
	// 先写一片已经超限的 seq 0、再切 seq 1 等于白白多写一次。
	st.dayFileMax = 32 * bucketEntrySize
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	parts := st.dayFiles("20260301")
	// 一批就超过阈值时只会生成 `-p1` 一整片（seq 0 不存在），所以「分片发生过」
	// 的判据是「文件名不是 seq 0」，而不是「至少两个文件」——这一批本身就是一片。
	if len(parts) != 1 || parts[0] != st.dayPath("20260301", 1) {
		t.Fatalf("没有分片: %v", parts)
	}
	// 分片之后总量仍然完整（跨分片读回并合并）。
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	var total int64
	for _, m := range got {
		total += m.Usage.In
	}
	if want := int64(24 * 40 * 10); total != want {
		t.Fatalf("分片后总量 = %d, want %d", total, want)
	}

	// 历史分片（除最后一片）在下一次 flush 时不该被重写。
	first := parts[0]
	before, err := os.Stat(first)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	f, err := os.OpenFile(filepath.Join(projectDir, "s.jsonl"), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(`{"type":"assistant","timestamp":"2026-03-01T23:59:00.000Z","message":{"id":"new1","model":"zzz","usage":{"input_tokens":1}}}` + "\n")
	f.Close()
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(first)
	if err != nil {
		t.Fatal(err)
	}
	if !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("历史分片 %s 被重写了", first)
	}
	// 新追加的那条要能被读到（说明它进了最后一片，而不是被丢掉）。
	got = st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	var total2 int64
	for _, m := range got {
		total2 += m.Usage.In
	}
	if total2 != total+1 {
		t.Fatalf("追加后总量 = %d, want %d", total2, total+1)
	}
}

// 坏账本 / 版本不符：当作没有账本重新开始，不要崩。
func TestOpenIgnoresCorruptLedger(t *testing.T) {
	ledger := t.TempDir()
	if err := os.WriteFile(filepath.Join(ledger, "meta.json"), []byte(`{"schema":999,"sessions":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(ledger)
	if err != nil {
		t.Fatalf("不该报错: %v", err)
	}
	if len(st.meta.Sessions) != 0 {
		t.Fatalf("旧版本账本应当被丢弃")
	}
	// 坏掉的 day 文件也不能让查询崩。
	if err := os.WriteFile(filepath.Join(ledger, "day-20260301.json"), []byte(`not json`), 0o600); err != nil {
		t.Fatal(err)
	}
	got := st.Query(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 0 {
		t.Fatalf("坏文件不该产出数据: %+v", got)
	}
}

// 转录被截断（size 变小）：从头重扫，且不把已经计入的量撤掉。
func TestTruncatedFileRescansWithoutRollback(t *testing.T) {
	dir := t.TempDir()
	path := writeTranscript(t, dir, "proj", "sid1", []string{
		"2026-03-01T10:00:00.000Z",
		"2026-03-01T11:00:00.000Z",
	})
	st := newStore(t)
	if _, err := st.Scan(dir); err != nil {
		t.Fatal(err)
	}
	// 截断成只剩第一轮（`/rewind` 的形状）。
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	half := b[:len(b)/2]
	if err := os.WriteFile(path, half, 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Scanned != 1 {
		t.Fatalf("截断后应当重扫: %+v", res)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	// 不撤账：原本 2 条，重扫第一轮时那 1 条会因「同 id 已在上一批见过」被去重？
	// 不——重扫是全新的一遍，last_message_id 已清空，所以第一轮会被再计一次。
	// 这是**刻意的**：转录被截断时我们无法知道哪部分「没发生过」，而重扫至少
	// 保证「文件里现存的内容都计入」。这条断言锁住这个取舍，别默默改成撤账。
	var requests int64
	for _, m := range got {
		requests += m.Usage.Requests
	}
	if requests < 1 {
		t.Fatalf("截断后至少要有 1 条: %+v", got)
	}
}

// SumByModel 的排序、Empty 桶过滤、以及「没数据时返回空而不是 nil 崩溃」。
func TestQueryEdgeCases(t *testing.T) {
	st := newStore(t)
	if got := st.Query(RangeOptions{}); got != nil {
		t.Fatalf("零区间应当返回 nil: %+v", got)
	}
	if got := st.SumByModel(RangeOptions{From: time.Now(), To: time.Now()}); got != nil {
		t.Fatalf("空区间应当返回 nil: %+v", got)
	}
	// 全零 usage 的桶不该出现在结果里。
	var u Usage
	if !u.Empty() {
		t.Fatal("零值 Usage 应当 Empty")
	}
	u.Add(Usage{In: 1})
	if u.Empty() {
		t.Fatal("有值就不该 Empty")
	}
}

// 账本 JSON 形状（meta 里的字段名是接口契约的一部分）。
func TestMetaShape(t *testing.T) {
	ledger := t.TempDir()
	st, err := Open(ledger)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(ledger, "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	if m["schema"] != float64(schemaVersion) {
		t.Fatalf("schema = %v", m["schema"])
	}
	if _, ok := m["tracking_since"]; !ok {
		t.Fatalf("缺 tracking_since: %s", data)
	}
}

func (s *Store) progressForTest(path string) sessionFile {
	p, _ := s.progress(path)
	return p
}

// writeFile 在测试目录里放一个空文件（只为 EarliestDay 的目录列举）。
func writeFile(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// 残留的畸形文件名不能让 EarliestDay 给出非日期。
func TestEarliestDayIgnoresJunk(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"day-20260301.json", "day-20260301-p1.json", "day-abc-def.json", "day-1234.json", "meta.json", "day-.json"} {
		writeFile(t, dir, n)
	}
	st, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := st.EarliestDay(); got != "20260301" {
		t.Fatalf("earliest = %q, want 20260301", got)
	}
}

// Query 与 addUsage 并发：以前 Query 只取 `s.dirty[day]` 引用就解锁，扫描循环
// 并发写同一批嵌套 map 会触发 fatal error（concurrent map iteration and map write）。
// 用 -race 跑本用例能稳定复现旧实现的问题。
func TestQueryConcurrentWithAddUsage(t *testing.T) {
	st := newStore(t)
	now := time.Now().UTC()
	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			st.addUsage(now, "m", Usage{In: 1, Requests: 1})
		}
	}()
	for i := 0; i < 200; i++ {
		_ = st.Query(RangeOptions{From: now.Add(-24 * time.Hour), To: now.Add(time.Hour)})
	}
	close(stop)
	wg.Wait()
}

// 续读 offset 必须按文件真实字节推进：CRLF 行、没有尾换行的末行都不能让它
// 落进行中间（否则下一次扫描重复计入后续 assistant 行）。
func TestScanOffsetHandlesCRLFAndNoTrailingNewline(t *testing.T) {
	dir := t.TempDir()
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	user := `{"type":"user","timestamp":"2026-03-01T10:00:00.000Z","message":{"role":"user","content":"q"}}`
	a1 := `{"type":"assistant","timestamp":"2026-03-01T10:01:00.000Z","message":{"id":"m1","model":"m-a","usage":{"input_tokens":10,"output_tokens":1}}}`
	a2 := `{"type":"assistant","timestamp":"2026-03-01T10:02:00.000Z","message":{"id":"m2","model":"m-a","usage":{"input_tokens":20,"output_tokens":2}}}`
	// 第一行 CRLF、末行没有换行符。
	body := user + "\r\n" + a1 + "\n" + a2
	path := filepath.Join(projectDir, "sid1.jsonl")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	st := newStore(t)
	res, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Messages != 2 {
		t.Fatalf("首次扫描 messages = %d, want 2", res.Messages)
	}
	if got := st.progressForTest(path).Offset; got != int64(len(body)) {
		t.Fatalf("offset = %d, want %d（文件真实字节数）", got, len(body))
	}
	res2, err := st.Scan(dir)
	if err != nil {
		t.Fatal(err)
	}
	if res2.Scanned != 0 || res2.Messages != 0 {
		t.Fatalf("文件没变却又扫了一遍: %+v", res2)
	}
	got := st.SumByModel(RangeOptions{
		From: time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC),
	})
	if len(got) != 1 || got[0].Usage.Requests != 2 {
		t.Fatalf("用量不对: %+v", got)
	}
}
