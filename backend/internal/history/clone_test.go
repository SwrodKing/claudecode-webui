package history

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fork 后「打开是空对话」的根因：CLI 的 `--fork-session` 在分叉会话发出第一条
// user 消息之前不写转录文件，所以这些用例钉的是「我们复制出来的文件立刻可读」。
func TestCloneTranscript(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-555555555555"
	newID := "99999999-8888-4777-8666-555555555555"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":"问题一"}}`,
		`{"type":"assistant","sessionId":"` + oldID + `","message":{"role":"assistant","content":"回答"}}`,
	}
	// 最后一行故意不带换行：agent 正在追加时可能是半截 JSON，复制进去就是永久坏行。
	body := strings.Join(lines, "\n") + "\n" + `{"type":"user","sessionId":"` + oldID + `","message":{"con`
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	path, err := CloneTranscript(root, oldID, newID, 0)
	if err != nil {
		t.Fatalf("CloneTranscript: %v", err)
	}
	if filepath.Base(path) != newID+".jsonl" {
		t.Fatalf("复制的文件名 = %s", filepath.Base(path))
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(got)
	if strings.Contains(text, oldID) {
		t.Fatalf("新转录里还留着旧 id:\n%s", text)
	}
	if strings.Count(text, newID) != 2 {
		t.Fatalf("新 id 应出现 2 次（每行一次），实际 %d:\n%s", strings.Count(text, newID), text)
	}
	if strings.Count(text, "\n") != 2 {
		t.Fatalf("应该只有两条完整行（残行必须丢掉），实际 %q", text)
	}
	// 复制出来的这份要能被正常回放，否则界面照样是空的。
	tr, err := LoadTranscript(root, newID)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if len(tr.Lines) != 2 {
		t.Fatalf("回放行数 = %d，期望 2", len(tr.Lines))
	} // 原转录一个字节都不能变。
	orig, err := os.ReadFile(filepath.Join(proj, oldID+".jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if string(orig) != body {
		t.Fatal("原转录被改动了")
	}
}

// 主转录里的工具结果只存了 `tool-results/xxx.txt` 这样的相对引用：
// 不复制旁路目录，分叉出来的对话点开那些卡片就是空的。
func TestCloneTranscriptCopiesSidecar(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-666666666666"
	newID := "99999999-8888-4777-8666-666666666666"
	proj := filepath.Join(root, "proj")
	side := filepath.Join(proj, oldID, "tool-results")
	if err := os.MkdirAll(side, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"),
		[]byte(`{"type":"user","sessionId":"`+oldID+`"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 文本里的旧 id 也要换掉（子代理转录、插话记账里都带着它）。
	if err := os.WriteFile(filepath.Join(side, "out.txt"), []byte("session="+oldID), 0o600); err != nil {
		t.Fatal(err)
	}
	// 二进制（图片附件）原样复制，不做字节替换。
	bin := []byte{0xff, 0xd8, 0x00, 0x01, 0x02}
	if err := os.WriteFile(filepath.Join(side, "img.jpg"), bin, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := CloneTranscript(root, oldID, newID, 0); err != nil {
		t.Fatalf("CloneTranscript: %v", err)
	}
	out, err := os.ReadFile(filepath.Join(proj, newID, "tool-results", "out.txt"))
	if err != nil {
		t.Fatalf("旁路文本没复制: %v", err)
	}
	if string(out) != "session="+newID {
		t.Fatalf("旁路文本里的 id 没换: %q", out)
	}
	img, err := os.ReadFile(filepath.Join(proj, newID, "tool-results", "img.jpg"))
	if err != nil {
		t.Fatalf("二进制没复制: %v", err)
	}
	if string(img) != string(bin) {
		t.Fatalf("二进制被改动了: %v", img)
	}
}

// 目标已存在就不碰：那可能是「已经有人往这份转录里追加了新消息」，覆盖等于丢数据。
func TestCloneTranscriptRefusesExistingTarget(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-777777777777"
	newID := "99999999-8888-4777-8666-777777777777"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, newID+".jsonl"), []byte("已存在\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := CloneTranscript(root, oldID, newID, 0); err == nil {
		t.Fatal("目标已存在时应当报错，而不是覆盖")
	}
	got, _ := os.ReadFile(filepath.Join(proj, newID+".jsonl"))
	if string(got) != "已存在\n" {
		t.Fatalf("既有文件被覆盖了: %q", got)
	}
}

// 源没有转录（空对话 / 已删除）时报错，让网关在起进程之前就能挡掉。
func TestCloneTranscriptMissingSource(t *testing.T) {
	root := t.TempDir()
	if _, err := CloneTranscript(root, "11111111-2222-4333-8444-888888888888", "99999999-8888-4777-8666-888888888888", 0); err == nil {
		t.Fatal("源转录不存在时应当报错")
	}
}

// 换 id 之后，每行的 sessionId 都必须是新 id：CLI 认的是行内字段，不是文件名。
func TestCloneTranscriptRewritesEverySessionID(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-999999999999"
	newID := "99999999-8888-4777-8666-999999999999"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for i := 0; i < 5; i++ {
		b.WriteString(`{"type":"user","sessionId":"` + oldID + `"}` + "\n")
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	path, err := CloneTranscript(root, oldID, newID, 0)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	raw, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, line := range strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n") {
		var rec struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("第 %d 行不是合法 JSON: %v", n, err)
		}
		if rec.SessionID != newID {
			t.Fatalf("第 %d 行的 sessionId = %q", n, rec.SessionID)
		}
		n++
	}
	if n != 5 {
		t.Fatalf("行数 = %d", n)
	}
}

// 「从这条回答处分叉」：只复制到指定行为止，且**必须补齐截断处那半截工具调用**。
//
// 不补的话，新转录里留着一个永远等不到结果的 tool_use——模型看到「我调了工具但没有
// 返回」，CLI 的 `--resume` 也会读到一份工具调用协议不完整的历史（DSH 在
// `buildForkSeed` 里同样要 `openTurnClosers`）。
func TestCloneTranscriptAtSeqClosesOpenToolCall(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-aaaaaaaabbbb"
	newID := "99999999-8888-4777-8666-aaaaaaaabbbb"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":"问题"}}`,
		// 第 2 行：发起工具调用（tool_use id = call_1）
		`{"type":"assistant","sessionId":"` + oldID + `","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_1","name":"Bash","input":{"command":"ls"}}]}}`,
		// 第 3 行：工具结果（会被截断点排除在外）
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call_1","content":"a.txt"}]}}`,
		`{"type":"assistant","sessionId":"` + oldID + `","message":{"role":"assistant","content":[{"type":"text","text":"看完了"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 在前 2 行处切断（含）：留下 call_1 没有结果。
	path, err := CloneTranscript(root, oldID, newID, 2)
	if err != nil {
		t.Fatalf("CloneTranscript: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	rows := strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
	if len(rows) != 3 {
		t.Fatalf("行数 = %d（期望 2 条原行 + 1 条合成结果）:\n%s", len(rows), got)
	}
	// 合成行要带对的 tool_use_id、标成错误、带新 sessionId。
	var synthesized struct {
		Type      string `json:"type"`
		SessionID string `json:"sessionId"`
		Message   struct {
			Content []struct {
				Type      string `json:"type"`
				ToolUseID string `json:"tool_use_id"`
				IsError   bool   `json:"is_error"`
				Content   string `json:"content"`
			} `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal([]byte(rows[2]), &synthesized); err != nil {
		t.Fatalf("合成行不是合法 JSON: %v\n%s", err, rows[2])
	}
	if synthesized.SessionID != newID {
		t.Fatalf("合成行的 sessionId = %q", synthesized.SessionID)
	}
	if len(synthesized.Message.Content) != 1 {
		t.Fatalf("合成行应该有 1 条 tool_result: %s", rows[2])
	}
	part := synthesized.Message.Content[0]
	if part.Type != "tool_result" || part.ToolUseID != "call_1" {
		t.Fatalf("合成结果 = %+v", part)
	}
	// 不能假装成功：必须是错误，且正文说明「结果未知」。
	if !part.IsError {
		t.Fatal("合成结果必须标成 is_error，不能假装工具调用成功了")
	}
	if !strings.Contains(part.Content, "does not include its result") {
		t.Fatalf("合成结果的正文没有说明结果未知: %q", part.Content)
	}
	// 截断点之后的内容一条都不能进来。
	if strings.Contains(string(got), "看完了") {
		t.Fatal("截断点之后的行被复制进来了")
	}
}

// 截断点正好切在「工具调用与它的结果之间」之外（结果已经复制）时，不该再补。
func TestCloneTranscriptAtSeqKeepsClosedToolCall(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-ccccccccdddd"
	newID := "99999999-8888-4777-8666-ccccccccdddd"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":"问题"}}`,
		`{"type":"assistant","sessionId":"` + oldID + `","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_1","name":"Bash","input":{}}]}}`,
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":[{"tool_use_id":"call_1","type":"tool_result","content":"ok"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, err := CloneTranscript(root, oldID, newID, 3)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(path)
	rows := strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
	if len(rows) != 3 {
		t.Fatalf("结果已经复制进来，不该再补合成行；行数 = %d:\n%s", len(rows), got)
	}
	if strings.Contains(string(got), "does not include its result") {
		t.Fatal("不该给已经闭合的工具调用补合成结果")
	}
}

// atSeq 超过总行数（转录正在追加、前端算出的行号偏大）：按「复制整份」处理，
// 且**不要**给末端补合成结果——那份副本末端本来就没有半截调用。
func TestCloneTranscriptAtSeqBeyondEndCopiesAll(t *testing.T) {
	root := t.TempDir()
	oldID := "11111111-2222-4333-8444-eeeeeeeeffff"
	newID := "99999999-8888-4777-8666-eeeeeeeeffff"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":"问题"}}`,
		`{"type":"assistant","sessionId":"` + oldID + `","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_1","name":"Bash","input":{}}]}}`,
		`{"type":"user","sessionId":"` + oldID + `","message":{"role":"user","content":[{"tool_use_id":"call_1","type":"tool_result","content":"ok"}]}}`,
	}
	if err := os.WriteFile(filepath.Join(proj, oldID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, err := CloneTranscript(root, oldID, newID, 99)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(path)
	rows := strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
	if len(rows) != 3 {
		t.Fatalf("越界的 atSeq 应当复制整份、且不补合成行；行数 = %d:\n%s", len(rows), got)
	}
}

// **两套坐标系不能混**：`Lines` 的下标是「回放序号」（已过滤 sidechain/meta），
// `Rows` 是文件里的物理行号。拿下标去截断磁盘文件，会分叉出完全不相干的一段历史
// （用户实测：点第 12 行的分叉按钮，出来的是文件开头第 12 行的内容）。
func TestTranscriptRowsArePhysicalLineNumbers(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-bbbbbbbbbbbb"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","sessionId":"` + id + `","message":{"role":"user","content":"问题"}}`,                // 物理 0，回放 0
		`{"type":"assistant","isSidechain":true,"sessionId":"` + id + `","message":{"content":"子代理"}}`,     // 物理 1，过滤
		`{"type":"assistant","sessionId":"` + id + `","isMeta":true,"message":{"content":"伴随行"}}`,          // 物理 2，过滤
		`{"type":"assistant","sessionId":"` + id + `","message":{"content":[{"type":"text","text":"答"}]}}`, // 物理 3，回放 1
		`{"type":"queue-operation","sessionId":"` + id + `"}`,                                              // 物理 4，非白名单
		`{"type":"user","sessionId":"` + id + `","message":{"role":"user","content":"第二问"}}`,               // 物理 5，回放 2
	}
	if err := os.WriteFile(filepath.Join(proj, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(tr.Lines) != 3 {
		t.Fatalf("回放行数 = %d，期望 3（sidechain / meta / 非白名单被过滤）", len(tr.Lines))
	}
	if len(tr.Rows) != len(tr.Lines) {
		t.Fatalf("Rows(%d) 与 Lines(%d) 必须一一对应", len(tr.Rows), len(tr.Lines))
	}
	want := []int{0, 3, 5}
	for i, w := range want {
		if tr.Rows[i] != w {
			t.Fatalf("Rows[%d] = %d，期望 %d（物理行号）", i, tr.Rows[i], w)
		}
	}

	// 用最后一条（物理 5）截断：必须包含前 6 行里的 3 条回放行 + 那条 user 自己的行。
	newID := "99999999-8888-4777-8666-bbbbbbbbbbbb"
	path, err := CloneTranscript(root, id, newID, tr.Rows[len(tr.Rows)-1]+1)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(path)
	if !strings.Contains(string(got), "第二问") {
		t.Fatalf("按 Rows 截断应当包含最后一条 user 行:\n%s", got)
	}
	if !strings.Contains(string(got), "答") {
		t.Fatal("按 Rows 截断丢了中间的回答")
	}
}

// 截断（超 20k 行 / 16MB）时 Rows 必须跟着一起剪，否则行号整体错位。
func TestTranscriptRowsStayAlignedWhenTruncated(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-cccccccccccc"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	// 造超过 maxTranscriptLines 行。
	var b strings.Builder
	for i := 0; i < maxTranscriptLines+50; i++ {
		b.WriteString(`{"type":"assistant","sessionId":"` + id + `","message":{"content":"x"}}` + "\n")
	}
	if err := os.WriteFile(filepath.Join(proj, id+".jsonl"), []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatal(err)
	}
	if !tr.Truncated {
		t.Fatal("应当标记为截断")
	}
	if len(tr.Rows) != len(tr.Lines) {
		t.Fatalf("剪掉头部之后 Rows(%d) 与 Lines(%d) 长度不一致", len(tr.Rows), len(tr.Lines))
	}
	// 留下的应该是**尾部**：最后一条的物理行号是总行数 - 1。
	if last := tr.Rows[len(tr.Rows)-1]; last != maxTranscriptLines+49 {
		t.Fatalf("最后一条的物理行号 = %d，期望 %d", last, maxTranscriptLines+49)
	}
}

// 实时条目没有行号，回合结束后要拿 `uuid` 换回来（「从这条回复分叉」按钮
// 不该等刷新页面才出现）。这里钉住 uuids 与物理行号的对应关系。
func TestLocateRows(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-dddddddddddd"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"user","uuid":"u-0","sessionId":"` + id + `"}`,
		`{"type":"assistant","isSidechain":true,"uuid":"u-1","sessionId":"` + id + `"}`, // 会被回放过滤，但仍有物理行号
		`{"type":"queue-operation","uuid":"u-2","sessionId":"` + id + `"}`,
		`{"type":"assistant","uuid":"u-3","sessionId":"` + id + `"}`,
	}
	if err := os.WriteFile(filepath.Join(proj, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rows, err := LocateRows(root, id, []string{"u-0", "u-3", "u-1", "不存在"})
	if err != nil {
		t.Fatalf("LocateRows: %v", err)
	}
	want := map[string]int{"u-0": 0, "u-3": 3, "u-1": 1}
	for k, w := range want {
		if rows[k] != w {
			t.Fatalf("%s 的行号 = %d，期望 %d", k, rows[k], w)
		}
	}
	// 查不到的 key 不出现在结果里（调用方据此知道「这条还没落盘」）。
	if _, ok := rows["不存在"]; ok {
		t.Fatal("查不到的 key 不该出现在结果里")
	}
}

// 同一个 uuid 出现在多行（CLI 把一条消息的多个内容块拆成多行）：取**最后**一次，
// 那才是这条消息结束的位置。
func TestLocateRowsTakesLastOccurrence(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-eeeeeeeeeeee"
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"assistant","uuid":"u-x","sessionId":"` + id + `"}`,
		`{"type":"assistant","uuid":"u-y","sessionId":"` + id + `"}`,
		`{"type":"assistant","uuid":"u-x","sessionId":"` + id + `"}`,
	}
	if err := os.WriteFile(filepath.Join(proj, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rows, err := LocateRows(root, id, []string{"u-x"})
	if err != nil {
		t.Fatal(err)
	}
	if rows["u-x"] != 2 {
		t.Fatalf("重复 uuid 应当取最后一次（2），实际 %d", rows["u-x"])
	}
}
