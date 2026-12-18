package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/conversation"
)

// 跨设备同步：在另一台设备上新建的对话必须出现在本机的侧栏里。
//
// 列表只在 `GET /api/conversations` 里现算（转录 + 元数据 + 存活会话），
// 所以「别的设备发了第一条消息」这件事必须由后端推一条 conversations.changed，
// 否则本机只能等自己下次主动刷新（换工作区、重开页面）才看得到那一行。
//
// 推送时机刻意只在两处：①这条对话第一次进入列表；②这一轮结束（转录落盘，
// 标题与 live/state 定稿）。逐条 prompt 都推会让每个连接的每个回合都去重扫
// 一遍全部转录（history.List 会把每份 jsonl 都打开），在 NAS 上随对话数量线性变贵。
func TestFirstPromptBroadcastsConversationListChange(t *testing.T) {
	srv, mgr, conv, id := newSyncFixture(t)
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	dispatchPrompt(t, srv, mgr, id, "第一个问题")

	events := rec.take()
	if n := countKind(events, "conversations.changed"); n != 1 {
		t.Fatalf("新对话的首条消息应推 1 次 conversations.changed，得到 %d（%+v）", n, events)
	}
	if _, ok := conv.Get(id); !ok {
		t.Fatal("首条消息应把对话落进元数据（列表靠它显示这一行）")
	}

	// 同一轮的后续消息：列表里已经有这一行，不再推整份列表刷新（只推单行
	// `conversation.activity`，让侧栏那一行按新的 last_message_at 重排）。
	dispatchPrompt(t, srv, mgr, id, "第二个问题")
	events = rec.take()
	if n := countKind(events, "conversations.changed"); n != 0 {
		t.Fatalf("后续消息不该再推整份列表，得到 %d 次（%+v）", n, events)
	}
	if n := countKind(events, "conversation.activity"); n != 1 {
		t.Fatalf("后续消息应推 1 条 conversation.activity，得到 %d（%+v）", n, events)
	}
}

// 这一轮结束时再推一次：那时转录才落盘，标题（转录首条消息）与 live/state 定稿。
// 少了这一步，另一台设备上那一行会永远停在「新对话」。
func TestTurnEndBroadcastsConversationListChange(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	dispatchPrompt(t, srv, mgr, id, "第一个问题")
	rec.take() // 首条消息那一次

	// 中间状态（busy）不算回合结束：它只推单行的 `conversation.state`，
	// 不让各连接重扫全部转录。
	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy"}`))
	if events := rec.take(); countKind(events, "conversations.changed") != 0 {
		t.Fatalf("busy 不该触发整份列表刷新，得到 %+v", events)
	}

	srv.NoteSessionState(id, json.RawMessage(`{"state":"ready"}`))
	if n := countKind(rec.take(), "conversations.changed"); n != 1 {
		t.Fatalf("回合结束应推 1 次，得到 %d", n)
	}
	// 标记已消耗：同一条会话不会因为后续状态变化再推整份列表
	// （单行状态照常推，那是另一条通道）。
	srv.NoteSessionState(id, json.RawMessage(`{"state":"ready"}`))
	if events := rec.take(); countKind(events, "conversations.changed") != 0 {
		t.Fatalf("同一条会话不该重复推，得到 %+v", events)
	}
}

// 已经有转录的老对话发消息：推进 `last_message_at`，推一条单行 `conversation.activity`，
// 不推整份列表刷新——否则每发一条消息，所有在线设备都要重扫一遍全部转录。
//
// 回归：通过 IM 机器人 / 定时任务 / 别的设备续聊一条折叠在「展开其余 N 个会话」里的
// 对话时，侧栏那一行要立刻跳到顶部，不能等本轮结束的 `conversations.changed`。
func TestPromptOnExistingConversationBroadcastsActivitySingleRow(t *testing.T) {
	srv, mgr, conv, id := newSyncFixture(t)
	// 老对话：元数据已存在，转录也在（fixture 里种了一份）。
	if err := conv.Touch(id, mgr.cwd()); err != nil {
		t.Fatal(err)
	}
	old := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := conv.NoteMessage(id, old); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	dispatchPrompt(t, srv, mgr, id, "再问一句")
	events := rec.take()
	if n := countKind(events, "conversations.changed"); n != 0 {
		t.Fatalf("已有转录的老对话不该推整份列表，得到 %+v", events)
	}
	if n := countKind(events, "conversation.activity"); n != 1 {
		t.Fatalf("应推 1 条 conversation.activity，得到 %+v", events)
	}
	var ev *WireEvent
	for i := range events {
		if events[i].Kind == "conversation.activity" {
			ev = &events[i]
		}
	}
	var payload struct {
		ID            string    `json:"id"`
		LastMessageAt time.Time `json:"last_message_at"`
	}
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ID != id || !payload.LastMessageAt.After(old) {
		t.Fatalf("载荷 = %+v，应带新 id 与推进后的时间", payload)
	}
	got, ok := conv.Get(id)
	if !ok || !got.LastMessageAt.Equal(payload.LastMessageAt) {
		t.Fatalf("记录里的 LastMessageAt = %v，载荷 = %v", got.LastMessageAt, payload.LastMessageAt)
	}
	// 也没登记待刷新的回合：这一轮结束时不该冒出一条整份列表刷新。
	srv.NoteSessionState(id, json.RawMessage(`{"state":"ready"}`))
	if n := countKind(rec.take(), "conversations.changed"); n != 0 {
		t.Fatalf("没登记过的回合结束时不该推整份列表，得到 %d 次", n)
	}
}

// 别处改了会话名（终端 /rename、IDE 插件、--name）要并进对话元数据。
//
// 不接的话不只是「看不见」：用户在这边再改一次名，旧标题会被这边的记录写回去，
// 两边永远对不上。落库走 Rename（自定义标题），与人工重命名同一条路径。
func TestSessionTitleUpdatesConversation(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	srv.NoteSessionTitle(id, json.RawMessage(`{"title":"终端里改的名字","session_id":"`+id+`"}`))
	if events := rec.take(); len(events) != 1 || events[0].Kind != "conversations.changed" {
		t.Fatalf("改名应推 1 条 conversations.changed，得到 %+v", events)
	}
	got, ok := conv.Get(id)
	if !ok {
		t.Fatal("对话记录不见了")
	}
	if got.Title != "终端里改的名字" {
		t.Fatalf("Title = %q", got.Title)
	}

	// 同一个名字重复上报：CLI 明确要求当作没变化，不该再推。
	srv.NoteSessionTitle(id, json.RawMessage(`{"title":"终端里改的名字"}`))
	if events := rec.take(); len(events) != 0 {
		t.Fatalf("重复的标题不该推送，得到 %+v", events)
	}
}

// 还没有元数据的对话（首轮还没跑完就改了名）也要能先收养再写标题，
// 否则那次改名会凭空消失，下一轮又回到首条消息标题。
func TestSessionTitleAdoptsConversationWithoutRecord(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)

	srv.NoteSessionTitle(id, json.RawMessage(`{"title":"先起个名字"}`))
	got, ok := conv.Get(id)
	if !ok {
		t.Fatal("应收养出一条记录")
	}
	if got.Title != "先起个名字" {
		t.Fatalf("Title = %q", got.Title)
	}
}

// 重命名 / 置顶 / 归档 / 删除都会改变别人侧栏里的那一行（甚至它属于哪个分组），
// 这些都是「列表变了」，必须让别的设备跟着刷新一次。
func TestConversationMutationsBroadcast(t *testing.T) {
	cases := []struct {
		name   string
		do     func(t *testing.T, srv *Server)
		mutate bool
	}{
		{
			name: "重命名",
			do: func(t *testing.T, srv *Server) {
				patchConversation(t, srv, map[string]any{"id": syncFixtureID, "title": "新名字"})
			},
		},
		{
			name: "置顶",
			do: func(t *testing.T, srv *Server) {
				patchConversation(t, srv, map[string]any{"id": syncFixtureID, "pinned": true})
			},
		},
		{
			name: "归档",
			do: func(t *testing.T, srv *Server) {
				patchConversation(t, srv, map[string]any{"id": syncFixtureID, "archived": true})
			},
		},
		{
			name: "删除",
			do: func(t *testing.T, srv *Server) {
				rec := httptest.NewRecorder()
				srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+syncFixtureID, nil))
				if rec.Code != http.StatusOK {
					t.Fatalf("删除失败: %d %s", rec.Code, rec.Body.String())
				}
			},
		},
		{
			name: "分叉",
			do: func(t *testing.T, srv *Server) {
				rec := httptest.NewRecorder()
				body := `{"id":"` + syncFixtureID + `","title":"原件（分叉）"}`
				srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(body)))
				if rec.Code != http.StatusOK {
					t.Fatalf("分叉失败: %d %s", rec.Code, rec.Body.String())
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _, _, _ := newSyncFixture(t)
			rec := &recClient{}
			srv.d.Hub.Subscribe(systemTopic, rec)
			tc.do(t, srv)
			if events := rec.take(); len(events) != 1 || events[0].Kind != "conversations.changed" {
				t.Fatalf("应推 1 条 conversations.changed，得到 %+v", events)
			}
		})
	}
}

// touch 不改列表里那一行的内容（只影响重开对话时的排序），不该触发推送：
// 每次切对话都会改它，推了就是让所有连接跟着重扫一遍全部转录。
// 用量投影走系统通道的单行 `conversation.usage`，同样不走整份列表刷新。
func TestConversationTouchDoesNotBroadcastListRefresh(t *testing.T) {
	cases := []struct {
		name string
		body map[string]any
	}{
		{name: "打开即 touch", body: map[string]any{"id": syncFixtureID, "touch": true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, _, _, _ := newSyncFixture(t)
			rec := &recClient{}
			srv.d.Hub.Subscribe(systemTopic, rec)
			patchConversation(t, srv, tc.body)
			if events := rec.take(); len(events) != 0 {
				t.Fatalf("不该推送，得到 %+v", events)
			}
		})
	}
}

// syncFixtureID 是 fixture 里的对话 id：必须是**合法 session id**
// （history.validSessionID 要求 ≥8 位、只含字母数字与 `-`/`_`），否则
// TranscriptExists 一律返回 false，老对话的用例就退化成新对话。
const syncFixtureID = "aaaaaaaa-1111-4222-8333-444444444444"

// newSyncFixture 装配一个带对话元数据与「已落盘转录」的最小网关。
//
// 会话 cwd 取 ProjectsRoot 下的子目录：fork 会真起进程，先过
// ensureCwdAuthorizedReal 那道围栏；转录种在 HistoryDir 下，让 hasTranscript 成立。
func newSyncFixture(t *testing.T) (*Server, *fakeMgr, *conversation.Store, string) {
	t.Helper()
	srv, mgr := newTestServer(t, "")
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatalf("conversation.Open: %v", err)
	}
	srv.d.Conversations = conv
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	mgr.subdirCwd = dir
	mgr.listed = []manager.Info{{ID: syncFixtureID, Cwd: dir, State: "ready"}}
	mgr.sessions = map[string]*session.Session{
		syncFixtureID: session.New(syncFixtureID, dir, &testBuffer{}, func(session.Event) {}),
	}
	seedTranscript(t, srv.d.HistoryDir, syncFixtureID, dir)
	return srv, mgr, conv, syncFixtureID
}

// seedTranscript 在 HistoryDir 下种一份最小转录（让 TranscriptExists 成立）。
func seedTranscript(t *testing.T, historyDir, id, cwd string) {
	t.Helper()
	dir := filepath.Join(historyDir, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"type":"user","sessionId":"` + id + `","cwd":"` + cwd + `",` +
		`"timestamp":"2026-01-01T00:00:00Z",` +
		`"message":{"role":"user","content":"已有的一句话"}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// dispatchPrompt 走一遍真实的 WS 分发路径（不经过 socket）。
func dispatchPrompt(t *testing.T, srv *Server, mgr *fakeMgr, id, text string) {
	t.Helper()
	sess, ok := mgr.Get(id)
	if !ok {
		t.Fatalf("会话 %s 不存在", id)
	}
	c := &wsClient{out: make(chan []byte, 8), done: make(chan struct{})}
	payload, err := json.Marshal(map[string]string{"kind": "prompt", "text": text})
	if err != nil {
		t.Fatal(err)
	}
	srv.dispatch(c, sess, id, payload)
}

func patchConversation(t *testing.T, srv *Server, body map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(string(raw))))
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH 失败: %d %s", rec.Code, rec.Body.String())
	}
}

// 把一条**已经在列表里、但没有进程**的对话打开（POST /api/session {resume}）：
// 它的 live 从 false 变 true，别的设备上那一行要从「未运行」变「活跃」。
//
// 进程**结束**早就推了（NoteSessionClosed），起来的这一次原来一条都没有——
// 另一半缺口，症状是「另一台设备上点开过的对话还显示未运行，直到随便点一下」。
func TestResumeRevivesConversationBroadcasts(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	// 先把它从存活会话里摘掉：模拟「进程已被回收」，列表里只剩转录与元数据。
	mgr.listed = nil
	mgr.sessions = nil
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	body := `{"cwd":"` + mgr.cwd() + `","resume":"` + id + `"}`
	resp := httptest.NewRecorder()
	srv.Handler().ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if resp.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", resp.Code, resp.Body.String())
	}
	if n := len(rec.take()); n != 1 {
		t.Fatalf("进程被拉起应推 1 次 conversations.changed，得到 %d", n)
	}
}

// 已经在跑的对话被再打开一次（切回同一条对话、刷新页面）不该推：列表里那一行
// 什么都没变，而每次推送都让所有连接重扫一遍全部转录。
func TestResumeLiveConversationDoesNotBroadcast(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	// fixture 里这条会话是存活的（mgr.listed 含它）。
	if _, ok := mgr.Get(id); !ok {
		t.Fatal("fixture 应让这条会话存活")
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	body := `{"cwd":"` + mgr.cwd() + `","resume":"` + id + `"}`
	resp := httptest.NewRecorder()
	srv.Handler().ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if resp.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", resp.Code, resp.Body.String())
	}
	if events := rec.take(); len(events) != 0 {
		t.Fatalf("已在跑的对话不该推送，得到 %+v", events)
	}
}

// `/clear` 换了会话 id 之后，待通知回合要跟着搬到新 id。
//
// 不搬的话它永远没人消费：回合结束时的事件按新 id 走（session.CurrentID），
// `NoteSessionState(newID)` 在旧 id 下找不到记录，标题补写与列表刷新都不会发生，
// 表里还留下一条永不删除的残项。
func TestSessionReplacedMovesPendingTurn(t *testing.T) {
	srv, _, _, id := newSyncFixture(t)

	srv.watchPendingTurn(id, pendingTurn{title: "每日巡检 · 11-20 09:00", cwd: srv.d.ProjectsRoot})
	srv.NoteSessionReplaced(id, "cleared-id")

	if _, ok := srv.consumePendingTurn(id); ok {
		t.Fatal("旧 id 上不该还留着待通知记录")
	}
	turn, ok := srv.consumePendingTurn("cleared-id")
	if !ok {
		t.Fatal("待通知记录没有搬到新 id")
	}
	if turn.title != "每日巡检 · 11-20 09:00" {
		t.Fatalf("搬过去的记录 = %+v，标题丢了", turn)
	}
	// 搬过一次之后就没有了，不会重复消费。
	if _, ok := srv.consumePendingTurn("cleared-id"); ok {
		t.Fatal("consume 之后不该还在")
	}
}

// 新 id 上已经有一条待通知记录时，保留原来那条（不覆盖）。
func TestSessionReplacedKeepsExistingPendingTurn(t *testing.T) {
	srv, _, _, id := newSyncFixture(t)

	srv.watchPendingTurn(id, pendingTurn{title: "旧的"})
	srv.watchPendingTurn("cleared-id", pendingTurn{title: "新的"})
	srv.NoteSessionReplaced(id, "cleared-id")

	turn, ok := srv.consumePendingTurn("cleared-id")
	if !ok || turn.title != "新的" {
		t.Fatalf("新 id 上原有的记录被覆盖了: %+v (ok=%v)", turn, ok)
	}
}

// 首条消息落盘就该推一次，不必等到回合结束。
//
// 标题是「转录首条用户消息」（`history.List` 的兜底），而首条消息在 prompt 之后
// 几十毫秒就写进 jsonl 了。只靠回合结束的广播时，长任务跑几分钟的期间，另一台
// 设备上那一行会一直停在「新对话」——用户看到的就是「要刷新 / 点进去 / 等跑完」。
func TestFirstTranscriptBroadcastsBeforeTurnEnd(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	// 这条对话还没有转录：刚新建、还没发过消息。
	if err := os.Remove(filepath.Join(srv.d.HistoryDir, "proj", id+".jsonl")); err != nil {
		t.Fatal(err)
	}
	old := firstTranscriptProbeInterval
	firstTranscriptProbeInterval = 5 * time.Millisecond
	defer func() { firstTranscriptProbeInterval = old }()

	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	dispatchPrompt(t, srv, mgr, id, "第一个问题")
	rec.take() // 首条消息那一次（新对话进列表）

	// CLI 把第一条 user 行写进转录；回合还没结束。
	seedTranscript(t, srv.d.HistoryDir, id, mgr.cwd())

	deadline := time.Now().Add(3 * time.Second)
	for {
		if events := rec.take(); len(events) > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("转录落盘后应广播一次 conversations.changed（不必等回合结束）")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// 已经有转录的对话不再起探针：那条路的标题早就定了，每回合多推一次没有意义。
func TestExistingTranscriptDoesNotProbe(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	old := firstTranscriptProbeInterval
	firstTranscriptProbeInterval = 5 * time.Millisecond
	defer func() { firstTranscriptProbeInterval = old }()

	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	// 种子里已经有转录，而且会话已经在列表里：这一条 prompt 不该起探针。
	dispatchPrompt(t, srv, mgr, id, "第二个问题")
	rec.take()

	time.Sleep(50 * time.Millisecond)
	if events := rec.take(); len(events) != 0 {
		t.Fatalf("已经有转录的对话不该再起探针，得到 %+v", events)
	}
}

// CLI 报上来的权限模式要并进对话记录。
//
// 不接的后果（实测踩过）：批准计划 → CLI 回到 default → 记录仍是 plan →
// 空闲回收后 `handleCreateSession` 按记录把 `--permission-mode plan` 传回去，
// 于是重开又变只读，用户看到的是「明明批准过了它又开始规划」。
func TestReportedPermissionModeIsPersisted(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := conv.SetPermissionMode(id, "plan"); err != nil {
		t.Fatal(err)
	}

	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"default"}`))

	got, ok := conv.Get(id)
	if !ok {
		t.Fatal("对话记录不见了")
	}
	if got.PermissionMode != "default" {
		t.Fatalf("PermissionMode = %q，期望 default", got.PermissionMode)
	}
}

// 模式变了要推一条轻量的 `conversation.mode`（只改一行），而不是
// `conversations.changed`（那会让每个连接重扫一遍全部转录）。
func TestReportedPermissionModeBroadcasts(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"readOnly"}`))

	events := rec.take()
	// 同一帧里还会带上 `conversation.state`（busy 的单行推送），两条互不干扰：
	// 一条说「模式变了」、一条说「它开始跑了」。
	var modeEvent *WireEvent
	for i := range events {
		if events[i].Kind == "conversation.mode" {
			modeEvent = &events[i]
		}
	}
	if modeEvent == nil || countKind(events, "conversation.mode") != 1 {
		t.Fatalf("应推 1 条 conversation.mode，得到 %+v", events)
	}
	var payload struct {
		ID   string `json:"id"`
		Mode string `json:"permission_mode"`
	}
	if err := json.Unmarshal(modeEvent.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ID != id || payload.Mode != "readOnly" {
		t.Fatalf("载荷 = %+v", payload)
	}
}

// 同一个模式重复报（每回合的 system/init 都带一遍）不能重复写盘、重复推送：
// `conversations.json` 每次 mutate 都是整份复制 + 原子替换全部记录。
func TestSameReportedModeIsNotRewritten(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := conv.SetPermissionMode(id, "workspaceEdit"); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	for i := 0; i < 3; i++ {
		srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"workspaceEdit"}`))
	}
	if events := rec.take(); countKind(events, "conversation.mode") != 0 {
		t.Fatalf("同一个模式不该重复推送，得到 %+v", events)
	}
}

// 空对话没有记录：模式上报不该顺手造一条（那会让「新对话」变成有记录的对话，
// 再点「+」就多堆一条同名空行）。
func TestReportedModeDoesNotCreateRecord(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)

	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"plan"}`))

	if _, ok := conv.Get(id); ok {
		t.Fatal("不该为没有记录的对话造元数据")
	}
}

// 认不出的模式不落盘：它落进记录之后，下一次拉起进程要么被静默折成 default，
// 要么让会话起不来（见 manager.IsValidPermissionMode）。
func TestUnknownReportedModeIsIgnored(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := conv.SetPermissionMode(id, "workspaceEdit"); err != nil {
		t.Fatal(err)
	}

	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"nonsense"}`))

	got, _ := conv.Get(id)
	if got.PermissionMode != "workspaceEdit" {
		t.Fatalf("认不出的模式不该落盘，得到 %q", got.PermissionMode)
	}
}

// 组合档不能被 CLI 报回来的原生值覆盖。
//
// `workspaceEdit` 发给 CLI 的是 `acceptEdits`、`readOnly` 是 `dontAsk`，CLI 报回来
// 的也是折算后的原生值。原样写回记录的话，下一次重开就按 `acceptEdits` 起进程——
// **沙箱那一半整个丢了**（界面写着「工作区内修改」，进程实际无沙箱，工作区外也能写）。
//
// 这一条与 `session.resolveReportedMode` 是同一件事的两面：那边比的是「上一次请求」，
// 进程按记录启动时 requestedMode 是空的、折不动，只能在这一层挡。
func TestComposedModeIsNotOverwrittenByNativeValue(t *testing.T) {
	cases := []struct {
		stored, reported string
	}{
		{"workspaceEdit", "acceptEdits"},
		{"readOnly", "dontAsk"},
	}
	for _, c := range cases {
		srv, _, conv, id := newSyncFixture(t)
		if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
			t.Fatal(err)
		}
		if err := conv.SetPermissionMode(id, c.stored); err != nil {
			t.Fatal(err)
		}

		srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"`+c.reported+`"}`))

		got, _ := conv.Get(id)
		if got.PermissionMode != c.stored {
			t.Fatalf("记录 %q 被原生值 %q 覆盖成了 %q", c.stored, c.reported, got.PermissionMode)
		}
	}
}

// 但真换了档（原生档之间，或模型 ExitPlanMode 报的 plan）要照常落盘：
// 上面那条只挡「报回来的正好是记录里那一档的折算结果」。
func TestGenuineModeChangeIsPersisted(t *testing.T) {
	cases := []struct{ stored, reported, want string }{
		{"plan", "default", "default"},            // 批准计划后 CLI 回到 default
		{"workspaceEdit", "plan", "plan"},         // 模型自己 EnterPlanMode
		{"default", "acceptEdits", "acceptEdits"}, // 原生档之间互切
		{"readOnly", "bypassPermissions", "bypassPermissions"},
	}
	for _, c := range cases {
		srv, _, conv, id := newSyncFixture(t)
		if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
			t.Fatal(err)
		}
		if err := conv.SetPermissionMode(id, c.stored); err != nil {
			t.Fatal(err)
		}

		srv.NoteSessionState(id, json.RawMessage(`{"state":"busy","mode":"`+c.reported+`"}`))

		got, _ := conv.Get(id)
		if got.PermissionMode != c.want {
			t.Fatalf("记录 %q 收到 %q 应变成 %q，实际 %q", c.stored, c.reported, c.want, got.PermissionMode)
		}
	}
}

// 每一条状态迁移都要推一条**单行**的 `conversation.state`，让没打开这条对话的
// 设备也能把侧栏那一行对齐（转圈出现 / 收掉）。
//
// 回归的是这条报障：`conversations.changed` 只在新建 / 回合结束 / 进程起落时推，
// 所以**第二轮及以后**的回合开始时别的设备一条通知都收不到——它侧栏停在 `ready`，
// 用户要手动刷新才看得到「在跑」。对齐 DSH 的 `api-session/status`。
func TestSessionStateBroadcastsSingleRow(t *testing.T) {
	srv, _, conv, id := newSyncFixture(t)
	if err := conv.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	// 中间状态：只推单行，不推整份列表。
	srv.NoteSessionState(id, json.RawMessage(`{"state":"busy"}`))
	events := rec.take()
	if countKind(events, "conversation.state") != 1 {
		t.Fatalf("busy 应推 1 条 conversation.state，得到 %+v", events)
	}
	if n := countKind(events, "conversations.changed"); n != 0 {
		t.Fatalf("busy 不该推整份列表，得到 %d 条", n)
	}
	var payload struct {
		ID    string `json:"id"`
		Live  bool   `json:"live"`
		State string `json:"state"`
	}
	if err := json.Unmarshal(events[0].Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ID != id || payload.State != "busy" || !payload.Live {
		t.Fatalf("载荷 = %+v", payload)
	}

	// 回合结束：没登记过待通知回合的普通对话也要推单行（否则别的设备上的转圈
	// 永远不会收掉）。这一次不再附带整份列表刷新。
	srv.NoteSessionState(id, json.RawMessage(`{"state":"ready"}`))
	events = rec.take()
	if countKind(events, "conversation.state") != 1 {
		t.Fatalf("ready 应推 1 条 conversation.state，得到 %+v", events)
	}
	if err := json.Unmarshal(events[0].Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.State != "ready" || !payload.Live {
		t.Fatalf("载荷 = %+v", payload)
	}
}

// 进程结束（closed）也要单行推一次，且 `live:false`：别的设备侧栏那一行要从
// 「活跃」变灰。`NoteSessionClosed` 走的是整份列表那条路，这里只验载荷口径。
func TestClosedStateReportsNotLive(t *testing.T) {
	srv, _, _, id := newSyncFixture(t)
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	srv.BroadcastConversationState(id, session.StateClosed)

	events := rec.take()
	if countKind(events, "conversation.state") != 1 {
		t.Fatalf("应推 1 条 conversation.state，得到 %+v", events)
	}
	var payload struct {
		Live  bool   `json:"live"`
		State string `json:"state"`
	}
	if err := json.Unmarshal(events[0].Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Live || payload.State != session.StateClosed {
		t.Fatalf("closed 应报 live:false，得到 %+v", payload)
	}
}

// 侧栏那一行判「要不要转圈」不能只看 state：主任务把活交给后台子代理之后 CLI 就把
// 主会话标回 ready 了，而列表里那一行的状态只在 `GET /api/conversations` 里现算——
// 不带 agents/jobs 的话别的设备会显示「空闲」，子代理却还在干活（用户报过）。
func TestListConversationsCarriesBackgroundActivity(t *testing.T) {
	srv, mgr, _, id := newSyncFixture(t)
	live := startLiveSession(t, id)
	defer live.sess.Close()
	// 用真会话替掉 fixture 里那个空壳：ActivityCounts 读的是它自己的任务表。
	_ = mgr.sessions[id].Close()
	mgr.sessions[id] = live.sess

	// 后台子代理（local_agent）算 agents；后台命令算 jobs；ambient 不算活动。
	live.send(t, `{"type":"system","subtype":"task_started","task_id":"agent-1","tool_use_id":"toolu_1","task_type":"local_agent"}`)
	live.send(t, `{"type":"system","subtype":"task_started","task_id":"bash-1","tool_use_id":"toolu_2","task_type":"local_bash"}`)
	live.send(t, `{"type":"system","subtype":"task_started","task_id":"amb-1","task_type":"local_agent","ambient":true}`)

	deadline := time.Now().Add(2 * time.Second)
	var got struct {
		Agents int `json:"agents"`
		Jobs   int `json:"jobs"`
	}
	for time.Now().Before(deadline) {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("列表失败 %d: %s", rec.Code, rec.Body.String())
		}
		var body struct {
			Conversations []struct {
				ID     string `json:"id"`
				Agents int    `json:"agents"`
				Jobs   int    `json:"jobs"`
			} `json:"conversations"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		for _, c := range body.Conversations {
			if c.ID == id {
				got.Agents, got.Jobs = c.Agents, c.Jobs
			}
		}
		if got.Agents == 1 && got.Jobs == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("列表里的后台活计数 = %+v，want agents=1 jobs=1", got)
}

// 「后台活在跑」的变化要走系统通道的单行 `conversation.agents`：`conversation.state`
// 表达不了这件事（主会话早已 ready），而走整份列表刷新又太贵。
func TestBackgroundActivityBroadcastsSingleRow(t *testing.T) {
	srv, _, _, id := newSyncFixture(t)
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	srv.BroadcastConversationAgents(id, 1, 0)

	events := rec.take()
	if countKind(events, "conversation.agents") != 1 {
		t.Fatalf("应推 1 条 conversation.agents，得到 %+v", events)
	}
	if n := countKind(events, "conversations.changed"); n != 0 {
		t.Fatalf("单行推送不该顺带推整份列表，得到 %d 条", n)
	}
	var payload struct {
		ID     string `json:"id"`
		Agents int    `json:"agents"`
		Jobs   int    `json:"jobs"`
	}
	if err := json.Unmarshal(events[0].Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ID != id || payload.Agents != 1 || payload.Jobs != 0 {
		t.Fatalf("载荷 = %+v", payload)
	}
}
