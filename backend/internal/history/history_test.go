package history

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func writeJSONL(t *testing.T, path string, lines ...string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer f.Close()
	for _, l := range lines {
		if _, err := f.WriteString(l + "\n"); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
}

// writeFile 写一份非 jsonl 文本（子代理的 meta.json / 空转录）。
func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
}

// mustJSON 把一段文本编码成 JSON 字符串字面量（测试里要往 jsonl 里塞带换行的正文）。
func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

func TestListEmptyDirWhenMissing(t *testing.T) {
	got, err := List(filepath.Join(t.TempDir(), "nope"))
	if err != nil {
		t.Fatalf("目录不存在应返回空而不是错误: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("应为空: %v", got)
	}
}

func TestListSummarizesTranscript(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "-tmp-work", "abc.jsonl"),
		`{"type":"queue-operation","operation":"enqueue"}`,
		`{"type":"user","cwd":"/tmp/work","sessionId":"sess-1","timestamp":"2026-11-16T01:00:00Z","message":{"role":"user","content":"帮我加个功能"}}`,
		`{"type":"assistant","timestamp":"2026-11-16T01:05:00Z","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)

	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("条数 = %d, want 1", len(got))
	}
	s := got[0]
	if s.ID != "sess-1" {
		t.Fatalf("ID = %q, want sess-1", s.ID)
	}
	if s.Cwd != "/tmp/work" {
		t.Fatalf("Cwd = %q", s.Cwd)
	}
	if s.Title != "帮我加个功能" {
		t.Fatalf("Title = %q", s.Title)
	}
	if s.Messages != 2 {
		t.Fatalf("Messages = %d, want 2", s.Messages)
	}
	if s.Project != "-tmp-work" {
		t.Fatalf("Project = %q", s.Project)
	}
}

func TestListSortsByUpdatedAtDesc(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p1", "old.jsonl"),
		`{"type":"user","sessionId":"old","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"旧"}}`)
	writeJSONL(t, filepath.Join(root, "p1", "new.jsonl"),
		`{"type":"user","sessionId":"new","timestamp":"2026-11-01T00:00:00Z","message":{"role":"user","content":"新"}}`)

	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("条数 = %d", len(got))
	}
	if got[0].ID != "new" {
		t.Fatalf("应按更新时间倒序，首条 = %q", got[0].ID)
	}
}

// CLI 自己写进转录的标题行（终端 /rename、IDE 插件、--name）要比首条用户消息优先。
// 否则「在终端里改过名」的对话进了侧栏还是叫第一句话——用户会以为自己没改成。
func TestListPrefersCLICustomTitle(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p", "s1.jsonl"),
		`{"type":"user","cwd":"/tmp/work","sessionId":"s1","message":{"role":"user","content":"第一句话"}}`,
		`{"type":"custom-title","customTitle":"终端里改的名字","sessionId":"s1"}`,
		`{"type":"user","message":{"role":"user","content":"第二句话"}}`,
	)
	got, _ := List(root)
	if len(got) != 1 {
		t.Fatalf("条数 = %d", len(got))
	}
	if got[0].Title != "终端里改的名字" {
		t.Fatalf("Title = %q, want 终端里改的名字", got[0].Title)
	}
}

// 同一份转录可能有多行标题，以最后一行为准；custom-title 优先于 ai-title。
func TestListUsesLastTitleLine(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p", "s1.jsonl"),
		`{"type":"user","sessionId":"s1","message":{"role":"user","content":"第一句话"}}`,
		`{"type":"custom-title","customTitle":"改了一次","sessionId":"s1"}`,
		`{"type":"custom-title","customTitle":"又改了一次","sessionId":"s1"}`,
	)
	got, _ := List(root)
	if got[0].Title != "又改了一次" {
		t.Fatalf("Title = %q, want 又改了一次（取最后一行）", got[0].Title)
	}
}

// 找不到任何可当标题的正文时**留空**，绝不能拿文件名（= 会话 id）兜底。
//
// 用户截图报过两种「界面上显示一串 UUID」：只发了图片的对话（extractText 是空串），
// 以及新对话刚发出首条消息、CLI 还没把 user 行写进 jsonl 的那个窗口
// （`watchFirstTranscript` 正好在此时广播列表变更）。占位文案由前端决定
// （有内容 → 未命名，没有内容 → 新对话），后端只负责说「还没有标题」。
func TestListLeavesTitleEmptyWithoutUserText(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p", "only-id.jsonl"),
		`{"type":"assistant","timestamp":"2026-11-01T00:00:00Z","message":{"role":"assistant","content":"只有助手消息"}}`)

	got, _ := List(root)
	if len(got) != 1 {
		t.Fatalf("条数 = %d", len(got))
	}
	if got[0].Title != "" {
		t.Fatalf("Title = %q, 没有可命名的正文时应留空（不能回落成文件名）", got[0].Title)
	}
	if got[0].ID != "only-id" {
		t.Fatalf("ID = %q, id 本身仍然要有", got[0].ID)
	}
}

// 只发了图片的对话：消息要计数，标题留空（界面显示「未命名」）。
func TestListImageOnlyKeepsTitleEmpty(t *testing.T) {
	root := t.TempDir()
	id := "f540600e-8922-45f2-9594-bafe945be73b"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","cwd":"/tmp","sessionId":"`+id+`","timestamp":"2026-12-05T13:13:43Z","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAA"}}]}}`,
		`{"type":"assistant","sessionId":"`+id+`","timestamp":"2026-12-05T13:13:50Z","message":{"role":"assistant","content":[{"type":"text","text":"这张图没有任何内容"}]}}`,
	)
	got, _ := List(root)
	if len(got) != 1 {
		t.Fatalf("条数 = %d", len(got))
	}
	if got[0].Title != "" {
		t.Fatalf("Title = %q, 纯图片对话不能拿 id 当标题", got[0].Title)
	}
	if got[0].Messages != 2 {
		t.Fatalf("Messages = %d, want 2（图片提问与回答都算）", got[0].Messages)
	}
}

func TestExtractTextVariants(t *testing.T) {
	cases := []struct{ name, raw, want string }{
		{"string", `"hello"`, "hello"},
		{"blocks", `[{"type":"text","text":"a"},{"type":"tool_use"}]`, "a"},
		{"multi", `[{"type":"text","text":"a"},{"type":"text","text":"b"}]`, "a b"},
		{"empty", ``, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractText([]byte(tc.raw)); got != tc.want {
				t.Fatalf("extractText = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestTruncate(t *testing.T) {
	if got := truncate("一二三四五", 3); got != "一二三…" {
		t.Fatalf("truncate = %q", got)
	}
	if got := truncate("短", 10); got != "短" {
		t.Fatalf("不应截断: %q", got)
	}
}

func TestLoadTranscriptFiltersAndOrders(t *testing.T) {
	root := t.TempDir()
	id := "11111111-2222-4333-8444-555555555555"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"summary","summary":"s"}`,
		`{"type":"user","cwd":"/tmp/work","isSidechain":true,"message":{"role":"user","content":"subagent"}}`,
		`{"type":"user","isMeta":true,"message":{"role":"user","content":"meta"}}`,
		`{"type":"user","cwd":"/tmp/work","message":{"role":"user","content":"你好"}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"收到"}]}}`,
		`{"type":"file-history-snapshot","snapshot":{}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if tr.Cwd != "/tmp/work" {
		t.Fatalf("Cwd = %q", tr.Cwd)
	}
	if len(tr.Lines) != 2 {
		t.Fatalf("lines = %d: %s", len(tr.Lines), tr.Lines)
	}
	if !json.Valid(tr.Lines[0]) || !json.Valid(tr.Lines[1]) {
		t.Fatal("返回行必须是合法 JSON")
	}
	if _, err := LoadTranscript(root, "../etc/passwd"); err == nil {
		t.Fatal("非法 id 应报错")
	}
}

// 被 `absorbed_mid_turn` 吸收的插话**不写 user 行**，只留一条
// `type: "attachment"` 的 `queued_command`（实测 2.1.334，全库 54 条插话里 16 条
// 走这条）。类型白名单不认它的话，这类插话在回放里整条消失——用户看到的
// 就是「有些插话刷新后正常、有些会丢」。
func TestLoadTranscriptKeepsAbsorbedInterjection(t *testing.T) {
	root := t.TempDir()
	id := "44444444-5555-4666-8777-888888888888"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"来点新闻"}}`,
		`{"type":"queue-operation","operation":"enqueue"}`,
		`{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","content":"你是谁","commandUuid":"u-2"}`,
		`{"type":"attachment","uuid":"att-1","attachment":{"type":"queued_command","prompt":[{"type":"text","text":"你是谁"}],"source_uuid":"u-2","humanTurn":true}}`,
		`{"type":"attachment","uuid":"att-2","attachment":{"type":"deferred_tools_record","entries":[]}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"答"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var kept []string
	for _, line := range tr.Lines {
		var rec struct {
			Type string `json:"type"`
			UUID string `json:"uuid"`
		}
		if err := json.Unmarshal(line, &rec); err != nil {
			t.Fatalf("非法 JSON: %v", err)
		}
		kept = append(kept, rec.Type+"/"+rec.UUID)
	}
	// user 行 + queued_command + assistant；queue-operation 与别的 attachment 仍丢掉。
	want := []string{"user/u-1", "attachment/att-1", "assistant/"}
	if len(kept) != len(want) {
		t.Fatalf("保留行 = %v，期望 %v", kept, want)
	}
	for i := range want {
		if kept[i] != want[i] {
			t.Fatalf("保留行 = %v，期望 %v", kept, want)
		}
	}
}

// `/goal` 的目标状态只以 attachment 的形式存在（用户那句 `/goal …` 是另一条普通
// user 行）。类型白名单不认它的话，目标状态条**实时看得见、一刷新就没了**——
// 同一个「实时造得出来、回放造不出来」的坑（实测 2.1.337）。
func TestLoadTranscriptKeepsGoalStatus(t *testing.T) {
	root := t.TempDir()
	id := "55555555-6666-4777-8888-999999999999"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"/goal 分阶段找50篇新闻"}}`,
		`{"type":"attachment","uuid":"att-goal","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"分阶段找50篇新闻"}}`,
		// 别的 attachment 仍然丢掉：量可能不小，而且前端不渲染。
		`{"type":"attachment","uuid":"att-other","attachment":{"type":"deferred_tools_record","entries":[]}}`,
		`{"type":"assistant","uuid":"a-1","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var kept []string
	for _, line := range tr.Lines {
		var rec struct {
			Type string `json:"type"`
			UUID string `json:"uuid"`
		}
		if err := json.Unmarshal(line, &rec); err != nil {
			t.Fatalf("非法 JSON: %v", err)
		}
		kept = append(kept, rec.Type+"/"+rec.UUID)
	}
	want := []string{"user/u-1", "attachment/att-goal", "assistant/a-1"}
	if len(kept) != len(want) {
		t.Fatalf("保留行 = %v，期望 %v", kept, want)
	}
	for i := range want {
		if kept[i] != want[i] {
			t.Fatalf("保留行 = %v，期望 %v", kept, want)
		}
	}
}

// **`rendered[].content` 有两种形态，两种都必须能解**（实测 2.1.337）：
//
//	"content": "…"                  ← 绝大多数注入
//	"content": [{"type":"text",…}]  ← 插话（queued_command）
//
// 早先把它声明成 `string`，插话那一行**整行 unmarshal 失败**，`scanTranscript` 直接
// 丢掉它：用户亲手打的插话刷新之后消失，同一行里的 `attachment.source_uuid` 也跟着
// 没了。全库 422 份转录里 33 行踩到，全是 queued_command。
func TestLoadTranscriptKeepsInterjectionWithBlockRendered(t *testing.T) {
	root := t.TempDir()
	id := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"第一问"}}`,
		// 关键：rendered[0].content 是**块数组**，不是字符串。
		`{"type":"attachment","uuid":"att-1","attachment":{"type":"queued_command","prompt":[{"type":"text","text":"顺便跑一下 lint"}],"source_uuid":"u-2","humanTurn":true},"rendered":[{"content":[{"type":"text","text":"<system-reminder>\nThe user sent a new message while you were working:\n顺便跑一下 lint\n</system-reminder>"}]}],"renderedRole":"system"}`,
		`{"type":"assistant","uuid":"a-1","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var kept []string
	for _, line := range tr.Lines {
		var rec struct {
			Type string `json:"type"`
			UUID string `json:"uuid"`
		}
		if err := json.Unmarshal(line, &rec); err != nil {
			t.Fatalf("非法 JSON: %v", err)
		}
		kept = append(kept, rec.Type+"/"+rec.UUID)
	}
	want := []string{"user/u-1", "attachment/att-1", "assistant/a-1"}
	if len(kept) != len(want) {
		t.Fatalf("保留行 = %v，期望 %v（插话那一行不能被整行丢掉）", kept, want)
	}
	for i := range want {
		if kept[i] != want[i] {
			t.Fatalf("保留行 = %v，期望 %v", kept, want)
		}
	}
}

// 字符串形态的 `rendered[].content`（绝大多数注入）照旧能读出正文。
func TestInjectionBodyFromStringRendered(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"问"}}`,
		`{"type":"attachment","attachment":{"type":"instructions","files":[{"path":"/w/AGENTS.md"}]},"rendered":[{"content":"项目说明正文"}],"renderedRole":"user"}`,
	)
	body, err := LoadInjectionBody(root, id, 1)
	if err != nil {
		t.Fatalf("LoadInjectionBody: %v", err)
	}
	if body.Text != "项目说明正文" {
		t.Fatalf("正文 = %q", body.Text)
	}
	if body.Type != "instructions" || len(body.Files) != 1 {
		t.Fatalf("body = %+v", body)
	}
}

// **逐字重复的注入不进清单**：CLI 在上下文没变时也会重写 `environment`（实测一份
// 转录里 66 次、去重后只有 7 种）。滤掉之后，「这一轮没变化」就是 `Added` 为空——
// 前端据此什么都不画。
//
// 判据是「同类型 + 同正文在整个会话里出现过」：跨轮、跨间隔都算。只比紧邻的上一条
// 不够——实测那些重复往往被 `task_reminder` 之类的注入隔开。
func TestInjectionRepeatsCollapse(t *testing.T) {
	root := t.TempDir()
	id := "88888888-9999-4aaa-bbbb-cccccccccccc"
	env := `{"type":"attachment","renderedRole":"system","rendered":[{"content":"git: master"}],"attachment":{"type":"environment"}}`
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"一"}}`,
		env, env, env,
		// 中间隔一条别的注入：仍然算重复（见上面「跨间隔也折叠」的理由）。
		`{"type":"attachment","renderedRole":"system","rendered":[{"content":"今天"}],"attachment":{"type":"date"}}`,
		env,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var got []string
	for _, inj := range tr.InjectionSets[0].Added {
		got = append(got, inj.Type)
	}
	// 隔开也算重复：`environment` 的重复往往被别的注入隔开（实测 66 条里 27 条同一段
	// 文字，中间夹着 `task_reminder`）。只比紧邻的话那些全算新增，界面上还是几十行。
	if want := []string{"environment", "date"}; !slices.Equal(got, want) {
		t.Fatalf("清单 = %v，期望 %v（同类型同内容一律折叠）", got, want)
	}
	// 内容变了就是新的。
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"一"}}`,
		env,
		`{"type":"attachment","renderedRole":"system","rendered":[{"content":"git: dev"}],"attachment":{"type":"environment"}}`,
	)
	tr, err = LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if n := len(tr.InjectionSets[0].Added); n != 2 {
		t.Fatalf("内容变了之后的清单 = %d 条，期望 2", n)
	}
}

// 上下文注入（`attachment` + `rendered`）只下发**摘要**：类型、角色、正文字节数、
// 物理行号。正文本身不进 `Lines`——单条 `instructions` 就是整份 AGENTS.md（15 KB），
// 塞进 20k 行 / 16MB 的回放窗口会把用户的对话挤掉，而那个窗口是**从头部剪**的。
//
// 同时钉住三件事：行号与 `Rows` 同坐标系、`environment` 的逐字重复要折叠、
// 插话与 `prompt_snapshot` 不进来（它们各有自己的渲染路径）。
func TestLoadTranscriptInjectionSummaries(t *testing.T) {
	root := t.TempDir()
	id := "66666666-7777-4888-9999-aaaaaaaaaaaa"
	env := `{"type":"attachment","uuid":"att-env","renderedRole":"system","rendered":[{"content":"<system-reminder>\ngit: master\n</system-reminder>"}],"attachment":{"type":"environment"}}`
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"queue-operation","operation":"enqueue"}`,
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"问题"}}`,
		env,
		`{"type":"attachment","uuid":"att-skills","renderedRole":"system","rendered":[{"content":"技能清单正文"}],"attachment":{"type":"skill_listing","isInitial":true}}`,
		// 用户消息里的 AGENTS.md 全文：role 是 user，但**绝不能画成用户气泡**。
		`{"type":"attachment","uuid":"att-ctx","renderedRole":"user","rendered":[{"content":"AGENTS.md 全文"}],"attachment":{"type":"instructions"}}`,
		// 逐字重复的 environment → duplicate。
		env,
		// 这三种各有自己的通路，不算「注入」。
		`{"type":"attachment","uuid":"att-q","rendered":[{"content":"插话"}],"attachment":{"type":"queued_command","source_uuid":"u-2"}}`,
		`{"type":"attachment","uuid":"att-goal","attachment":{"type":"goal_status","condition":"条件"}}`,
		`{"type":"attachment","uuid":"att-snap","attachment":{"type":"prompt_snapshot","systemPrompt":["x"]}}`,
		`{"type":"assistant","uuid":"a-1","message":{"role":"assistant","content":[{"type":"text","text":"答"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var injs []Injection
	for _, set := range tr.InjectionSets {
		injs = append(injs, set.Added...)
	}
	// 全部落在第 0 轮（文件里只有一条 user 行）。
	if len(tr.InjectionSets) != 1 || tr.InjectionSets[0].Turn != 0 {
		t.Fatalf("分组 = %+v，期望只有 turn 0 一组", tr.InjectionSets)
	}
	got := []string{}
	for _, inj := range injs {
		got = append(got, fmt.Sprintf("%d/%s/%s/%d", inj.Row, inj.Type, inj.Role, inj.Size))
	}
	want := []string{
		// 物理行号：0 queue-operation、1 user、2 env、3 skill_listing、4 instructions、
		// 5 env（逐字重复的那条，**不进清单**）。
		// Size 是**正文的字节数**（不是字符数）：中文一个字 3 字节。
		"2/environment/system/48",
		"3/skill_listing/system/18",
		"4/instructions/user/16",
	}
	if len(got) != len(want) {
		t.Fatalf("注入摘要 = %v，期望 %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("注入摘要 = %v，期望 %v", got, want)
		}
	}
	// 摘要**不进**回放行：`Lines`/`Rows` 仍是原先那 4 条（user / 插话 / goal / assistant），
	// 行号不许漂移。
	if len(tr.Lines) != 4 || len(tr.Rows) != 4 {
		t.Fatalf("回放行数 = %d/%d，期望 4/4（摘要不能混进 Lines）", len(tr.Lines), len(tr.Rows))
	}
	if wantRows := []int{1, 6, 7, 9}; !slices.Equal(tr.Rows, wantRows) {
		t.Fatalf("Rows = %v，期望 %v（物理行号不能因为注入摘要而错位）", tr.Rows, wantRows)
	}
}

// 实时补读（`TailInjections`）：按轮分组，**空组也要回**——「这一轮没有新增」
// 本身是事实，前端据此决定不画任何东西。
//
// 实测 714 个后续轮里 60% 是这个形态（CLI 复用上一轮的 shape，不重写注入）。
func TestTailInjectionsGroupsByTurn(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-aaaa-bbbbbbbbbbbb"
	inject := func(row int, typ, body string) string {
		return fmt.Sprintf(`{"type":"attachment","uuid":"att-%d","renderedRole":"system","rendered":[{"content":%q}],"attachment":{"type":%q}}`, row, body, typ)
	}
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		// 轮 0：一次完整的首轮装配。
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"第一问"}}`,
		inject(1, "environment", "git: master"),
		inject(2, "skill_listing", "技能"),
		`{"type":"assistant","uuid":"a-1","message":{"role":"assistant","content":[{"type":"text","text":"答"}]}}`,
		// 工具回包也是一条 user 行，但它**不是一轮的开始**。
		`{"type":"user","uuid":"tr-1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}`,
		inject(3, "task_reminder", "任务提醒"),
		// 轮 1：**一条注入都没有**（复用上一轮）。
		`{"type":"user","uuid":"u-2","message":{"role":"user","content":"第二问"}}`,
		`{"type":"assistant","uuid":"a-2","message":{"role":"assistant","content":[{"type":"text","text":"答2"}]}}`,
	)
	sets, err := TailInjections(root, id, 4)
	if err != nil {
		t.Fatalf("TailInjections: %v", err)
	}
	if len(sets) != 2 {
		t.Fatalf("分组数 = %d，期望 2（%+v）", len(sets), sets)
	}
	// 工具回包不能把轮 0 切成两轮：三条注入都在 turn 0 里。
	if sets[0].Turn != 0 || len(sets[0].Added) != 3 {
		t.Fatalf("turn 0 = %+v，期望 3 条注入", sets[0])
	}
	if sets[1].Turn != 1 || len(sets[1].Added) != 0 {
		t.Fatalf("turn 1 = %+v，期望空组（沿用上一轮）", sets[1])
	}
	// wantTurns 截的是**末尾**几轮。
	sets, err = TailInjections(root, id, 1)
	if err != nil {
		t.Fatalf("TailInjections(1): %v", err)
	}
	if len(sets) != 1 || sets[0].Turn != 1 {
		t.Fatalf("wantTurns=1 时 = %+v，期望只留 turn 1", sets)
	}
	// **行号必须与该条注入自己的正文对得上**：提交前踩过 `defer total++` 的坑，
	// 整份清单错位一格，症状是每一行展开都拉到它**前一条**注入的正文
	// （MCP 说明显示子代理清单、技能清单显示 MCP 说明，最后一行落到
	// `prompt_snapshot` 上、压根没有 rendered，于是显示「正文不可用」）。
	for _, set := range sets {
		for _, inj := range set.Added {
			body, err := LoadInjectionBody(root, id, inj.Row)
			if err != nil {
				t.Fatalf("row %d 取不到正文: %v", inj.Row, err)
			}
			if body.Type != inj.Type {
				t.Fatalf("row %d 取到的是 %s 的正文，期望 %s（行号错位）", inj.Row, body.Type, inj.Type)
			}
		}
	}
}

// 正文按行号取（`LoadInjectionBody`）：摘要随转录走、正文展开时才拉。
//
// 按**行号**而不是类型名：同一类型一份转录里会出现几十次（`environment` 66 次），
// 按类型只能拿到最后一条，而用户点的可能是中间那条。
func TestLoadInjectionBodyByRow(t *testing.T) {
	root := t.TempDir()
	id := "99999999-aaaa-4bbb-cccc-dddddddddddd"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"问题"}}`,
		`{"type":"attachment","renderedRole":"system","rendered":[{"content":"第一段"}],"attachment":{"type":"environment"}}`,
		`{"type":"attachment","renderedRole":"user","rendered":[{"content":"# AGENTS\n规则正文"}],"attachment":{"type":"instructions","files":[{"path":"/w/AGENTS.md","type":"Project"},{"path":"/w/sub/AGENTS.md"}]}}`,
		`{"type":"attachment","renderedRole":"system","rendered":[{"content":"第二段"}],"attachment":{"type":"environment"}}`,
	)
	// 取**中间**那条环境（行 1），不是最后一条（行 3）——只按类型取会取错。
	body, err := LoadInjectionBody(root, id, 1)
	if err != nil {
		t.Fatalf("LoadInjectionBody: %v", err)
	}
	if body.Text != "第一段" || body.Type != "environment" {
		t.Fatalf("按行取 = %q/%q，期望「第一段」/environment", body.Text, body.Type)
	}
	// `instructions` 要带出它载入了哪些文件：「注入了哪几个文件」比「注入了多少字节」有用。
	body, err = LoadInjectionBody(root, id, 2)
	if err != nil {
		t.Fatalf("LoadInjectionBody(instructions): %v", err)
	}
	if body.Role != "user" {
		t.Fatalf("role = %q，期望 user", body.Role)
	}
	if want := []string{"/w/AGENTS.md", "/w/sub/AGENTS.md"}; !slices.Equal(body.Files, want) {
		t.Fatalf("files = %v，期望 %v", body.Files, want)
	}
	// 行号对不上（文件被压缩改写）：404，界面说「正文不可用」。
	if _, err := LoadInjectionBody(root, id, 99); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("越界行号 err = %v，期望 ErrTranscriptNotFound", err)
	}
	// 超长正文按**字符**截断（不是字节：中文一个字 3 字节，按字节切会切出半个字）。
	long := strings.Repeat("汉", maxInjectionBody+50)
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"问题"}}`,
		fmt.Sprintf(`{"type":"attachment","rendered":[{"content":%q}],"attachment":{"type":"hook_additional_context"}}`, long),
	)
	body, err = LoadInjectionBody(root, id, 1)
	if err != nil {
		t.Fatalf("LoadInjectionBody(long): %v", err)
	}
	if !body.Truncated || body.Total != maxInjectionBody+50 {
		t.Fatalf("超长正文 truncated=%v total=%d，期望 true/%d", body.Truncated, body.Total, maxInjectionBody+50)
	}
	if n := len([]rune(body.Text)); n != maxInjectionBody {
		t.Fatalf("截断后 %d 字符，期望 %d", n, maxInjectionBody)
	}
}

// 被中断（TaskStop）的子代理不写 <task-notification>，状态只留在 meta.json 的
// finished 里。不随转录下发的话，重开对话后它们永远停在「运行中」。
func TestLoadTranscriptIncludesSubagentStates(t *testing.T) {
	root := t.TempDir()
	id := "33333333-4444-4555-8666-777777777777"
	proj := filepath.Join(root, "p")
	writeJSONL(t, filepath.Join(proj, id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(proj, id, "subagents")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(sub, "agent-done.jsonl"), "")
	writeFile(t, filepath.Join(sub, "agent-done.meta.json"),
		`{"agentType":"general-purpose","description":"跑完了","toolUseId":"tu-1","finished":true}`)
	writeFile(t, filepath.Join(sub, "agent-killed.jsonl"), "")
	// 被中断的那份**没有 finished 字段**（不是 false，是压根不写）。
	writeFile(t, filepath.Join(sub, "agent-killed.meta.json"),
		`{"agentType":"general-purpose","description":"被打断","toolUseId":"tu-2"}`)
	// 坏文件只跳过它自己。
	writeFile(t, filepath.Join(sub, "agent-broken.meta.json"), `{not json`)

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	byAgent := map[string]SubagentState{}
	for _, s := range tr.Subagents {
		byAgent[s.AgentID] = s
	}
	if len(byAgent) != 2 {
		t.Fatalf("subagents = %+v", tr.Subagents)
	}
	if got := byAgent["done"]; !got.Finished || got.ToolUseID != "tu-1" || got.Description != "跑完了" {
		t.Fatalf("done = %+v", got)
	}
	if got := byAgent["killed"]; got.Finished || got.ToolUseID != "tu-2" {
		t.Fatalf("killed = %+v", got)
	}
}

// 后台子代理的用量只在 stdout 的 task_notification 里；主转录那条 notification 不带
// <usage>。重启后只能从子代理自己的转录恢复「用了多少 token / 跑了多久」。
func TestSubagentStatesRecoverUsageFromTranscript(t *testing.T) {
	root := t.TempDir()
	id := "88888888-9999-4aaa-8bbb-cccccccccccc"
	proj := filepath.Join(root, "p")
	writeJSONL(t, filepath.Join(proj, id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(proj, id, "subagents")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// 两次请求：只认**最后一条**带 usage 的 assistant（CLI 的 subagent_tokens 口径）。
	writeJSONL(t, filepath.Join(sub, "agent-usage.jsonl"),
		`{"type":"user","timestamp":"2026-01-02T00:00:00.000Z","message":{"role":"user","content":"think"}}`,
		`{"type":"assistant","timestamp":"2026-01-02T00:00:05.000Z","message":{"role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":0,"output_tokens":50},"content":[]}}`,
		`{"type":"assistant","timestamp":"2026-01-02T00:00:33.000Z","message":{"role":"assistant","usage":{"input_tokens":300,"cache_read_input_tokens":9000,"cache_creation_input_tokens":700,"output_tokens":500},"content":[]}}`,
	)
	writeFile(t, filepath.Join(sub, "agent-usage.meta.json"), `{"toolUseId":"tu-u","finished":true}`)

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if len(tr.Subagents) != 1 {
		t.Fatalf("subagents = %+v", tr.Subagents)
	}
	got := tr.Subagents[0]
	if got.Tokens != 10500 {
		t.Fatalf("tokens = %d, want 10500", got.Tokens)
	}
	if got.EndedAt != 1767312033000 { // 2026-01-02T00:00:33Z
		t.Fatalf("ended_at = %d", got.EndedAt)
	}
	// 没有任何 timestamp / usage 的转录不编数。
	writeJSONL(t, filepath.Join(sub, "agent-empty.jsonl"),
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"x"}]}}`,
	)
	tr, err = LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	for _, s := range tr.Subagents {
		if s.AgentID == "empty" && (s.Tokens != 0 || s.EndedAt != 0) {
			t.Fatalf("empty = %+v", s)
		}
	}
}

// 累计消耗与「最后一次请求」是两个数：界面报「花了多少」必须用前者。
// 实测一份 97 次请求的审查子代理：单次 232K、累计 16.4M（差 70 倍）。
// 同一条消息在流式阶段会写多行，按 message.id 去重，不能累加两三倍。
func TestSubagentTotalTokensSumsRequests(t *testing.T) {
	root := t.TempDir()
	id := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	proj := filepath.Join(root, "p")
	writeJSONL(t, filepath.Join(proj, id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(proj, id, "subagents")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	writeJSONL(t, filepath.Join(sub, "agent-sum.jsonl"),
		// 两次请求，各自的内容块分两行写（同一个 message.id）——去重要吃掉重复。
		`{"type":"assistant","message":{"id":"msg_a","role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":50},"content":[]}}`,
		`{"type":"assistant","message":{"id":"msg_a","role":"assistant","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":50},"content":[]}}`,
		`{"type":"assistant","message":{"id":"msg_b","role":"assistant","usage":{"input_tokens":300,"cache_read_input_tokens":9000,"cache_creation_input_tokens":700,"output_tokens":500},"content":[]}}`,
		// 不是 assistant / 没有 usage 的行不参与。
		`{"type":"user","message":{"role":"user","content":"x"}}`,
		`{"type":"assistant","message":{"id":"msg_c","role":"assistant","content":[{"type":"text","text":"no usage"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	var got SubagentState
	for _, s := range tr.Subagents {
		if s.AgentID == "sum" {
			got = s
		}
	}
	// msg_a: 100+900+50 = 1050（只算一次）；msg_b: 300+9000+700+500 = 10500。
	if got.TotalTokens != 11550 {
		t.Fatalf("total_tokens = %d, want 11550", got.TotalTokens)
	}
	// 单次口径保持不变（CLI 的 subagent_tokens 仍是 msg_b）。
	if got.Tokens != 10500 {
		t.Fatalf("tokens = %d, want 10500", got.Tokens)
	}
}

// 枚举以**转录文件**为准，不能只看 meta.json：meta 是 claude 收尾时才补全的，
// 进程被杀 / 会话被回收 / TaskStop 打断时可能只留下 jsonl——偏偏这些才是需要
// 「已结束」判定的（前端本来还挂在 running 上转圈）。
func TestSubagentStatesFromTranscriptWithoutMeta(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	proj := filepath.Join(root, "p")
	writeJSONL(t, filepath.Join(proj, id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(proj, id, "subagents")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// 只有 jsonl，没有 meta.json：末尾是中断标记。
	writeJSONL(t, filepath.Join(sub, "agent-nometa.jsonl"),
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"在跑"}],"stop_reason":null}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
	)
	// meta 坏掉的那条也要按转录算出来。
	writeJSONL(t, filepath.Join(sub, "agent-badmeta.jsonl"),
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"做完了"}],"stop_reason":"end_turn"}}`,
	)
	writeFile(t, filepath.Join(sub, "agent-badmeta.meta.json"), `{not json`)

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	byAgent := map[string]SubagentState{}
	for _, s := range tr.Subagents {
		byAgent[s.AgentID] = s
	}
	if len(byAgent) != 2 {
		t.Fatalf("subagents = %+v", tr.Subagents)
	}
	if got := byAgent["nometa"]; !got.Finished {
		t.Fatalf("没有 meta 但转录末尾是中断标记，应判收尾: %+v", got)
	}
	if got := byAgent["badmeta"]; !got.Finished {
		t.Fatalf("meta 坏掉时应回落到转录的 end_turn: %+v", got)
	}
}

// 没有 subagents 目录时不该报错（大多数对话都没有子代理）。
func TestLoadTranscriptWithoutSubagents(t *testing.T) {
	root := t.TempDir()
	id := "44444444-5555-4666-8777-888888888888"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	if len(tr.Subagents) != 0 {
		t.Fatalf("subagents = %+v", tr.Subagents)
	}
}

// 被 TaskStop 打断的子代理**既不写 meta.finished、也不写 <task-notification>**，
// 只剩转录末尾那条 `[Request interrupted by user]`。只看 meta 会让它永远「运行中」。
func TestSubagentStateFromTranscriptTail(t *testing.T) {
	root := t.TempDir()
	id := "55555555-6666-4777-8888-999999999999"
	proj := filepath.Join(root, "p")
	writeJSONL(t, filepath.Join(proj, id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(proj, id, "subagents")
	cases := []struct {
		agent string
		meta  string
		tail  []string
		want  bool
	}{
		{
			agent: "interrupted",
			meta:  `{"toolUseId":"tu-i"}`, // 没有 finished
			tail: []string{
				`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"在跑"}],"stop_reason":null}}`,
				`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
			},
			want: true,
		},
		{
			agent: "interruptedtool",
			meta:  `{"toolUseId":"tu-it"}`,
			tail: []string{
				`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}`,
			},
			want: true,
		},
		{
			agent: "naturally",
			meta:  `{"toolUseId":"tu-n"}`,
			tail: []string{
				`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"做完了"}],"stop_reason":"end_turn"}}`,
			},
			want: true,
		},
		{
			agent: "stillrunning",
			meta:  `{"toolUseId":"tu-r"}`,
			tail: []string{
				`{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read"}],"stop_reason":"tool_use"}}`,
			},
			want: false,
		},
	}
	for _, c := range cases {
		writeFile(t, filepath.Join(sub, "agent-"+c.agent+".jsonl"), "")
		if len(c.tail) > 0 {
			writeJSONL(t, filepath.Join(sub, "agent-"+c.agent+".jsonl"), c.tail...)
		}
		writeFile(t, filepath.Join(sub, "agent-"+c.agent+".meta.json"), c.meta)
	}

	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	got := map[string]bool{}
	for _, s := range tr.Subagents {
		got[s.AgentID] = s.Finished
	}
	for _, c := range cases {
		if got[c.agent] != c.want {
			t.Errorf("%s: finished = %v, want %v", c.agent, got[c.agent], c.want)
		}
	}
}

func TestLoadTranscriptKeepsTail(t *testing.T) {
	root := t.TempDir()
	id := "22222222-3333-4444-8555-666666666666"
	oldLines, oldBytes := maxTranscriptLines, maxTranscriptBytes
	maxTranscriptLines, maxTranscriptBytes = 2, 1<<20
	t.Cleanup(func() { maxTranscriptLines, maxTranscriptBytes = oldLines, oldBytes })
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"content":"one"}}`,
		`{"type":"user","message":{"content":"two"}}`,
		`{"type":"user","message":{"content":"three"}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(tr.Lines) != 2 || !tr.Truncated {
		t.Fatalf("lines=%d truncated=%v", len(tr.Lines), tr.Truncated)
	}
	if !strings.Contains(string(tr.Lines[1]), "three") {
		t.Fatalf("应保留最后一行: %s", tr.Lines)
	}
}

// /model 这类本地命令的回显会以 user 行落盘：不能当标题，也不该计入消息数。
func TestListSkipsLocalCommandEcho(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "-tmp-work", "cmd.jsonl"),
		`{"type":"user","cwd":"/tmp/work","sessionId":"cmd","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":[{"type":"text","text":"<local-command-stdout>Set model to `+"`cn:glm-5.3-flash`"+`</local-command-stdout>"}]}}`,
		`{"type":"user","cwd":"/tmp/work","sessionId":"cmd","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"帮我看看这个报错"}}`,
		`{"type":"assistant","cwd":"/tmp/work","sessionId":"cmd","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("应只有一条会话: %v", got)
	}
	if got[0].Title != "帮我看看这个报错" {
		t.Fatalf("标题应跳过本地命令回显，实际 %q", got[0].Title)
	}
	if got[0].Messages != 2 {
		t.Fatalf("消息数应为 2（命令回显不计），实际 %d", got[0].Messages)
	}
}

func TestIsLocalCommandEcho(t *testing.T) {
	yes := []string{
		"<local-command-stdout>Set model to `x`</local-command-stdout>",
		"<local-command-stderr>boom</local-command-stderr>",
		"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>",
	}
	no := []string{
		"",
		"hello",
		"<div>hi</div>",
		"帮我看下 <local-command-stdout> 这个标签",
		"<command-name>/model</command-name>\n这条是我想问的",
	}
	for _, v := range yes {
		if !isLocalCommandEcho(v) {
			t.Fatalf("应判定为命令回显: %q", v)
		}
	}
	for _, v := range no {
		if isLocalCommandEcho(v) {
			t.Fatalf("不应判定为命令回显: %q", v)
		}
	}
}

func TestLoadSubagentTranscriptReadsSidecar(t *testing.T) {
	root := t.TempDir()
	id := "33333333-4444-4555-8666-777777777777"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"delegate"}}`,
	)
	sub := filepath.Join(root, "p", id, "subagents")
	writeJSONL(t, filepath.Join(sub, "agent-abc123.jsonl"),
		`{"type":"user","isSidechain":true,"message":{"role":"user","content":[{"type":"text","text":"say hi"}]}}`,
		`{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}`,
		`{"type":"attachment","isSidechain":true,"message":{"content":""}}`,
	)
	meta := `{"agentType":"general-purpose","description":"probe child","toolUseId":"toolu_01","spawnDepth":1,"finished":true}`
	if err := os.WriteFile(filepath.Join(sub, "agent-abc123.meta.json"), []byte(meta), 0o644); err != nil {
		t.Fatalf("write meta: %v", err)
	}

	tr, err := LoadSubagentTranscript(root, id, "abc123")
	if err != nil {
		t.Fatalf("LoadSubagentTranscript: %v", err)
	}
	// sidechain 行是子代理转录的正文，必须保留（主转录则相反，要丢掉）。
	if len(tr.Lines) != 2 {
		t.Fatalf("lines = %d: %s", len(tr.Lines), tr.Lines)
	}
	if tr.Agent != "abc123" {
		t.Fatalf("Agent = %q", tr.Agent)
	}
	if tr.Meta == nil || tr.Meta.Description != "probe child" || !tr.Meta.Finished {
		t.Fatalf("meta = %+v", tr.Meta)
	}
}

func TestLoadSubagentTranscriptRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	id := "44444444-5555-4666-8777-888888888888"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), `{"type":"user","message":{"content":"x"}}`)
	for _, agent := range []string{"../etc/passwd", "a/b", "", "a b", strings.Repeat("x", 129)} {
		if _, err := LoadSubagentTranscript(root, id, agent); err == nil {
			t.Fatalf("agent=%q 应被拒绝", agent)
		}
	}
	// 会话 id 也要过白名单。
	if _, err := LoadSubagentTranscript(root, "../etc/passwd", "abc"); err == nil {
		t.Fatal("非法会话 id 应被拒绝")
	}
}

func TestLoadSubagentTranscriptMissingFile(t *testing.T) {
	root := t.TempDir()
	id := "55555555-6666-4777-8888-999999999999"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), `{"type":"user","message":{"content":"x"}}`)
	if _, err := LoadSubagentTranscript(root, id, "nope"); err != ErrTranscriptNotFound {
		t.Fatalf("err = %v, want ErrTranscriptNotFound", err)
	}
}

func TestWriteSessionZipIncludesSidecars(t *testing.T) {
	root := t.TempDir()
	id := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sub := filepath.Join(root, "p", id, "subagents")
	writeJSONL(t, filepath.Join(sub, "agent-a1.jsonl"), `{"type":"assistant","isSidechain":true,"message":{"content":[]}}`)
	if err := os.WriteFile(filepath.Join(sub, "agent-a1.meta.json"), []byte(`{"description":"子任务"}`), 0o644); err != nil {
		t.Fatalf("write meta: %v", err)
	}
	// 符号链接不应进包（可能指向工作区外）。
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o644); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(sub, "link.txt")); err != nil {
		t.Skipf("symlink 不可用: %v", err)
	}

	var buf bytes.Buffer
	if err := WriteSessionZip(&buf, root, id); err != nil {
		t.Fatalf("WriteSessionZip: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip: %v", err)
	}
	names := map[string]bool{}
	for _, f := range zr.File {
		names[f.Name] = true
	}
	for _, want := range []string{id + ".jsonl", id + "/subagents/agent-a1.jsonl", id + "/subagents/agent-a1.meta.json"} {
		if !names[want] {
			t.Fatalf("zip 缺少 %q，实际 %v", want, names)
		}
	}
	if names[id+"/subagents/link.txt"] {
		t.Fatal("符号链接不应进包")
	}
}

func TestSessionLogExists(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), `{"type":"user","message":{"content":"x"}}`)
	if !SessionLogExists(root, id) {
		t.Fatal("应判定存在")
	}
	if SessionLogExists(root, "88888888-9999-4aaa-8bbb-cccccccccccc") {
		t.Fatal("不存在的会话应返回 false")
	}
	if SessionLogExists(root, "../etc/passwd") {
		t.Fatal("非法 id 应返回 false")
	}
}

func TestLoadPreviewReadsTail(t *testing.T) {
	root := t.TempDir()
	id := "aaaaaaaa-1111-4222-8333-444444444444"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"第一个问题"}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"第一个回答"}]}}`,
		`{"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to x</local-command-stdout>"}}`,
		`{"type":"user","isSidechain":true,"message":{"role":"user","content":"子代理的问题"}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"工具输出"}]}}`,
		`{"type":"user","message":{"role":"user","content":"最后一个问题"}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"想"},{"type":"text","text":"最后一个回答"}]}}`,
	)
	p, err := LoadPreview(root, id)
	if err != nil {
		t.Fatalf("LoadPreview: %v", err)
	}
	if p.User != "最后一个问题" {
		t.Fatalf("User = %q", p.User)
	}
	if p.Assistant != "最后一个回答" {
		t.Fatalf("Assistant = %q", p.Assistant)
	}
}

// 回归（用户截图）：中断 → 重启进程 → 再发一条消息之后，转录里会多出一条
// `model:"<synthetic>"` + `No response requested.` 的合成 assistant 行。
// 它不是模型的回复：悬浮预览的「回复」一栏不该拿它来填。
func TestLoadPreviewSkipsSyntheticEmptyReply(t *testing.T) {
	root := t.TempDir()
	id := "cccccccc-1111-4222-8333-444444444444"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"第一个问题"}}`,
		`{"type":"assistant","message":{"role":"assistant","model":"hy4-flash-free","content":[{"type":"text","text":"第一个回答"}]}}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
		`{"type":"assistant","message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}`,
	)
	p, err := LoadPreview(root, id)
	if err != nil {
		t.Fatalf("LoadPreview: %v", err)
	}
	if p.Assistant != "第一个回答" {
		t.Fatalf("Assistant = %q（合成行不该顶掉真正的回复）", p.Assistant)
	}
}

func TestLoadPreviewOnlyReadsTail(t *testing.T) {
	root := t.TempDir()
	id := "bbbbbbbb-1111-4222-8333-444444444444"
	filler := strings.Repeat("x", 400)
	var lines []string
	lines = append(lines, `{"type":"user","message":{"content":"很早以前的问题"}}`)
	for i := 0; i < 400; i++ {
		lines = append(lines, `{"type":"assistant","message":{"content":[{"type":"text","text":"`+filler+`"}]}}`)
	}
	lines = append(lines, `{"type":"user","message":{"content":"最新的问题"}}`)
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), lines...)

	p, err := LoadPreview(root, id)
	if err != nil {
		t.Fatalf("LoadPreview: %v", err)
	}
	if p.User != "最新的问题" {
		t.Fatalf("User = %q（应该来自尾部，不是开头）", p.User)
	}
	if p.Assistant == "" || strings.Contains(p.Assistant, "很早以前") {
		t.Fatalf("Assistant = %q", p.Assistant)
	}
}

func TestLoadPreviewMissing(t *testing.T) {
	root := t.TempDir()
	if _, err := LoadPreview(root, "cccccccc-1111-4222-8333-444444444444"); err != ErrTranscriptNotFound {
		t.Fatalf("err = %v", err)
	}
	if _, err := LoadPreview(root, "../etc/passwd"); err != ErrTranscriptNotFound {
		t.Fatalf("非法 id 应被拒绝，得到 %v", err)
	}
}

// 回归：单行超长不能让整次回放失败。
//
// 一次带 base64 图片的 tool_result 或读大文件的返回就能让某行超过 8MB；
// 旧实现用 bufio.Scanner，ErrTooLong 直接让 LoadTranscript 返回错误，
// 前端拿到 500，整段历史一行都渲染不出来。
func TestLoadTranscriptSkipsOversizedLine(t *testing.T) {
	root := t.TempDir()
	big := `{"type":"user","message":{"role":"user","content":"` + strings.Repeat("A", 9<<20) + `"}}`
	writeJSONL(t, filepath.Join(root, "-tmp-work", "sess-big.jsonl"),
		`{"type":"user","cwd":"/tmp/work","message":{"role":"user","content":"第一条"}}`,
		big,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"最后一条"}]}}`,
	)

	got, err := LoadTranscript(root, "sess-big")
	if err != nil {
		t.Fatalf("超长行不应让整次回放失败: %v", err)
	}
	if len(got.Lines) != 2 {
		t.Fatalf("可回放行数 = %d, want 2（超长行应跳过，其余保留）", len(got.Lines))
	}
	if got.Cwd != "/tmp/work" {
		t.Fatalf("Cwd = %q", got.Cwd)
	}
}

// 回归：列表摘要不能只看头部 5000 行，也不能把子代理/系统提醒当主消息。
func TestListUsesWholeTranscriptForActivity(t *testing.T) {
	root := t.TempDir()
	lines := []string{
		`{"type":"user","cwd":"/tmp/work","sessionId":"sess-long","timestamp":"2026-11-16T01:00:00Z","message":{"role":"user","content":"第一条"}}`,
		// 子代理与系统提醒：不计消息数，更不能当标题。
		`{"type":"user","isSidechain":true,"timestamp":"2026-11-16T01:01:00Z","message":{"role":"user","content":"子代理的悄悄话"}}`,
		`{"type":"user","isMeta":true,"timestamp":"2026-11-16T01:02:00Z","message":{"role":"user","content":"系统提醒"}}`,
	}
	for i := 0; i < maxTitleScanLines+200; i++ {
		lines = append(lines, `{"type":"assistant","timestamp":"2026-11-16T02:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}`)
	}
	// 第 5200+ 行的时间戳远晚于头部：只有扫完整个文件才能看到。
	lines = append(lines, `{"type":"user","timestamp":"2026-11-17T09:30:00Z","message":{"role":"user","content":"很久以后的一句话"}}`)
	writeJSONL(t, filepath.Join(root, "-tmp-work", "sess-long.jsonl"), lines...)

	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("条数 = %d", len(got))
	}
	s := got[0]
	if s.Title != "第一条" {
		t.Fatalf("Title = %q, want 第一条（sidechain/meta 行不能当标题）", s.Title)
	}
	want := "2026-11-17T09:30:00Z"
	if s.UpdatedAt.Format("2006-01-02T15:04:05Z") != want {
		t.Fatalf("UpdatedAt = %v, want %s（不能被前 5000 行截断）", s.UpdatedAt, want)
	}
	// 3 条真实主消息 + 5200 条 assistant + 1 条尾部 user，sidechain/meta 不计。
	if s.Messages != 2+maxTitleScanLines+200 {
		t.Fatalf("Messages = %d, want %d", s.Messages, 2+maxTitleScanLines+200)
	}
}

// 回归：旁路文件过大只该少一个条目，不能终止整次打包。
//
// 旧实现把「超过 64MB」当错误上抛，WalkDir 立刻中止，WriteSessionZip 返回错误 ——
// 而响应头已经发出去了，用户拿到的是 HTTP 200 + 一个没有中央目录的坏 zip。
func TestExportSkipsOversizedSidecar(t *testing.T) {
	root := t.TempDir()
	const id = "sess-export"
	writeJSONL(t, filepath.Join(root, "-tmp-work", id+".jsonl"),
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
	)
	sidecarDir := filepath.Join(root, "-tmp-work", id, "subagents")
	if err := os.MkdirAll(sidecarDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sidecarDir, "agent-1.jsonl"), []byte(`{"type":"user"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 稀疏文件：不真写 65MB，只把长度撑过上限。
	huge := filepath.Join(sidecarDir, "agent-2.jsonl")
	f, err := os.Create(huge)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(int64(maxExportFileBytes) + 1); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	var buf bytes.Buffer
	if err := WriteSessionZip(&buf, root, id); err != nil {
		t.Fatalf("超大旁路文件不应让导出失败: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip 不可读（中央目录缺失？）: %v", err)
	}
	names := map[string]bool{}
	for _, f := range zr.File {
		names[f.Name] = true
	}
	if !names[id+".jsonl"] {
		t.Fatal("主转录缺失")
	}
	if !names[id+"/subagents/agent-1.jsonl"] {
		t.Fatal("小旁路文件缺失")
	}
	if names[id+"/subagents/agent-2.jsonl"] {
		t.Fatal("超大旁路文件不应进包")
	}
}

// fork 之后要等新转录落盘：网关靠 TranscriptPath 找到旧文件所在的 project 目录，
// 再只盯旁边那一个文件名。同 id 多份时必须给出最新的那份。
func TestTranscriptPathPrefersNewest(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	older := filepath.Join(root, "p-old", id+".jsonl")
	newer := filepath.Join(root, "p-new", id+".jsonl")
	writeJSONL(t, older, `{"type":"user","message":{"content":"x"}}`)
	writeJSONL(t, newer, `{"type":"user","message":{"content":"y"}}`)
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(older, old, old); err != nil {
		t.Fatal(err)
	}

	got, err := TranscriptPath(root, id)
	if err != nil {
		t.Fatal(err)
	}
	if got != newer {
		t.Fatalf("TranscriptPath = %q, want %q", got, newer)
	}
	// 非法 id 不能拼路径（和 SessionLogExists 同一条白名单）。
	if _, err := TranscriptPath(root, "../etc/passwd"); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("非法 id 应返回 ErrTranscriptNotFound，实际 %v", err)
	}
}

// 中断标记是 CLI 写的合成 user 行：既不是用户说的话，也不能当标题
// （否则「先按 Esc、再发消息」的对话在列表里叫 “[Request interrupted by user]”）。
func TestListSkipsInterruptMarker(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "-tmp-work", "it.jsonl"),
		`{"type":"user","cwd":"/tmp/work","sessionId":"it","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"[Request interrupted by user]"}}`,
		`{"type":"user","cwd":"/tmp/work","sessionId":"it","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"来点新闻"}}`,
		`{"type":"assistant","cwd":"/tmp/work","sessionId":"it","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]}}`,
	)
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("应只有一条会话: %v", got)
	}
	if got[0].Title != "来点新闻" {
		t.Fatalf("标题应跳过中断标记，实际 %q", got[0].Title)
	}
	if got[0].Messages != 2 {
		t.Fatalf("消息数应为 2（中断标记不计），实际 %d", got[0].Messages)
	}
}

// CLI 那句「没有需要回答的东西」的合成 assistant 行（`model:"<synthetic>"` +
// `No response requested.`）不是模型说的话：它既不该计数，也不能当预览的回复。
// 实测 2.1.346：中断 → 重启进程 → 再发一条消息之后它会被写进转录，而且**从不下发
// 实时流**（前端 `applyAssistant` 已经跳过它）。
func TestListSkipsSyntheticEmptyReply(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "-tmp-work", "se.jsonl"),
		`{"type":"user","cwd":"/tmp/work","sessionId":"se","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"来点新闻"}}`,
		`{"type":"user","cwd":"/tmp/work","sessionId":"se","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}`,
		`{"type":"assistant","cwd":"/tmp/work","sessionId":"se","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}`,
	)
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("应只有一条会话: %v", got)
	}
	if got[0].Messages != 1 {
		t.Fatalf("消息数应为 1（中断标记与合成回答都不计），实际 %d", got[0].Messages)
	}
}

func TestIsSyntheticEmptyReply(t *testing.T) {
	raw := func(s string) json.RawMessage { return json.RawMessage(s) }
	if !isSyntheticEmptyReply("<synthetic>", raw(`[{"type":"text","text":"No response requested."}]`)) {
		t.Fatal("合成行应被认出")
	}
	// 真正的回答里恰好是这句话：模型名不是 <synthetic>，照常显示。
	if isSyntheticEmptyReply("claude-sonnet-4", raw(`[{"type":"text","text":"No response requested."}]`)) {
		t.Fatal("真模型说的这句话不能被吞")
	}
	// 合成行但正文是别的（API Error 那类）：那不是这条，要显示。
	if isSyntheticEmptyReply("<synthetic>", raw(`[{"type":"text","text":"API Error: 429"}]`)) {
		t.Fatal("合成的报错消息不能被当成空回答")
	}
	// 带 thinking / 多个块的合成行不是这一种。
	if isSyntheticEmptyReply("<synthetic>", raw(`[{"type":"thinking","thinking":"想"},{"type":"text","text":"No response requested."}]`)) {
		t.Fatal("多块消息不算这一种")
	}
}

func TestIsInterruptMarker(t *testing.T) {
	yes := []string{
		"[Request interrupted by user]",
		"[Request interrupted by user for tool use]",
		"[Request interrupted: the session ended before this agent finished.]",
		"[Agent call interrupted: the process stopped]",
		"  [Request interrupted by user]  ",
	}
	no := []string{
		"",
		"[Request interrupted by user] 为什么会出现这句？",
		"来点新闻",
		"<local-command-stdout>x</local-command-stdout>",
	}
	for _, s := range yes {
		if !isInterruptMarker(s) {
			t.Errorf("应识别为中断标记: %q", s)
		}
	}
	for _, s := range no {
		if isInterruptMarker(s) {
			t.Errorf("不应识别为中断标记: %q", s)
		}
	}
}

// 后台任务结束时 CLI 会写一条普通 user 行（isMeta 是 null，绕过 sidechain/meta 过滤）。
// 它既不该算一条消息，也不能当会话标题——否则列表里会出现一条叫
// `<task-notification> <task-id>…` 的对话。
func TestIsTaskNotification(t *testing.T) {
	yes := []string{
		// 实测原样（后台命令被停止）。
		"<task-notification>\n<task-id>bv3vaq2qk</task-id>\n<tool-use-id>call_00_ET_og59i9eP45vid7zHTkFU2465</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>killed</status>\n<summary>Background command \"Run 529 mock server\" was stopped</summary>\n<note>…</note>\n</task-notification>",
		// 子代理完成的通知（带 <result>）。
		"<task-notification>\n<task-id>afcc941f067953058</task-id>\n<status>completed</status>\n<result>ok</result>\n</task-notification>",
	}
	no := []string{
		"",
		"hello",
		// 用户在正文里贴了这段 XML：前后还有自己的话，不能吞掉。
		"帮我看下这个：\n<task-notification>\n<task-id>x</task-id>\n</task-notification>",
		"<task-notification>缺结束标签",
		"<div>hi</div>",
	}
	for _, v := range yes {
		if !isTaskNotification(v) {
			t.Fatalf("应判定为任务通知: %q", v)
		}
	}
	for _, v := range no {
		if isTaskNotification(v) {
			t.Fatalf("不应判定为任务通知: %q", v)
		}
	}
}

// 附图注解：CLI 把图片的尺寸与坐标换算系数写成一行 user 消息给模型看。
// 转录里它带 isMeta（scanTranscript 已经丢掉），但**实时流上的同一帧没有 isMeta**
// （实测 2.1.330），前端靠 isImageAnnotation 挡；后端这里只是双保险：
// 万一哪天它不带 isMeta 落盘，也不能让列表标题变成一段英文坐标系说明。
func TestIsImageAnnotation(t *testing.T) {
	yes := []string{
		"[Image: source: /tmp/claude-777/x/images/1.png]",
		"[Image: original 2042x1406, displayed at 2000x1377. Multiply coordinates by 1.02 to map to original image.]",
		"  [Image: source: /tmp/a.png]  ",
		// 一条消息里连着好几张图。
		"[Image: source: /tmp/a.png][Image: source: /tmp/b.png]",
	}
	no := []string{
		"",
		"hello",
		// 用户自己打的话：后面还有正文。
		"[Image: source: /tmp/a.png] 这张怎么是歪的？",
		"[Image: 随便写的]",
		"[Image: original 加一",
	}
	for _, v := range yes {
		if !isImageAnnotation(v) {
			t.Errorf("应判定为附图注解: %q", v)
		}
	}
	for _, v := range no {
		if isImageAnnotation(v) {
			t.Errorf("不应判定为附图注解: %q", v)
		}
	}
}

// 以任务通知开头的对话，标题必须继续往后找真正的用户提问，而不是被那段 XML 占住。
func TestSummarizeSkipsTaskNotificationForTitle(t *testing.T) {
	dir := t.TempDir()
	id := "44444444-5555-4666-8777-888888888888"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"<task-notification>\n<task-id>x</task-id>\n<status>killed</status>\n</task-notification>"},"timestamp":"2026-01-01T00:00:00Z"}`,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"这条才是用户说的话"},"timestamp":"2026-01-01T00:00:01Z"}`,
	)
	s := summarize(path, "p")
	if s.Title != "这条才是用户说的话" {
		t.Fatalf("标题 = %q, want 用户的真问题", s.Title)
	}
	// 通知不算一条消息：只数后面那条提问。
	if s.Messages != 1 {
		t.Fatalf("消息数 = %d, want 1（任务通知不该计数）", s.Messages)
	}
}

// 压缩之后 CLI 会把摘要写成一条 user 行（`isCompactSummary` / `isVisibleInTranscriptOnly`）。
// 不挡的话压缩过一轮的对话在侧栏里会叫
// "This session is being continued from a previous conversation that ran out of…"。
func TestSummarizeSkipsCompactSummaryForTitle(t *testing.T) {
	dir := t.TempDir()
	id := "55555555-6666-4777-8888-999999999999"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"压缩前的问题"},"timestamp":"2026-01-01T00:00:00Z"}`,
		`{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"sessionId":"`+id+`","message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. …"},"timestamp":"2026-01-01T00:00:01Z"}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"继续"}]},"timestamp":"2026-01-01T00:00:02Z"}`,
	)
	s := summarize(path, "p")
	if s.Title != "压缩前的问题" {
		t.Fatalf("标题 = %q, want 压缩前的那句提问", s.Title)
	}
	// 续接提示不算一条消息：一条提问 + 一条回答。
	if s.Messages != 2 {
		t.Fatalf("消息数 = %d, want 2（续接提示不该计数）", s.Messages)
	}
}

// 压缩正好赶上用户发消息时，CLI 把续接提示与用户那句话拼成一条 user 行。
// 整条丢掉会吞掉用户的提问，整条显示就是一大段英文摘要——只留后半截。
func TestSummarizeCutsContinuationPrefix(t *testing.T) {
	dir := t.TempDir()
	id := "66666666-7777-4888-9999-aaaaaaaaaaaa"
	path := filepath.Join(dir, "p", id+".jsonl")
	text := "This session is being continued from a previous conversation that ran out of context.\n\n" +
		"Summary:\n1. Primary Request: 一大堆英文摘要\n\n" +
		"Continue the conversation from where it left off without asking the user any further questions. " +
		"Resume directly — do not acknowledge the summary, do not recap what was happening, " +
		"do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.\n\n" +
		"The messages after this summary are the most recent messages from before compaction, kept verbatim. " +
		"The summary was written without seeing them, so something it says has not happened yet may already have happened in them. 压缩之后接着干"
	writeJSONL(t, path,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":`+string(mustJSON(t, text))+`},"timestamp":"2026-01-01T00:00:00Z"}`,
	)
	s := summarize(path, "p")
	if s.Title != "压缩之后接着干" {
		t.Fatalf("标题 = %q, want 用户那半句", s.Title)
	}
	if s.Messages != 1 {
		t.Fatalf("消息数 = %d, want 1", s.Messages)
	}
}

// 消息数的口径不能被续接提示的过滤带偏：`tool_result` 与「只发了图片的提问」
// 抽出来的文本都是空串，但它们都是真实的一条消息。按「文本为空就不计数」写会把
// 它们一起抹掉——实测一份真实转录从 567 掉到 372。
func TestSummarizeCountsToolResultAndImageOnlyRows(t *testing.T) {
	dir := t.TempDir()
	id := "88888888-9999-4aaa-bbbb-cccccccccccc"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		// 用户提问
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"看看这张图"},"timestamp":"2026-01-01T00:00:00Z"}`,
		// 只发了一张图（没有 text block，extractText 是空串）
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAA"}}]},"timestamp":"2026-01-01T00:00:01Z"}`,
		// 工具回包（内容在 tool_result 里，extractText 取不到）
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"工具输出"}]},"timestamp":"2026-01-01T00:00:02Z"}`,
		// 续接提示（这条才不该计数）
		`{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"sessionId":"`+id+`","message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. …"},"timestamp":"2026-01-01T00:00:03Z"}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"看到了"}]},"timestamp":"2026-01-01T00:00:04Z"}`,
	)
	s := summarize(path, "p")
	if s.Messages != 4 {
		t.Fatalf("消息数 = %d, want 4（提问/图片/工具回包/回答；只有续接提示不计数）", s.Messages)
	}
	if s.Title != "看看这张图" {
		t.Fatalf("标题 = %q", s.Title)
	}
}

// 侧栏那一行的时间只认**用户自己说的话**：模型输出（助手正文 / 思考 / 工具回包 /
// 子代理）与 CLI 注入的提醒都不推进它。
//
// 症状（用户报的）：三条同时在跑的对话，侧栏三行「刚刚」来回洗牌。根因是列表的
// `last_message_at` 抄的是转录最后一行的时间，而那一行在一轮里几乎永远是工具回包。
// 实测一份真实转录里 tool_result 占 user 行的 97%，按它推进时间就等于按「模型调到
// 第几个工具」排序。
//
// 口径对齐 DSH 的 `sessionListMetadata.lastPromptAt`：只在
// `event.type === 'user/message' && data.source.kind === 'user'` 时推进。
func TestSummarizeTracksLastUserMessageNotModelOutput(t *testing.T) {
	dir := t.TempDir()
	id := "5b5b5b5b-1111-4222-8333-444444444444"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		// 10:00 用户说了第一句话。
		`{"type":"user","sessionId":"`+id+`","cwd":"/w","message":{"role":"user","content":"看看这个仓库"},"timestamp":"2026-12-04T10:00:00Z"}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"好的"}]},"timestamp":"2026-12-04T10:00:05Z"}`,
		// 之后模型自己跑了 9 分钟：工具调用 + 回包 + 思考，全都不该推进时间。
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"tool_use","id":"tu1","name":"Read"}]},"timestamp":"2026-12-04T10:03:00Z"}`,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"文件内容"}]},"timestamp":"2026-12-04T10:03:01Z"}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"thinking","thinking":"再查一下"}]},"timestamp":"2026-12-04T10:06:00Z"}`,
		// 后台任务通知也是 CLI 注入的 user 行，不算人说的话。
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"<task-notification>\n<task-id>b0zuipvpk</task-id>\n</task-notification>"},"timestamp":"2026-12-04T10:07:00Z"}`,
		// 子代理的行同理（isSidechain）。
		`{"type":"user","isSidechain":true,"sessionId":"`+id+`","message":{"role":"user","content":"子代理的悄悄话"},"timestamp":"2026-12-04T10:08:00Z"}`,
		// 最后一条助手正文：转录的 UpdatedAt 会走到这里。
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"查完了"}]},"timestamp":"2026-12-04T10:09:00Z"}`,
	)

	s := summarize(path, "p")
	wantUser := "2026-12-04T10:00:00Z"
	if got := s.LastUserMessageAt.Format("2006-01-02T15:04:05Z"); got != wantUser {
		t.Fatalf("LastUserMessageAt = %s, want %s（模型输出与注入行都不该推进它）", got, wantUser)
	}
	// UpdatedAt 仍是「最后一行」，它没被删掉、只是不再用于排序。
	wantAny := "2026-12-04T10:09:00Z"
	if got := s.UpdatedAt.Format("2006-01-02T15:04:05Z"); got != wantAny {
		t.Fatalf("UpdatedAt = %s, want %s（它仍是整份转录的最后活动）", got, wantAny)
	}
	// CreatedAt 是第一行，不是最后一行——否则「创建时间」永远等于「最后活动」，
	// 前端 max(created_at, last_message_at) 会退化成一个值。
	if got := s.CreatedAt.Format("2006-01-02T15:04:05Z"); got != wantUser {
		t.Fatalf("CreatedAt = %s, want %s", got, wantUser)
	}
}

// 只发了图片 / 附件、没有文字的提问**算用户说了话**（正文是空串，但时间要推进）；
// 只有 tool_result 的行不算。两者的 `extractText` 都是空串，必须按内容块类型分开。
func TestSummarizeImageOnlyCountsAsUserMessageButToolResultDoesNot(t *testing.T) {
	dir := t.TempDir()
	id := "6c6c6c6c-1111-4222-8333-444444444444"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"先问一句"},"timestamp":"2026-12-04T09:00:00Z"}`,
		// 只发图（没有 text block）
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAA"}}]},"timestamp":"2026-12-04T09:10:00Z"}`,
		// 工具回包：时间更晚，但不能推进
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"工具输出"}]},"timestamp":"2026-12-04T09:20:00Z"}`,
	)
	s := summarize(path, "p")
	want := "2026-12-04T09:10:00Z"
	if got := s.LastUserMessageAt.Format("2006-01-02T15:04:05Z"); got != want {
		t.Fatalf("LastUserMessageAt = %s, want %s（纯图片提问要算，tool_result 不算）", got, want)
	}
}

// 只有助手行 / 只有注入行的转录没有任何「用户说的话」：LastUserMessageAt 留零值，
// 由列表那边用 CreatedAt 兜底。**不能回落成 UpdatedAt**，那等于把模型输出算回来。
func TestSummarizeNoUserMessageLeavesZero(t *testing.T) {
	dir := t.TempDir()
	id := "7d7d7d7d-1111-4222-8333-444444444444"
	path := filepath.Join(dir, "p", id+".jsonl")
	writeJSONL(t, path,
		`{"type":"user","isMeta":true,"sessionId":"`+id+`","message":{"role":"user","content":"系统提醒"},"timestamp":"2026-12-04T09:00:00Z"}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"自言自语"}]},"timestamp":"2026-12-04T09:05:00Z"}`,
	)
	s := summarize(path, "p")
	if !s.LastUserMessageAt.IsZero() {
		t.Fatalf("LastUserMessageAt = %v, want 零值", s.LastUserMessageAt)
	}
	if got := s.CreatedAt.Format("2006-01-02T15:04:05Z"); got != "2026-12-04T09:00:00Z" {
		t.Fatalf("CreatedAt = %s, want 第一行的时间", got)
	}
}

func TestScanTranscriptDropsContinuationRows(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-aaaa-bbbbbbbbbbbb"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","cwd":"/tmp/work","message":{"role":"user","content":"你好"}}`,
		`{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. …"}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"收到"}]}}`,
	)
	tr, err := LoadTranscript(root, id)
	if err != nil {
		t.Fatalf("LoadTranscript: %v", err)
	}
	// 续接提示有 16KB，不在这里丢掉的话每次压缩都白传一遍。
	if len(tr.Lines) != 2 {
		t.Fatalf("lines = %d, want 2（续接提示不该回放）", len(tr.Lines))
	}
}

// 列表摘要有缓存：文件没变就不重扫。
//
// 这条不是优化洁癖：`GET /api/conversations` 每次都把 projectsDir 下**每一份**
// jsonl 从头解一遍（单份上限 20000 行），而归档/取消归档、打开对话、跨设备同步
// 后面都挂着一次列表重建——实测 40 份 × 20000 行要 2.2s，NAS 上只会更慢。
func TestListCachesUnchangedTranscripts(t *testing.T) {
	root := t.TempDir()
	writeJSONL(t, filepath.Join(root, "p", "s1.jsonl"),
		`{"type":"user","cwd":"/tmp/work","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)

	_, scansBefore := summaryStats()
	first, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	_, scansAfterFirst := summaryStats()
	if scansAfterFirst-scansBefore != 1 {
		t.Fatalf("首次应扫 1 份，实扫 %d", scansAfterFirst-scansBefore)
	}

	second, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, scansAfterSecond := summaryStats(); scansAfterSecond != scansAfterFirst {
		t.Fatalf("文件没变不该重扫：%d → %d", scansAfterFirst, scansAfterSecond)
	}
	if len(second) != 1 || second[0] != first[0] {
		t.Fatalf("命中缓存的结果应与首次一致：%+v vs %+v", second, first)
	}
}

// 转录是追加写的：追加一行之后 size 变了，必须重扫并反映出来。
func TestListRescansAfterAppend(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "p", "s1.jsonl")
	writeJSONL(t, path, `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`)
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := f.WriteString(`{"type":"assistant","timestamp":"2026-02-02T00:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"回答"}]}}` + "\n"); err != nil {
		t.Fatalf("append: %v", err)
	}
	f.Close()

	_, scansBefore := summaryStats()
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, scansAfter := summaryStats(); scansAfter-scansBefore != 1 {
		t.Fatalf("追加后应重扫 1 份，实扫 %d", scansAfter-scansBefore)
	}
	if len(got) != 1 || got[0].UpdatedAt.Year() != 2026 || got[0].UpdatedAt.Month() != time.February {
		t.Fatalf("摘要应重新算出新的更新时间：%+v", got)
	}
}

// 转录被删掉时缓存条目跟着清：否则同名文件重建（大小恰好相同）会拿到旧摘要。
func TestListPrunesCacheForMissingFiles(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "p", "s1.jsonl")
	writeJSONL(t, path, `{"type":"user","sessionId":"s1","message":{"role":"user","content":"第一句"}}`)
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	if cached := cachedUnder(root); cached == 0 {
		t.Fatal("首次扫描后应有缓存")
	}
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove: %v", err)
	}
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("文件删掉后不应再列出：%+v", got)
	}
	if left := cachedUnder(root); left != 0 {
		t.Fatalf("删掉的文件应从缓存里清掉，还剩 %d 条", left)
	}
}

// cachedUnder 数这个目录下的缓存条目（同包测试用；别的用例的临时目录不算）。
func cachedUnder(dir string) int {
	prefix := filepath.Clean(dir) + string(filepath.Separator)
	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	n := 0
	for p := range summaryCache.m {
		if strings.HasPrefix(p, prefix) {
			n++
		}
	}
	return n
}

// 保留 mtime 的整文件替换（`rsync -a` / `cp -p` / `tar -x -p` 从备份恢复同名转录）
// 会得到一个「看起来没变」的文件：mtime 与 size 都可能与旧内容一致。只按这两项判缓存，
// 侧栏那份标题与消息数会一直是旧的，直到文件再变或进程重启。
func TestListRescansWhenContentReplacedKeepingMtime(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "p", "s1.jsonl")
	first := `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第一句"}}`
	writeJSONL(t, path, first)
	if _, err := List(root); err != nil {
		t.Fatalf("List: %v", err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	// 同一长度、把时间戳改回原样：这是备份恢复的典型形态。
	second := `{"type":"user","sessionId":"s1","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"第二句"}}`
	if len(second) != len(first) {
		t.Fatalf("测试前提：两段内容长度必须一致（%d vs %d）", len(second), len(first))
	}
	if err := os.WriteFile(path, []byte(second+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}

	_, scansBefore := summaryStats()
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, scansAfter := summaryStats(); scansAfter-scansBefore != 1 {
		t.Fatalf("mtime+size 相同但内容被换掉时必须重扫，实扫 %d", scansAfter-scansBefore)
	}
	if len(got) != 1 || got[0].Title != "第二句" {
		t.Fatalf("摘要应反映新内容：%+v", got)
	}
}

// 删除对话要连磁盘上的转录一起删：主 jsonl + 会话目录（子代理转录、插话记账）。
// 只写墓碑的话磁盘上会一直躺着几百 KB 的历史，而且它仍然会被 history.List 列出来。
func TestDeleteTranscriptRemovesMainAndSessionDir(t *testing.T) {
	root := t.TempDir()
	id := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	path := filepath.Join(root, "p", id+".jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"`+id+`","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"你好"}}`)
	// 会话目录：子代理转录 + 插话记账。
	writeJSONL(t, filepath.Join(root, "p", id, "subagents", "agent-x1.jsonl"),
		`{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"子代理"}]}}`)
	writeJSONL(t, filepath.Join(root, "p", id, "interjections.jsonl"),
		`{"uuid":"u-1"}`)

	if err := DeleteTranscript(root, id); err != nil {
		t.Fatalf("DeleteTranscript: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("主转录应被删除，stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "p", id)); !os.IsNotExist(err) {
		t.Fatalf("会话目录应被删除，stat err = %v", err)
	}
	if TranscriptExists(root, id) {
		t.Fatal("删完之后 TranscriptExists 应为 false")
	}
	got, err := List(root)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("删除后列表里不该再有它: %+v", got)
	}
}

// 没有转录（空对话）不是错误：那种对话只有一条元数据，调用方按成功处理。
func TestDeleteTranscriptMissingIsNotFound(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "p"), 0o755); err != nil {
		t.Fatal(err)
	}
	err := DeleteTranscript(root, "11111111-2222-4333-8444-555555555555")
	if !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("没有转录应回 ErrTranscriptNotFound，实际 %v", err)
	}
	// projects 目录本身不存在同理（还没起过任何会话）。
	err = DeleteTranscript(filepath.Join(root, "nope"), "11111111-2222-4333-8444-555555555555")
	if !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("projects 目录不存在应回 ErrTranscriptNotFound，实际 %v", err)
	}
}

// 同 id 在多份 project 目录下都有转录（cwd 变过）：全部删掉，
// 只删 findTranscript 挑中的那一份等于「删了还在历史里」。
func TestDeleteTranscriptRemovesAllProjectCopies(t *testing.T) {
	root := t.TempDir()
	id := "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
	writeJSONL(t, filepath.Join(root, "p1", id+".jsonl"),
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"旧目录"}}`)
	writeJSONL(t, filepath.Join(root, "p2", id+".jsonl"),
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"新目录"}}`)
	if err := DeleteTranscript(root, id); err != nil {
		t.Fatalf("DeleteTranscript: %v", err)
	}
	for _, p := range []string{"p1", "p2"} {
		if _, err := os.Stat(filepath.Join(root, p, id+".jsonl")); !os.IsNotExist(err) {
			t.Fatalf("%s 下的转录应被删除，stat err = %v", p, err)
		}
	}
}

// 非法 id 不能拼进路径：只接受字母数字与 '-' '_'（与 findTranscript 同一道闸）。
func TestDeleteTranscriptRejectsBadID(t *testing.T) {
	root := t.TempDir()
	victim := filepath.Join(root, "p", "victim.jsonl")
	writeJSONL(t, victim, `{"type":"user","message":{"role":"user","content":"别删我"}}`)
	if err := DeleteTranscript(root, "../p/victim"); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("非法 id 应被拒，实际 %v", err)
	}
	if _, err := os.Stat(victim); err != nil {
		t.Fatalf("别的文件不该被动到: %v", err)
	}
}

// 残骸列表要报「能腾出多少」：主转录 + 会话目录整棵树（子代理转录也算）。
func TestTranscriptSizeCountsMainAndSessionDir(t *testing.T) {
	root := t.TempDir()
	id := "dddddddd-2222-4333-8444-555555555555"
	main := `{"type":"user","sessionId":"` + id + `","message":{"role":"user","content":"你好"}}`
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), main)
	sub := `{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"子代理"}]}}`
	writeJSONL(t, filepath.Join(root, "p", id, "subagents", "agent-x1.jsonl"), sub)

	got := TranscriptSize(root, id)
	want := int64(len(main) + 1 + len(sub) + 1) // 每行都带一个换行
	if got != want {
		t.Fatalf("体积 = %d，应为 %d", got, want)
	}

	// 同 id 在多份 project 目录下都有转录时全部计入（q 目录下只有主转录）。
	writeJSONL(t, filepath.Join(root, "q", id+".jsonl"), main)
	if got, want := TranscriptSize(root, id), want+int64(len(main)+1); got != want {
		t.Fatalf("多份副本应累加，得到 %d（应为 %d）", got, want)
	}

	// 不存在 / 非法 id 都是 0，不报错。
	if got := TranscriptSize(root, "eeeeeeee-2222-4333-8444-555555555555"); got != 0 {
		t.Fatalf("不存在的会话应为 0，得到 %d", got)
	}
	if got := TranscriptSize(root, "../p/victim"); got != 0 {
		t.Fatalf("非法 id 应为 0，得到 %d", got)
	}
}

func TestTailGoalStatusesReadsTailOnly(t *testing.T) {
	root := t.TempDir()
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	// 前面塞一大段无关内容，证明它不会被「需要读完全文」才算对。
	filler := make([]string, 0, 200)
	for i := 0; i < 200; i++ {
		filler = append(filler, `{"type":"assistant","uuid":"a-`+strconv.Itoa(i)+`","message":{"content":[{"type":"text","text":"`+strings.Repeat("x", 400)+`"}]}}`)
	}
	lines := append(filler,
		`{"type":"attachment","uuid":"att-set","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"找1篇新闻"}}`,
		`{"type":"attachment","uuid":"att-met","timestamp":"2026-12-06T06:00:48.997Z","attachment":{"type":"goal_status","met":true,"condition":"找1篇新闻","reason":"找到了","iterations":1,"tokens":1156}}`,
	)
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"), lines...)

	got, err := TailGoalStatuses(root, id, 64<<10, 8)
	if err != nil {
		t.Fatalf("TailGoalStatuses: %v", err)
	}
	// sentinel 那条是「设目标」的回执，不返回；只有判定结果。
	if len(got) != 1 {
		t.Fatalf("拿到 %d 条，期望 1 条：%v", len(got), got)
	}
	if !strings.Contains(string(got[0]), `"met":true`) {
		t.Fatalf("返回的不是达成那条: %s", got[0])
	}
}

func TestTailGoalStatusesIncludesHookSummaryWithErrors(t *testing.T) {
	root := t.TempDir()
	id := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		// 正常的 Stop hook 每轮都会写一条空的，补回去只会刷一串空提示。
		`{"type":"system","subtype":"stop_hook_summary","hookErrors":[],"timestamp":"2026-12-06T06:00:49.001Z"}`,
		`{"type":"system","subtype":"stop_hook_summary","hookErrors":["JSON validation failed"],"timestamp":"2026-12-06T06:00:50.001Z"}`,
	)
	got, err := TailGoalStatuses(root, id, 64<<10, 8)
	if err != nil {
		t.Fatalf("TailGoalStatuses: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("拿到 %d 条，期望只补带错误那条：%v", len(got), got)
	}
	if !strings.Contains(string(got[0]), "JSON validation failed") {
		t.Fatalf("补回来的不是带错误那条: %s", got[0])
	}
}

func TestTailGoalStatusesEmptyWhenNothingAtTail(t *testing.T) {
	root := t.TempDir()
	id := "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","uuid":"u-1","message":{"role":"user","content":"你好"}}`,
	)
	got, err := TailGoalStatuses(root, id, 64<<10, 8)
	if err != nil {
		t.Fatalf("TailGoalStatuses: %v", err)
	}
	// 没有 goal 就是空——前端据此不补任何横幅，也不该报错。
	if len(got) != 0 {
		t.Fatalf("期望空，实际 %v", got)
	}
}

// 列表要给每条转录带上**文件 mtime**：保留期倒计时只认它（claude 的 sweep 按 mtime
// 判定，见 docs/pitfalls/persistence-replay 4.4.2）。
//
// 关键是「每次 List 都按当次 stat 覆盖」：内容没变（命中摘要缓存）时 mtime 仍可能
// 是新值（touch 一下就是），从缓存里带就会让倒计时停在旧值上。
func TestListReportsFileModTime(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "p", "s1.jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"s1","cwd":"/w","timestamp":"2025-03-04T05:06:07Z","message":{"role":"user","content":"你好"}}`,
	)
	old := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}

	got, err := List(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("条数 = %d", len(got))
	}
	// 文件系统精度可能低于秒，给一秒容差。
	if diff := got[0].FileModTime.Sub(old); diff < -time.Second || diff > time.Second {
		t.Fatalf("FileModTime = %v, want ≈ %v", got[0].FileModTime, old)
	}
	// 它不能是内容里的时间戳：那个是「最后一行写的是什么时刻」，与「文件最后一次
	// 被谁 write/touch」不是一回事（助手行追加会 touch 文件而不改用户消息时间）。
	if got[0].FileModTime.Equal(got[0].UpdatedAt) || got[0].FileModTime.Equal(got[0].CreatedAt) {
		t.Fatalf("FileModTime = %v 落回了内容时间戳（UpdatedAt=%v CreatedAt=%v）",
			got[0].FileModTime, got[0].UpdatedAt, got[0].CreatedAt)
	}

	// 只 touch、内容一字不改：摘要会命中缓存，但 mtime 必须跟着变。
	newer := old.Add(30 * 24 * time.Hour)
	if err := os.Chtimes(path, newer, newer); err != nil {
		t.Fatal(err)
	}
	again, err := List(root)
	if err != nil {
		t.Fatal(err)
	}
	if diff := again[0].FileModTime.Sub(newer); diff < -time.Second || diff > time.Second {
		t.Fatalf("touch 之后 FileModTime = %v, want ≈ %v（不能从摘要缓存里带旧值）", again[0].FileModTime, newer)
	}
}

// 续期只动文件 mtime，一个字节都不往转录里写。
//
// claude 的 sweep 按 mtime 判定（见坑库 persistence-replay 4.4.2），所以这是唯一
// 正确的做法；往转录里追加一行「touch」会在用户的历史里造出一条假消息。
func TestExtendTranscriptOnlyTouchesMtime(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "p", "s1-session.jsonl")
	writeJSONL(t, path,
		`{"type":"user","sessionId":"s1-session","cwd":"/w","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"你好"}}`,
	)
	old := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	if err := ExtendTranscript(root, "s1-session", now); err != nil {
		t.Fatalf("ExtendTranscript: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if d := info.ModTime().Sub(now); d < -time.Second || d > time.Second {
		t.Fatalf("mtime = %v, want ≈ %v", info.ModTime(), now)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("转录内容被改了（续期不该往用户的历史里写东西）")
	}
}

// 没有转录的条目（空对话 / 已被 claude 清掉的空壳）没有可续期的文件：
// 必须回 ErrTranscriptNotFound，让网关回 404，而不是报一句「已续期」。
func TestExtendTranscriptMissing(t *testing.T) {
	root := t.TempDir()
	if err := ExtendTranscript(root, "nope-missing", time.Now()); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("err = %v, want ErrTranscriptNotFound", err)
	}
}

// 非法会话 id 不能拼进文件路径：续期与取标题都按「转录不存在」拒绝。
func TestExtendAndTitleRejectInvalidSessionID(t *testing.T) {
	root := t.TempDir()
	if err := ExtendTranscript(root, "../../etc/passwd", time.Now()); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("ExtendTranscript 非法 id: %v", err)
	}
	if _, _, _, err := TitleMessages(root, "../../etc/passwd", 1<<20); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("TitleMessages 非法 id: %v", err)
	}
}

// 后台任务通知不是用户消息：预览里不能把它当成「用户」那一栏。
func TestLoadPreviewIgnoresTaskNotification(t *testing.T) {
	root := t.TempDir()
	id := "44444444-5555-6666-8777-888888888888"
	writeJSONL(t, filepath.Join(root, "p", id+".jsonl"),
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"帮我跑一下"}}`,
		`{"type":"user","sessionId":"`+id+`","message":{"role":"user","content":"<task-notification>\n<task-id>x</task-id>\n</task-notification>"}}`,
		`{"type":"assistant","sessionId":"`+id+`","message":{"role":"assistant","content":[{"type":"text","text":"完成了"}]}}`,
	)
	p, err := LoadPreview(root, id)
	if err != nil {
		t.Fatalf("LoadPreview: %v", err)
	}
	if p.User != "帮我跑一下" {
		t.Fatalf("User = %q，后台任务通知不该覆盖它", p.User)
	}
}
