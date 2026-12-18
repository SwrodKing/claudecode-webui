package conversation

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTouchRenameArchiveDeleteAndReload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(s.List()); n != 0 {
		t.Fatalf("空存储应有 0 条记录，得到 %d", n)
	}
	if err := s.Touch("id-1", "/work/a"); err != nil {
		t.Fatal(err)
	}
	if err := s.Touch("id-2", "/work/a"); err != nil {
		t.Fatal(err)
	}
	// 确保 id-2 更晚（LastActive 只前进不后退，两次 Touch 之间有间隔才看得出先后）。
	time.Sleep(2 * time.Millisecond)
	if err := s.Touch("id-2", "/work/a"); err != nil {
		t.Fatal(err)
	}
	first, _ := s.Get("id-1")
	second, ok := s.Get("id-2")
	if !ok || !second.LastActive.After(first.LastActive) {
		t.Fatalf("id-2 应比 id-1 更晚打开: %v vs %v", second.LastActive, first.LastActive)
	}
	if err := s.Rename("id-2", "  自定义标题  "); err != nil {
		t.Fatal(err)
	}
	if err := s.SetArchived("id-2", true); err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get("id-2"); !rec.Archived {
		t.Fatal("归档没有落库")
	}
	if err := s.SetArchived("id-2", false); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("id-1"); err != nil {
		t.Fatal(err)
	}
	if err := s.Rename("missing", "x"); err != ErrNotFound {
		t.Fatalf("Rename missing = %v", err)
	}

	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	rec, ok := again.Get("id-2")
	if !ok || rec.Title != "自定义标题" || rec.LastActive.IsZero() {
		t.Fatalf("reload = %+v, %v", rec, ok)
	}
	if rec, ok := again.Get("id-1"); !ok || !rec.Deleted {
		t.Fatalf("删除墓碑未持久化: %+v, %v", rec, ok)
	}
}

// Touch 只记「打开」，不推进侧栏显示/排序用的 LastMessageAt。
//
// 这是「打开历史对话不该把它变刚刚、也不该把它顶到最前」的根：两者必须是两条
// 独立的时间轴（对齐 DSH 的 `api-session/activity`，只在用户发消息时发射）。
func TestTouchDoesNotAdvanceMessageTime(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)
	if err := s.Ensure(Record{ID: "a", Cwd: "/work", CreatedAt: at, LastActive: at, LastMessageAt: at}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	if err := s.Touch("a", "/work"); err != nil {
		t.Fatal(err)
	}
	rec, ok := s.Get("a")
	if !ok {
		t.Fatal("记录丢了")
	}
	if !rec.LastMessageAt.Equal(at) {
		t.Fatalf("Touch 不该推进 LastMessageAt: %v", rec.LastMessageAt)
	}
	if !rec.LastActive.After(at) {
		t.Fatalf("Touch 应该推进 LastActive: %v", rec.LastActive)
	}
}

// NoteMessage 推进 LastMessageAt（侧栏显示/排序），并且只前进不后退。
func TestNoteMessageAdvancesAndNeverRewinds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	first := time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC)
	second := first.Add(time.Hour)
	if err := s.Ensure(Record{ID: "a", Cwd: "/work", CreatedAt: first}); err != nil {
		t.Fatal(err)
	}
	if err := s.NoteMessage("a", second); err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get("a"); !rec.LastMessageAt.Equal(second) {
		t.Fatalf("LastMessageAt = %v, want %v", rec.LastMessageAt, second)
	}
	// 更早的时间戳（转录与本地时钟各有偏差）不能把列表时间拉回去。
	if err := s.NoteMessage("a", first); err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get("a"); !rec.LastMessageAt.Equal(second) {
		t.Fatalf("LastMessageAt 倒退了: %v", rec.LastMessageAt)
	}
	// 记录不存在时什么都不做：造记录会留下 resume 不起来的幽灵条目。
	if err := s.NoteMessage("ghost", second); !errors.Is(err, ErrNotFound) {
		t.Fatalf("NoteMessage(ghost) = %v, want ErrNotFound", err)
	}
	if _, ok := s.Get("ghost"); ok {
		t.Fatal("NoteMessage 不该凭空造记录")
	}

	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if rec, ok := again.Get("a"); !ok || !rec.LastMessageAt.Equal(second) {
		t.Fatalf("LastMessageAt 没有持久化: %+v, %v", rec, ok)
	}
}

func TestSetPinned(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Touch("a", "/work"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetPinned("a", true); err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get("a"); !rec.Pinned {
		t.Fatal("置顶没有落库")
	}
	// 置顶只是排序偏好，不碰两条时间轴里的任何一条。
	if rec, _ := s.Get("a"); !rec.LastMessageAt.IsZero() || rec.LastActive.IsZero() {
		t.Fatalf("置顶不该改时间戳: %+v", rec)
	}
	// Ensure 只补空字段，不能把用户状态冲掉。
	if err := s.Ensure(Record{ID: "a", Cwd: "/work"}); err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get("a"); !rec.Pinned {
		t.Fatalf("Ensure 覆盖了置顶: %+v", rec)
	}

	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if rec, ok := again.Get("a"); !ok || !rec.Pinned {
		t.Fatalf("置顶没有持久化: %+v, %v", rec, ok)
	}
	if err := again.SetPinned("missing", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("SetPinned missing = %v", err)
	}
}

// UpdateMeta 记下这条对话用的模型（provider / model / effort），并跟着记录落盘。
//
// 这条原来挂在 `LastFor` 上（它顺手验证了「同工作区的子目录也能命中」）。`LastFor`
// 已删（首屏恢复改读 localStorage，它没有生产调用方），这里改用 `Get` 直接钉住
// 元数据本身——那才是这条用例真正关心的东西。
func TestUpdateMetaPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Touch("b", "/work/sub"); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateMeta("b", "p", "m", "high"); err != nil {
		t.Fatal(err)
	}
	rec, ok := s.Get("b")
	if !ok || rec.Provider != "p" || rec.Model != "m" || rec.Effort != "high" {
		t.Fatalf("UpdateMeta = %+v, %v", rec, ok)
	}
	if err := s.UpdateMeta("missing", "p", "m", "high"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UpdateMeta missing = %v", err)
	}

	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if rec, ok := again.Get("b"); !ok || rec.Model != "m" {
		t.Fatalf("元数据没有持久化: %+v, %v", rec, ok)
	}
}

func TestEnsureDoesNotOverwriteUserState(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Touch("id", "/work"); err != nil {
		t.Fatal(err)
	}
	if err := s.Rename("id", "keep"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetArchived("id", true); err != nil {
		t.Fatal(err)
	}
	if err := s.Ensure(Record{ID: "id", Cwd: "/work", Title: "history", Archived: false, LastActive: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, _ := s.Get("id")
	if rec.Title != "keep" || !rec.Archived {
		t.Fatalf("Ensure 覆盖了用户状态: %+v", rec)
	}
}

func TestSetUsage(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "conversations.json")
	st, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := st.Touch("c1", "/w"); err != nil {
		t.Fatalf("Touch: %v", err)
	}

	usage := json.RawMessage(`{"contextTokens":9312,"contextWindow":200000,"apiMs":22}`)
	if err := st.SetUsage("c1", usage); err != nil {
		t.Fatalf("SetUsage: %v", err)
	}
	// 重新打开：必须从磁盘读回来
	st2, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	rec, ok := st2.Get("c1")
	if !ok {
		t.Fatal("记录丢失")
	}
	// 落盘用的是缩进格式，比较语义而不是字节
	var got, want map[string]any
	if err := json.Unmarshal(rec.Usage, &got); err != nil {
		t.Fatalf("usage 不是合法 JSON: %v", err)
	}
	if err := json.Unmarshal(usage, &want); err != nil {
		t.Fatalf("want 不是合法 JSON: %v", err)
	}
	if len(got) != len(want) || got["contextTokens"] != want["contextTokens"] || got["apiMs"] != want["apiMs"] {
		t.Fatalf("usage = %s, want %s", rec.Usage, usage)
	}

	// 不存在的对话、非法 JSON、超长快照都要报错
	if err := st.SetUsage("nope", usage); !errors.Is(err, ErrNotFound) {
		t.Fatalf("未知 id 应返回 ErrNotFound: %v", err)
	}
	if err := st.SetUsage("c1", json.RawMessage(`{`)); err == nil {
		t.Fatal("非法 JSON 应报错")
	}
	big := json.RawMessage(`{"x":"` + strings.Repeat("a", maxUsageBytes) + `"}`)
	if err := st.SetUsage("c1", big); err == nil {
		t.Fatal("超长快照应报错")
	}
}

// host 侧 decode 累计：跨调用累加、落盘、重读；0 增量是 no-op；接收方拷贝指针
// 不能把旧快照也改掉（mutate 写盘失败时内存不能先变）。
func TestAddSessionDecode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Touch("c1", "/w"); err != nil {
		t.Fatal(err)
	}
	if err := st.AddSessionDecode("c1", 2_000, 400); err != nil {
		t.Fatalf("AddSessionDecode: %v", err)
	}
	if err := st.AddSessionDecode("c1", 1_000, 100); err != nil {
		t.Fatalf("AddSessionDecode: %v", err)
	}
	// 0 增量不写盘也不报错；负数按 0 处理（不能让累计倒退）。
	if err := st.AddSessionDecode("c1", 0, 0); err != nil {
		t.Fatalf("zero AddSessionDecode: %v", err)
	}
	if err := st.AddSessionDecode("c1", -50, -5); err != nil {
		t.Fatalf("negative AddSessionDecode: %v", err)
	}
	rec, _ := st.Get("c1")
	if rec.SessionStats == nil || rec.SessionStats.DecodeMs != 3_000 || rec.SessionStats.DecodeTokens != 500 {
		t.Fatalf("SessionStats = %+v, want 3000/500", rec.SessionStats)
	}
	// 重新打开：必须从磁盘读回来。
	st2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	rec2, _ := st2.Get("c1")
	if rec2.SessionStats == nil || rec2.SessionStats.DecodeMs != 3_000 || rec2.SessionStats.DecodeTokens != 500 {
		t.Fatalf("重开后 SessionStats = %+v", rec2.SessionStats)
	}
	if err := st.AddSessionDecode("nope", 1, 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("未知 id 应返回 ErrNotFound: %v", err)
	}
	if err := st.AddSessionDecode("", 1, 1); err == nil {
		t.Fatal("空 id 应报错")
	}
}

// `/clear` 让 claude 换了会话 id：记录要跟着搬，否则重开对话时按旧 id --resume
// 会把用户刚刚清掉的上下文又读回来。
func TestRekeyMovesRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Ensure(Record{ID: "old", Cwd: "/work", Title: "我的对话", Pinned: true}); err != nil {
		t.Fatal(err)
	}
	if err := s.AddSessionDecode("old", 2_000, 400); err != nil {
		t.Fatal(err)
	}
	if err := s.SetUsage("old", json.RawMessage(`{"contextTokens":9000}`)); err != nil {
		t.Fatal(err)
	}

	if err := s.Rekey("old", "new"); err != nil {
		t.Fatalf("Rekey: %v", err)
	}
	// 旧 id 上留一份墓碑指向新对话，但没有内容：旧转录还在磁盘上，不留墓碑的话
	// 列表会把「清空前」那条重新扫出来，侧栏同时出现两条。
	if old, ok := s.Get("old"); !ok || old.SupersededBy != "new" {
		t.Fatalf("旧 id 上应当留一份指向 new 的墓碑，得到 %+v (ok=%v)", old, ok)
	}
	rec, ok := s.Get("new")
	if !ok {
		t.Fatal("新 id 上没有记录")
	}
	if rec.ID != "new" || rec.Title != "我的对话" || rec.Cwd != "/work" || !rec.Pinned {
		t.Fatalf("迁移后的记录 = %+v", rec)
	}
	if rec.SupersededBy != "" {
		t.Fatalf("新记录不该带墓碑标记: %+v", rec)
	}
	// `/clear` 之后新会话从头开始：旧会话的 decode 累计与用量投影都不能搬进新记录。
	if rec.SessionStats != nil {
		t.Fatalf("新记录不该带清空前的 SessionStats: %+v", rec.SessionStats)
	}
	if len(rec.Usage) != 0 {
		t.Fatalf("新记录不该带清空前的用量投影: %s", rec.Usage)
	}

	// 落盘过了才算真迁：进程重启后要还是新 id。
	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s2.Get("new"); !ok {
		t.Fatal("迁移没有落盘")
	}
	// 被取代的那条要留一个能认出来的墓碑：列表靠 `superseded_by` 把它从侧栏里
	// 排除掉（历史记录页仍能翻到）。墓碑不能带 `last_message_at`——它没说过话。
	if old, ok := s2.Get("old"); !ok || old.SupersededBy != "new" {
		t.Fatal("墓碑没有落盘")
	} else if !old.LastMessageAt.IsZero() {
		t.Fatalf("墓碑不该带消息时间（否则会以「刚说过话」参与排序）: %+v", old)
	}
}

// 旧记录不存在（这条对话没登记过元数据）不算错误，返回 ErrNotFound 让调用方忽略。
func TestRekeyMissingIsErrNotFound(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err := s.Rekey("nope", "new"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

// 墓碑必须连启动参数一起搬：它是「从历史记录页点回来」那条恢复路径的唯一元数据。
//
// 回归用例（真实缺陷）：Rekey 以前只搬 Cwd/Title/CreatedAt，Provider/Model/Effort/
// Mode/PermissionMode 全丢。用户从历史页点回清空前那条继续聊时，handleCreateSession
// 读到 PermissionMode 为空 → 回落全局默认 → 一条承诺「仅查看」的对话重开之后
// 能写文件，模型也换成另一家；而 Touch 会清掉 SupersededBy，从此永久按全局默认起。
func TestRekeyTombstoneKeepsLaunchParams(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Ensure(Record{
		ID:             "old",
		Cwd:            "/work",
		Title:          "只读审查",
		Provider:       "relay",
		Model:          "m1",
		Effort:         "high",
		Mode:           "minimal",
		PermissionMode: "readOnly",
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.Rekey("old", "new"); err != nil {
		t.Fatalf("Rekey: %v", err)
	}

	old, ok := s.Get("old")
	if !ok {
		t.Fatal("旧 id 上应当留墓碑")
	}
	if old.PermissionMode != "readOnly" {
		t.Fatalf("墓碑丢了权限档位（重开时会回落全局默认、变成可写）: %+v", old)
	}
	if old.Provider != "relay" || old.Model != "m1" || old.Effort != "high" || old.Mode != "minimal" {
		t.Fatalf("墓碑丢了模型/模式: %+v", old)
	}
	if old.SupersededBy != "new" {
		t.Fatalf("墓碑仍要指向新对话: %+v", old)
	}

	// 落盘之后也要在：重启进程后「点回历史」走的是磁盘那份。
	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, _ := s2.Get("old")
	if reloaded.PermissionMode != "readOnly" || reloaded.Model != "m1" {
		t.Fatalf("落盘后墓碑丢了启动参数: %+v", reloaded)
	}
}

// 新 id 上已经有独立记录时**不能覆盖**：那说明用户重新打开过它，
// 盖掉等于吞并对方的标题/置顶/归档状态。
func TestRekeyDoesNotOverwriteExisting(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err := s.Ensure(Record{ID: "old", Cwd: "/a", Title: "旧的"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Ensure(Record{ID: "new", Cwd: "/b", Title: "已存在"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Rekey("old", "new"); err == nil {
		t.Fatal("目标 id 已存在时应当报错")
	}
	if rec, _ := s.Get("new"); rec.Title != "已存在" {
		t.Fatalf("目标记录被覆盖了: %+v", rec)
	}
	if _, ok := s.Get("old"); !ok {
		t.Fatal("迁移失败时不该删掉旧记录")
	}
}

// 删除墓碑 / 归档状态要一起搬过去，不能因为迁移把它复活。
func TestRekeyKeepsDeletedFlag(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err := s.Ensure(Record{ID: "old", Cwd: "/w"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("old"); err != nil {
		t.Fatal(err)
	}
	if err := s.Rekey("old", "new"); err != nil {
		t.Fatalf("Rekey: %v", err)
	}
	rec, ok := s.Get("new")
	if !ok {
		t.Fatal("新 id 上没有记录")
	}
	if !rec.Deleted {
		t.Fatal("墓碑没有跟着迁移，已删除的对话被复活了")
	}
}

// 权限档位要落盘：沙箱是进程启动参数，重开时按哪个档位起由这份记录决定。
//
// 不记的话，「切了仅查看 → 空闲回收 → 重开」会退回全局默认，中间那一步静默失效，
// 而界面上什么都没变——这正是用户报过的那类「切了但没生效」。
func TestSetPermissionModePersists(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.Ensure(Record{ID: "c1", Cwd: "/w"}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}

	// 未知 id 要报错，不能悄悄建一条。
	if err := s.SetPermissionMode("nope", "readOnly"); err == nil {
		t.Fatal("给不存在的对话设档位应当报错")
	}

	if err := s.SetPermissionMode("c1", "readOnly"); err != nil {
		t.Fatalf("SetPermissionMode: %v", err)
	}

	// 重新打开：必须还在（内存里对不算数，重开对话是另一个进程读这份文件）。
	s2, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	rec, ok := s2.Get("c1")
	if !ok {
		t.Fatal("重新打开后记录不见了")
	}
	if rec.PermissionMode != "readOnly" {
		t.Fatalf("落盘的档位 = %q，want readOnly", rec.PermissionMode)
	}

	// 切换要能覆盖，不是只写第一次。
	if err := s2.SetPermissionMode("c1", "workspaceEdit"); err != nil {
		t.Fatalf("SetPermissionMode(overwrite): %v", err)
	}
	if rec, _ := s2.Get("c1"); rec.PermissionMode != "workspaceEdit" {
		t.Fatalf("覆盖失败：%q", rec.PermissionMode)
	}
}

func TestAutoTitleRespectsUserPin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.Touch("c1", "/w"); err != nil {
		t.Fatalf("Touch: %v", err)
	}

	// 第一次自动标题：没有用户标题，可以写。
	changed, err := s.SetAutoTitle("c1", "自动标题")
	if err != nil || !changed {
		t.Fatalf("SetAutoTitle = %v, %v", changed, err)
	}
	rec, _ := s.Get("c1")
	if rec.Title != "自动标题" || rec.TitleSource != TitleSourceAuto {
		t.Fatalf("自动标题记录 = %+v", rec)
	}
	if TitlePinned(rec) {
		t.Fatal("auto 标题不应被当成 pinned")
	}

	// 自动标题可以继续更新。
	if changed, err := s.SetAutoTitle("c1", "新的自动标题"); err != nil || !changed {
		t.Fatalf("更新自动标题 = %v, %v", changed, err)
	}

	// 用户手动改名后，自动标题不能再覆盖。
	if err := s.Rename("c1", "用户标题"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if changed, err := s.SetAutoTitle("c1", "迟到的自动标题"); err != nil || changed {
		t.Fatalf("用户标题被覆盖 = %v, %v", changed, err)
	}
	if rec, _ := s.Get("c1"); rec.Title != "用户标题" || rec.TitleSource != TitleSourceUser {
		t.Fatalf("用户标题记录 = %+v", rec)
	}

	// 清空标题后来源一起清掉，下一次自动标题可以重新接手。
	if err := s.Rename("c1", ""); err != nil {
		t.Fatalf("Rename(empty): %v", err)
	}
	if changed, err := s.SetAutoTitle("c1", "重新生成"); err != nil || !changed {
		t.Fatalf("清空后自动标题 = %v, %v", changed, err)
	}
}

func TestLegacyTitleWithoutSourceIsPinned(t *testing.T) {
	// 老记录只有 title、没有 title_source：不能把用户改过的名字当成自动标题覆盖。
	if !TitlePinned(Record{Title: "老标题"}) {
		t.Fatal("老记录的非空标题应当按 pinned 处理")
	}
	if TitlePinned(Record{}) {
		t.Fatal("空标题不应 pinned")
	}
}

// 「标题就是自己的 id」是旧版本留下的脏数据：`history.summarize` 找不到可命名的
// 正文时拿文件名兜底，`ensureConversation` 又把它当成用户标题收养进来。收养时没有
// `title_source`，于是 `TitlePinned` 判它 pinned——自动标题再也写不进去，界面上
// 永久显示一串 UUID（用户截图报过）。打开时必须清掉并回写。
func TestOpenDropsIDTitle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	id := "f540600e-8922-45f2-9594-bafe945be73b"
	// 直接写一份旧版本留下的文件（title == id、没有 title_source）。
	raw := `{"version":1,"records":{"` + id + `":{"id":"` + id + `","cwd":"/tmp","title":"` + id + `","created_at":"2026-12-05T13:13:43+08:00","last_active":"2026-12-05T13:13:43+08:00"}}}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}

	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	rec, ok := s.Get(id)
	if !ok {
		t.Fatal("记录不应消失")
	}
	if rec.Title != "" || rec.TitleSource != "" {
		t.Fatalf("标题应被清空: title=%q source=%q", rec.Title, rec.TitleSource)
	}
	// 清掉之后自动标题要能接手（旧值会被 TitlePinned 挡掉）。
	if changed, err := s.SetAutoTitle(id, "这张图是空白的"); err != nil || !changed {
		t.Fatalf("清空后自动标题 = %v, %v", changed, err)
	}

	// 回写过：重新打开时已经是干净的，不需要再动。
	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := again.Get(id); got.Title != "这张图是空白的" || got.TitleSource != TitleSourceAuto {
		t.Fatalf("回写后的记录 = %+v", got)
	}
}

// 用户真把标题粘成一串 uuid 也是他的自由：`title_source: user` 的记录不动。
func TestOpenKeepsUserTitleLookingLikeID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "conversations.json")
	id := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	raw := `{"version":1,"records":{"` + id + `":{"id":"` + id + `","cwd":"/tmp","title":"` + id + `","title_source":"user"}}}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if rec, _ := s.Get(id); rec.Title != id {
		t.Fatalf("用户标题被清掉了: %q", rec.Title)
	}
}
