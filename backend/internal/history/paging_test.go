package history

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writeTurns 在临时目录里造一份 N 轮的转录，每轮：
//
//	user(text) → assistant(text) → user(tool_result)  [可选]
//
// 返回 projectsDir 与 id。`perTurn` 控制每轮里助手行的条数（用来验证「整轮不切」）。
func writeTurns(t *testing.T, turns int) (string, string) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "11111111-2222-4333-8444-555555555555"
	var b strings.Builder
	for i := 0; i < turns; i++ {
		// 每行一个完整 JSON 对象（jsonl 的硬要求：一行一条，折行就是坏行）。
		fmt.Fprintf(&b,
			`{"type":"user","sessionId":%q,"cwd":"/ws","timestamp":"2026-01-01T00:00:0%dZ","uuid":"u-%d","message":{"role":"user","content":"第 %d 轮的问题"}}`+"\n",
			id, i%10, i, i)
		// 两条助手行（第二条才是这一轮的回答预览）。
		fmt.Fprintf(&b,
			`{"type":"assistant","sessionId":%q,"timestamp":"2026-01-01T00:00:0%dZ","uuid":"a-%d-a","message":{"role":"assistant","content":[{"type":"text","text":"过渡的话 %d"}]}}`+"\n",
			id, i%10, i, i)
		fmt.Fprintf(&b,
			`{"type":"assistant","sessionId":%q,"timestamp":"2026-01-01T00:00:0%dZ","uuid":"a-%d-b","message":{"role":"assistant","content":[{"type":"text","text":"第 %d 轮的回答"}]}}`+"\n",
			id, i%10, i, i)
		// 一条工具回包：它不是轮首（判据的关键回归点）。
		fmt.Fprintf(&b,
			`{"type":"user","sessionId":%q,"timestamp":"2026-01-01T00:00:0%dZ","uuid":"r-%d","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-%d","content":"ok"}]}}`+"\n",
			id, i%10, i, i)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	return root, id
}

// 零值窗口 = 整份下发（分页引入前的行为），且轮清单完整。
func TestScanZeroOptionsIsFullTranscript(t *testing.T) {
	root, id := writeTurns(t, 4)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	// 每轮 4 行（user / assistant ×2 / tool_result），共 16 行。
	if len(tr.Lines) != 16 {
		t.Fatalf("回放 %d 行，期望 16", len(tr.Lines))
	}
	if tr.FirstSeq != 0 {
		t.Fatalf("FirstSeq = %d，整份下发时应当是 0", tr.FirstSeq)
	}
	if tr.MoreBefore {
		t.Fatal("整份下发时不该报 MoreBefore")
	}
	if len(tr.Turns) != 4 {
		t.Fatalf("轮清单 %d 条，期望 4", len(tr.Turns))
	}
	// 轮清单的 Seq 是整份回放序列里的下标：每轮 4 行，所以是 0/4/8/12。
	for i, turn := range tr.Turns {
		if turn.Index != i {
			t.Fatalf("第 %d 条的 Index = %d", i, turn.Index)
		}
		if want := i * 4; turn.Seq != want {
			t.Fatalf("第 %d 轮的 Seq = %d，期望 %d", i, turn.Seq, want)
		}
		// 物理行号：每轮 4 行，所以第 i 轮的首行是 i*4。
		if want := i * 4; turn.Row != want {
			t.Fatalf("第 %d 轮的 Row = %d，期望 %d", i, turn.Row, want)
		}
		if turn.Prompt != fmt.Sprintf("第 %d 轮的问题", i) {
			t.Fatalf("第 %d 轮的 Prompt = %q", i, turn.Prompt)
		}
		// **最新**一条助手正文（不是「过渡的话」）。
		if turn.Reply != fmt.Sprintf("第 %d 轮的回答", i) {
			t.Fatalf("第 %d 轮的 Reply = %q，期望取最新一条回答", i, turn.Reply)
		}
	}
}

// 分页只回尾部几轮，但轮清单仍是整份；`FirstSeq` 不为 0。
func TestScanPageKeepsFullTurnOutline(t *testing.T) {
	root, id := writeTurns(t, 6)
	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 2})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	// 只回最后 2 轮 = 8 行。
	if len(tr.Lines) != 8 {
		t.Fatalf("尾部窗口 %d 行，期望 8", len(tr.Lines))
	}
	if !tr.MoreBefore {
		t.Fatal("还有更早的轮，应当报 MoreBefore")
	}
	// 整份 6 轮 × 4 行 = 24 行；尾部 8 行 → FirstSeq = 16。
	if tr.FirstSeq != 16 {
		t.Fatalf("FirstSeq = %d，期望 16", tr.FirstSeq)
	}
	if len(tr.Turns) != 6 {
		t.Fatalf("轮清单 %d 条，期望仍是整份的 6 条", len(tr.Turns))
	}
	// 最后一轮的 Seq 仍然指向整份序列里的位置（20 = 第 6 轮起点）。
	if got := tr.Turns[5].Seq; got != 20 {
		t.Fatalf("末轮 Seq = %d，期望 20", got)
	}
	// 换算成窗口内位置：20 - 16 = 4（最后 2 轮是第 4、5 轮，正好差 4）。
	if got := tr.Turns[5].Seq - tr.FirstSeq; got != 4 {
		t.Fatalf("末轮在窗口内的位置 = %d，期望 4", got)
	}
}

// 切点必须落在轮首（不能把一轮切成两半）。
func TestScanPageCutAtTurnBoundary(t *testing.T) {
	root, id := writeTurns(t, 5)
	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	// 第一行必须是某一轮的轮首 user 行（不是 tool_result、不是 assistant）。
	var head struct {
		Type    string `json:"type"`
		Message struct {
			Content json.RawMessage `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(tr.Lines[0], &head); err != nil {
		t.Fatalf("解析首行: %v", err)
	}
	if head.Type != "user" {
		t.Fatalf("首行 type = %q，切点应当落在轮首", head.Type)
	}
	// 内容可能是字符串（提问）或块数组（工具回包）；后者说明切在了一轮中间。
	if strings.Contains(string(head.Message.Content), `"tool_result"`) {
		t.Fatal("首行是工具回包（切在了一轮中间）")
	}
}

// before 游标：取「上一页第一轮之前」的那些行，且轮清单依然完整。
//
// **这是「加载更早」的核心路径**：前端把 `FirstRow` 当游标传回来，后端只回它前面
// 的那一页。游标搞错的表现是「点加载更早，同一段又回来了」。
func TestScanBeforeCursor(t *testing.T) {
	root, id := writeTurns(t, 5)

	tail, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 2})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if tail.FirstRow == 0 {
		t.Fatal("尾部窗口的 FirstRow 不该是 0（它就是下一页的游标）")
	}

	older, err := LoadTranscriptPage(root, id, ScanOptions{Before: tail.FirstRow, PageTurns: 2})
	if err != nil {
		t.Fatalf("LoadTranscriptPage(before): %v", err)
	}
	if len(older.Lines) == 0 {
		t.Fatal("before 那一页不该是空的（前面还有 3 轮）")
	}
	// 这一页的最后一行必须在游标之前（不含游标那一行）。
	if last := older.Rows[len(older.Rows)-1]; last >= tail.FirstRow {
		t.Fatalf("last Row = %d，应当在游标 %d 之前", last, tail.FirstRow)
	}
	// 轮清单仍然完整（5 条），无论在哪一页。
	if len(older.Turns) != 5 {
		t.Fatalf("轮清单 %d 条，期望 5", len(older.Turns))
	}
	if !older.MoreBefore {
		t.Fatal("前面还有第 0 轮，应当报 MoreBefore")
	}
	// 再做一次：游标继续往前，直到文件头。
	oldest, err := LoadTranscriptPage(root, id, ScanOptions{Before: older.FirstRow, PageTurns: 5})
	if err != nil {
		t.Fatalf("LoadTranscriptPage(before, oldest): %v", err)
	}
	if oldest.FirstSeq != 0 {
		t.Fatalf("取到文件头时 FirstSeq = %d，期望 0", oldest.FirstSeq)
	}
	if oldest.MoreBefore {
		t.Fatal("到了文件头就不该再报 MoreBefore")
	}
}

// 行数上限仍然生效（`Truncated` 语义没变）。
func TestScanKeepsHardLimit(t *testing.T) {
	root, id := writeTurns(t, 40)
	oldLines, oldBytes := maxTranscriptLines, maxTranscriptBytes
	maxTranscriptLines, maxTranscriptBytes = 10, 1<<30
	t.Cleanup(func() { maxTranscriptLines, maxTranscriptBytes = oldLines, oldBytes })

	tr, err := LoadTranscriptPage(root, id, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if len(tr.Lines) != 10 {
		t.Fatalf("行数上限没生效：%d 行", len(tr.Lines))
	}
	if !tr.Truncated {
		t.Fatal("撞到硬上限时应当报 Truncated")
	}
	if len(tr.Rows) != len(tr.Lines) {
		t.Fatal("Rows 与 Lines 必须一一对应")
	}
}

// 轮清单的预览要截断（清单是每次回放都下发的东西，长度直接乘轮数）。
func TestTurnOutlinePreviewTruncated(t *testing.T) {
	if got := truncatePreview("  中文   空格\n和换行  ", 50); got != "中文 空格 和换行" {
		t.Fatalf("空白折叠不对：%q", got)
	}
	long := strings.Repeat("字", 60)
	got := truncatePreview(long, 50)
	// 50 个字符 + 一个省略号（按字符数，不是字节数）。
	if n := len([]rune(got)); n != 51 {
		t.Fatalf("截断后 %d 个字符，期望 51（50 + …）", n)
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("截断后应当带省略号：%q", got)
	}
}

// 每页轮数为 0（默认）时不裁轮，与旧行为一致。
func TestScanNoPageTurnsKeepsAll(t *testing.T) {
	root, id := writeTurns(t, 3)
	tr, err := LoadTranscriptPage(root, id, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Lines) != 12 {
		t.Fatalf("%d 行，期望整份 12 行", len(tr.Lines))
	}
	if tr.MoreBefore {
		t.Fatal("不该报 MoreBefore")
	}
}

// **首屏的 `FirstSeq` 必须等于窗口首行真实的回放序号**，不能用「计数器减一」反推。
//
// 文件开头常有一批被过滤掉的行（`api-request-route` / `queue-operation` 之类），
// 它们也消耗序号。反推的话 `FirstSeq` 会比真实值小好几个，前端拿它换算
// `TurnOutline.Seq - FirstSeq` 定位，刻度条会整体偏移（实测偏 3 格）。
//
// `push` 的注释里记了一条更隐蔽的隐患（「先 push 再被裁」时反推指的是最后 push 的
// 那行）——但那条路径现在走不到：`trimTurns` 至少留一整轮、`trimLimit` 也留着
// 最后一行的循环守卫，没有任何一条会把刚 push 的那行立刻丢掉。所以这不是一个
// 修好的 bug，只是把「基准值由调用方传入」写死，免得将来有人放宽裁剪条件时踩到。
func TestFirstSeqCountsFilteredRows(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "66666666-7777-4888-8999-ffffffffffff"
	// 文件开头故意放 3 条**会被过滤**的行（非 user/assistant/system/result）。
	var b strings.Builder
	for i := 0; i < 3; i++ {
		fmt.Fprintf(&b, `{"type":"api-request-route","sessionId":%q,"n":%d}`+"\n", id, i)
	}
	fmt.Fprintf(&b,
		`{"type":"user","sessionId":%q,"timestamp":"2026-01-01T00:00:00Z","uuid":"u-0","message":{"role":"user","content":"问"}}`+"\n",
		id)
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscriptPage(root, id, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Lines) != 1 {
		t.Fatalf("回放 %d 行，期望 1", len(tr.Lines))
	}
	// 那一行是整份序列里的第 3 条（前三条被过滤了）——`FirstSeq` 必须报 3。
	if tr.FirstSeq != 3 {
		t.Fatalf("FirstSeq = %d，期望 3（前面有 3 条被过滤的行也占序号）", tr.FirstSeq)
	}
	// 轮清单用的是同一套坐标系：第 0 轮的 Seq 也是 3。
	if len(tr.Turns) != 1 || tr.Turns[0].Seq != 3 {
		t.Fatalf("轮清单 %+v，期望第 0 轮 Seq=3", tr.Turns)
	}
	// 物理行号是另一套：第 0 轮在文件第 3 行。
	if tr.Turns[0].Row != 3 || tr.FirstRow != 3 {
		t.Fatalf("Row=%d FirstRow=%d，期望都是 3", tr.Turns[0].Row, tr.FirstRow)
	}
}

// 子代理（sidechain）的回答**不能**成为主对话那一轮的回答预览。
//
// 子代理的话写在同一份 jsonl 里，只带 `isSidechain: true`。`turnCollector` 取的是
// 「这一轮最新一条助手正文」，不挡的话子代理最后说的那句会盖掉主对话的真实回答，
// 界面上那一轮的预览变成一句完全不相关的话。
func TestTurnOutlineIgnoresSidechainReply(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "aaaa1111-2222-4333-8444-555555555555"
	lines := []string{
		`{"type":"user","sessionId":"` + id + `","timestamp":"2026-01-01T00:00:00Z","uuid":"u-0","message":{"role":"user","content":"问"}}`,
		// 主对话的回答。
		`{"type":"assistant","sessionId":"` + id + `","timestamp":"2026-01-01T00:00:01Z","uuid":"a-0","message":{"role":"assistant","content":[{"type":"text","text":"主对话的回答"}]}}`,
		// 子代理的话（sidechain）——它**不该**成为预览。
		`{"type":"assistant","sessionId":"` + id + `","isSidechain":true,"timestamp":"2026-01-01T00:00:02Z","uuid":"s-0","message":{"role":"assistant","content":[{"type":"text","text":"子代理说的话"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscriptPage(root, id, ScanOptions{})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Turns) != 1 {
		t.Fatalf("轮清单 %d 条，期望 1", len(tr.Turns))
	}
	if tr.Turns[0].Reply != "主对话的回答" {
		t.Fatalf("Reply = %q，期望主对话的回答（子代理的话不该盖掉它）", tr.Turns[0].Reply)
	}
}

// **`FirstSeq` 必须跟着窗口裁剪走**：`PageTurns` 把前面几轮裁掉之后，窗口首行的
// 回放序号不再等于「进窗口时的第一个号」，而是「裁掉的行数 + 原起点」。
func TestFirstSeqAfterTurnTrim(t *testing.T) {
	root, id := writeTurns(t, 4) // 每轮 4 行
	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 2})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	// 4 轮 × 4 行 = 16 行；尾部 2 轮 = 8 行；FirstSeq = 8。
	if len(tr.Lines) != 8 {
		t.Fatalf("%d 行，期望 8", len(tr.Lines))
	}
	if tr.FirstSeq != 8 {
		t.Fatalf("FirstSeq = %d，期望 8（裁掉的 8 行也占序号）", tr.FirstSeq)
	}
	// 窗口第一行必须与轮清单里「第一个落在窗口内的轮」对齐。
	if got := tr.Turns[2].Seq - tr.FirstSeq; got != 0 {
		t.Fatalf("第 3 轮在窗口内位置 = %d，期望 0（它就是窗口首轮）", got)
	}
	if tr.Turns[2].Seq != 8 {
		t.Fatalf("第 3 轮 Seq = %d，期望 8", tr.Turns[2].Seq)
	}
}

// **文件开头的记账行不算「更早的内容」**：`more_before` 的判据是「窗口前面有没有
// 被丢掉的**可回放**行」，不是「首行物理行号 > 0」。
//
// 一份转录的开头几乎总是两三条 `api-request-route` / `queue-operation`（回放时整类
// 过滤）。按物理行号判的话，**单轮对话**也会长出「加载更早的消息」按钮，而前面
// 一条可回放的行都没有——点下去要么回一份空页、要么把同一页再拉一遍。用户截图报的
// 就是「刷新之后首轮气泡上方多出「加载更早的消息」，哪来的更早消息」。
func TestMoreBeforeIgnoresLeadingFilteredRows(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "cccc1111-2222-4333-8444-555555555555"
	lines := []string{
		// 三条被回放过滤的记账行（真实转录的常态，实测 96 行里有 4 条）。
		`{"type":"api-request-route","sessionId":"` + id + `"}`,
		`{"type":"queue-operation","sessionId":"` + id + `"}`,
		`{"type":"queue-operation","sessionId":"` + id + `"}`,
		`{"type":"user","sessionId":"` + id + `","timestamp":"2026-01-01T00:00:00Z","uuid":"u-0","message":{"role":"user","content":"唯一的一轮"}}`,
		`{"type":"assistant","sessionId":"` + id + `","timestamp":"2026-01-01T00:00:01Z","uuid":"a-0","message":{"role":"assistant","content":[{"type":"text","text":"答"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 8})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if tr.FirstRow == 0 {
		t.Fatal("前提没成立：窗口首行的物理行号应当 > 0（前面有记账行）")
	}
	if tr.MoreBefore {
		t.Fatalf("前面只有被过滤的记账行，不该报 MoreBefore（FirstRow=%d）", tr.FirstRow)
	}

	// 反向：真的还有更早的轮时仍然要报。
	root2, id2 := writeTurns(t, 4)
	tail, err := LoadTranscriptPage(root2, id2, ScanOptions{PageTurns: 1})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if !tail.MoreBefore {
		t.Fatal("按轮裁掉了前 3 轮，应当报 MoreBefore")
	}
}

// 分页按「用户看得到的轮」切，不是按转录里所有 user 行切。
//
// 回归用例（用户截图）：一条 22 轮真对话的转录里夹着 5 条**插话**，后端把插话也
// 数成轮，于是「尾部 8 轮」的窗口正好落在一条插话上——首屏只装进 7 轮真对话，
// 发一句话变 8 轮、刷新又回到 7 轮。同类分叉还有本地命令回显、中断标记、
// `stopped` 的后台通知（本机 513 份转录合计 247 行）。
//
// 判据与前端 `lib/transcriptItems.isPromptRow` / `model.isTurnHead` 是同一条规则：
// **这些行都不新开一轮**，插话靠宿主机记账（`interjections.jsonl`）认。
func TestPagingCountsOnlyVisibleTurns(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "dddd1111-2222-4333-8444-555555555555"
	ts := func(i int) string { return fmt.Sprintf("2026-01-01T00:%02d:00Z", i) }
	user := func(i int, uuid, text string) string {
		return fmt.Sprintf(`{"type":"user","sessionId":%q,"timestamp":%q,"uuid":%q,"message":{"role":"user","content":[{"type":"text","text":%q}]}}`, id, ts(i), uuid, text)
	}
	assistant := func(i int, text string) string {
		return fmt.Sprintf(`{"type":"assistant","sessionId":%q,"timestamp":%q,"uuid":"a-%d","message":{"role":"assistant","content":[{"type":"text","text":%q}]}}`, id, ts(i), i, text)
	}
	// 9 轮真对话，每轮中间夹一条「不是轮首」的 user 行。
	lines := []string{}
	for i := 0; i < 9; i++ {
		lines = append(lines, user(i*3, fmt.Sprintf("u-%d", i), fmt.Sprintf("第 %d 问", i)))
		lines = append(lines, assistant(i*3, fmt.Sprintf("第 %d 答", i)))
		switch i % 4 {
		case 0:
			// 插话：转录里就是普通 user 行，身份在记账文件里。
			lines = append(lines, user(i*3+1, fmt.Sprintf("ij-%d", i), fmt.Sprintf("插一句 %d", i)))
		case 1:
			// 本地命令回显（`/model` 之类）。
			lines = append(lines, user(i*3+1, fmt.Sprintf("cmd-%d", i), "<command-name>/model</command-name>\n<command-message>model</command-message>"))
		case 2:
			// 中断标记。
			lines = append(lines, user(i*3+1, fmt.Sprintf("int-%d", i), "[Request interrupted by user]"))
		case 3:
			// 被停止的后台任务通知：CLI 之后没有新 init / 正文 / result。
			lines = append(lines, user(i*3+1, fmt.Sprintf("notif-%d", i),
				"<task-notification>\n<task-id>x</task-id>\n<status>stopped</status>\n<summary>Background command \"x\" was stopped</summary>\n</task-notification>"))
		}
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 插话记账：没有它，那几条看上去就是普通提问（转录里没有任何可推断的形状）。
	if err := os.MkdirAll(filepath.Join(dir, id), 0o700); err != nil {
		t.Fatal(err)
	}
	var ij strings.Builder
	for i := 0; i < 9; i += 4 {
		fmt.Fprintf(&ij, `{"uuid":"ij-%d"}`+"\n", i)
	}
	if err := os.WriteFile(filepath.Join(dir, id, interjectionsFile), []byte(ij.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 8})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	if len(tr.Turns) != 9 {
		t.Fatalf("轮清单 %d 条，期望 9（插话 / 命令回显 / 中断标记 / stopped 通知都不算）", len(tr.Turns))
	}
	// 窗口里必须**装满** 8 轮：这正是用户报的那条症状（只装进 7 轮）。
	if got := strings.Count(strings.Join(func() []string {
		out := make([]string, 0, len(tr.Lines))
		for _, l := range tr.Lines {
			out = append(out, string(l))
		}
		return out
	}(), "\n"), `"第 `); got < 8 {
		t.Fatalf("窗口里只有 %d 条提问行，期望装进 8 轮", got)
	}
	// 窗口首行必须是真轮首。
	if !strings.Contains(string(tr.Lines[0]), "第 1 问") {
		t.Fatalf("窗口首行不是第 1 轮的轮首：%.120s", string(tr.Lines[0]))
	}
	// 而且被排除的那些行**照样要下发**（它们是用户说过的插话 / 中断提示）。
	joined := ""
	for _, l := range tr.Lines {
		joined += string(l)
	}
	if !strings.Contains(joined, "插一句 4") {
		t.Fatal("插话行被整条丢掉了：它只是不新开一轮，内容仍要在窗口里")
	}
	if tr.MoreBefore != true {
		t.Fatal("前面还有第 0 轮，应当报 MoreBefore")
	}
}

// 被过滤的行同样消耗回放序号：按轮裁剪后 FirstSeq 必须取新首行的真实序号，
// 不能拿「原 firstSeq + 丢掉的行数」硬加（那样会少算被过滤行留下的空洞）。
func TestFirstSeqAfterTrimSkipsFilteredGaps(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "dddd1111-2222-4333-8444-555555555555"
	lines := []string{}
	for i := 0; i < 4; i++ {
		// 每轮之前放一条被回放过滤的记账行：它消耗 seq 但不进窗口。
		lines = append(lines, `{"type":"api-request-route","sessionId":"`+id+`"}`)
		lines = append(lines,
			fmt.Sprintf(`{"type":"user","sessionId":"%s","timestamp":"2026-01-01T00:0%d:00Z","uuid":"u-%d","message":{"role":"user","content":"第 %d 问"}}`, id, i, i, i),
			fmt.Sprintf(`{"type":"assistant","sessionId":"%s","timestamp":"2026-01-01T00:0%d:01Z","uuid":"a-%d","message":{"role":"assistant","content":[{"type":"text","text":"答 %d"}]}}`, id, i, i, i),
		)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := LoadTranscriptPage(root, id, ScanOptions{PageTurns: 2})
	if err != nil {
		t.Fatalf("LoadTranscriptPage: %v", err)
	}
	// 12 行物理行：每轮前 1 条过滤行 + 2 条可回放行（seq 0..11）。
	// 窗口保留第 3、4 轮（4 条可回放行），窗口首行是第 3 轮的 user 行，
	// 它在整份回放序列里的序号是 7（前面有 6 条过滤/前两轮行 + 本轮过滤行）。
	if len(tr.Lines) != 4 {
		t.Fatalf("窗口 %d 行，期望 4", len(tr.Lines))
	}
	if tr.FirstSeq != 7 {
		t.Fatalf("FirstSeq = %d，期望 7（被过滤行也占序号）", tr.FirstSeq)
	}
	if len(tr.Turns) < 3 || tr.Turns[2].Seq-tr.FirstSeq != 0 {
		t.Fatalf("第 3 轮 Seq - FirstSeq 应为 0，Turns=%+v FirstSeq=%d", tr.Turns, tr.FirstSeq)
	}
}
