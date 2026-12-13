package gateway

import (
	"bytes"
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
	"ccweb/backend/internal/history"
)

func withConversationStore(t *testing.T, srv *Server) *conversation.Store {
	t.Helper()
	store, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	srv.d.Conversations = store
	return store
}

func writeTranscript(t *testing.T, root, id, cwd string) {
	t.Helper()
	writeTranscriptLines(t, root, id,
		`{"type":"user","cwd":"`+cwd+`","sessionId":"`+id+`","timestamp":"2026-11-16T01:00:00Z","message":{"role":"user","content":"第一条消息"}}`,
		`{"type":"assistant","sessionId":"`+id+`","timestamp":"2026-11-16T01:01:00Z","message":{"role":"assistant","content":[{"type":"text","text":"收到"}]}}`,
	)
}

// writeTranscriptLines 按给定的行写一份转录（路径与 writeTranscript 一致：
// `<HistoryDir>/-tmp-work/<id>.jsonl`）。
func writeTranscriptLines(t *testing.T, root, id string, lines ...string) {
	t.Helper()
	path := filepath.Join(root, "-tmp-work", id+".jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestConversationsListPatchDelete(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, root)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID       string `json:"id"`
			Cwd      string `json:"cwd"`
			Title    string `json:"title"`
			Messages int    `json:"messages"`
			Archived bool   `json:"archived"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	var got *struct {
		ID       string `json:"id"`
		Cwd      string `json:"cwd"`
		Title    string `json:"title"`
		Messages int    `json:"messages"`
		Archived bool   `json:"archived"`
	}
	for i := range body.Conversations {
		if body.Conversations[i].ID == id {
			got = &body.Conversations[i]
		}
	}
	if got == nil || got.Title != "第一条消息" || got.Messages != 2 || got.Cwd != root {
		t.Fatalf("conversation = %+v", body.Conversations)
	}

	// 重命名 + 归档
	patch := `{"id":"` + id + `","title":"  自定义  ","archived":true}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(patch)))
	if rec.Code != http.StatusOK {
		t.Fatalf("patch code = %d: %s", rec.Code, rec.Body.String())
	}
	rec2, _ := store.Get(id)
	if rec2.Title != "自定义" || !rec2.Archived {
		t.Fatalf("record = %+v", rec2)
	}

	// 转录回放
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("transcript code = %d: %s", rec.Code, rec.Body.String())
	}
	var transcript struct {
		ID    string            `json:"id"`
		Lines []json.RawMessage `json:"lines"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &transcript); err != nil {
		t.Fatal(err)
	}
	if transcript.ID != id || len(transcript.Lines) != 2 {
		t.Fatalf("transcript = %+v", transcript)
	}

	// 删除后列表不再出现
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete code = %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	for _, c := range body.Conversations {
		if c.ID == id {
			t.Fatal("删除后仍出现在列表里")
		}
	}
}

func TestConversationPinned(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "22222222-3333-4444-8555-666666666666"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)

	// 置顶走 PATCH，落到 conversations.json。
	body := `{"id":"` + id + `","pinned":true}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("patch code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); !got.Pinned {
		t.Fatalf("置顶没存下来: %+v", got)
	}

	// 列表必须把 pinned 带出去：前端靠它排序，缺了就永远排不到最前。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	var list struct {
		Conversations []struct {
			ID     string `json:"id"`
			Pinned bool   `json:"pinned"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	seen := false
	for _, c := range list.Conversations {
		if c.ID == id {
			if !c.Pinned {
				t.Fatal("列表里的 pinned 丢了")
			}
			seen = true
		}
	}
	if !seen {
		t.Fatalf("置顶对话不在列表里: %+v", list.Conversations)
	}

	// 取消置顶
	body = `{"id":"` + id + `","pinned":false}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("unpin code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.Pinned {
		t.Fatal("取消置顶没生效")
	}
}

// 回归：没有转录的空对话（幽灵条目）不进列表；活着的空对话与改过名的空对话照旧显示。
//
// 幽灵条目的来历是「resume 时落元数据」——空对话没有 jsonl，写进去之后永远
// --resume 不起来（CLI: No conversation found with session ID），留在侧栏里
// 就是点一次报一次错，重启后还会被当成「上次打开的对话」自动恢复。
func TestListHidesTranscriptLessGhostConversation(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot

	ghost := "88888888-1111-4222-8333-444444444444"
	if err := store.Touch(ghost, root); err != nil { // 有元数据、没有转录
		t.Fatal(err)
	}
	titled := "88888888-2222-4333-8444-555555555555"
	if err := store.Touch(titled, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename(titled, "起过名的空对话"); err != nil {
		t.Fatal(err)
	}
	pinned := "88888888-4444-4555-8666-777777777777"
	if err := store.Touch(pinned, root); err != nil {
		t.Fatal(err)
	}
	if err := store.SetPinned(pinned, true); err != nil {
		t.Fatal(err)
	}
	real := "88888888-3333-4444-8555-666666666666"
	writeTranscript(t, srv.d.HistoryDir, real, root)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID   string `json:"id"`
			Live bool   `json:"live"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	seen := make(map[string]bool, len(body.Conversations))
	for _, c := range body.Conversations {
		seen[c.ID] = true
	}
	if seen[ghost] {
		t.Fatalf("幽灵条目不该出现在列表里: %+v", body.Conversations)
	}
	if !seen[titled] || !seen[real] {
		t.Fatalf("有名字的空对话与有转录的对话都必须保留: %+v", body.Conversations)
	}
	// 用户动过的（置顶/归档）也要保留：那是明确意图，不是历史遗留的垃圾。
	if !seen[pinned] {
		t.Fatalf("置顶过的空对话不该被隐藏: %+v", body.Conversations)
	}
	// 但记录本身不能删：转录真出现时它要能自己回到列表。
	if _, ok := store.Get(ghost); !ok {
		t.Fatal("不该顺手删掉元数据")
	}
}

// `/clear` 让 claude 换了会话 id：旧 id 上留 `superseded_by` 墓碑，侧栏不列它
// （否则「清空前 / 清空后」两条并列），但**历史记录页必须能翻到**。
//
// 实测代价：误触 `/clear` 之后旧转录完完整整躺在磁盘上，两个视图都把入口挡掉，
// 用户能看到的只有「对话没了」。所以列表加了 `include_superseded`。
func TestListSupersededOnlyInHistoryView(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "44444444-1111-4222-8333-555555555555"
	newID := "44444444-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)
	if err := store.Touch(oldID, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename(oldID, "清空前那条"); err != nil {
		t.Fatal(err)
	}

	list := func(query string) map[string]struct {
		Title        string `json:"title"`
		SupersededBy string `json:"superseded_by"`
	} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations"+query, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
		}
		var body struct {
			Conversations []struct {
				ID           string `json:"id"`
				Title        string `json:"title"`
				SupersededBy string `json:"superseded_by"`
			} `json:"conversations"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		out := make(map[string]struct {
			Title        string `json:"title"`
			SupersededBy string `json:"superseded_by"`
		}, len(body.Conversations))
		for _, c := range body.Conversations {
			out[c.ID] = struct {
				Title        string `json:"title"`
				SupersededBy string `json:"superseded_by"`
			}{Title: c.Title, SupersededBy: c.SupersededBy}
		}
		return out
	}

	if err := store.Rekey(oldID, newID); err != nil {
		t.Fatalf("Rekey: %v", err)
	}
	// 迁移之后旧 id 只留一份最小墓碑（**没有转录摘要里的标题**），新 id 才是活的那条。
	if got, ok := store.Get(oldID); !ok || got.SupersededBy != newID {
		t.Fatalf("旧 id 上应当留指向新对话的墓碑: %+v (ok=%v)", got, ok)
	}

	// 侧栏视图（不带参数）：被取代的旧历史不出现。
	// （测试装配里的 fakeMgr 还挂着一条 sess-1，只看我们这两条。）
	if got := list(""); len(got[oldID].Title)+len(got[newID].Title) == 0 || got[oldID].Title != "" {
		t.Fatalf("侧栏不该出现清空前那条: %+v", got)
	} else if got[newID].Title != "清空前那条" {
		t.Fatalf("侧栏要保留清空后那条: %+v", got)
	}

	// 历史记录页：两条都在，旧的那条带 superseded_by 指回新 id。
	hist := list("?include_superseded=1")
	if _, ok := hist[oldID]; !ok {
		t.Fatalf("历史记录里应当有被取代的旧历史: %+v", hist)
	}
	if hist[oldID].SupersededBy != newID {
		t.Fatalf("旧条目的 superseded_by = %q，期望 %q", hist[oldID].SupersededBy, newID)
	}
	if hist[oldID].Title != "清空前那条" {
		t.Fatalf("旧条目要带上墓碑里的标题（否则历史页只剩一串 uuid）: %+v", hist[oldID])
	}
	// 新条目不能带标记：它是「清空后」那条正常对话。
	if hist[newID].SupersededBy != "" {
		t.Fatalf("清空后的那条不该带 superseded_by: %+v", hist[newID])
	}

	// 值本身不合法时按「不含」处理：别让 `?include_superseded=maybe` 变成 500。
	if got := list("?include_superseded=maybe"); got[oldID].SupersededBy != "" {
		t.Fatalf("非法取值应按默认（不含）处理: %+v", got)
	}
}

// 打开被取代的旧对话 = 用户显式回到那份历史：`Touch` 清掉墓碑，它重新进侧栏。
func TestResumeSupersededConversationClearsTombstone(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "55555555-1111-4222-8333-666666666666"
	newID := "55555555-2222-4333-8444-666666666666"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)
	if err := store.Touch(oldID, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Rekey(oldID, newID); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.Get(oldID); got.SupersededBy == "" {
		t.Fatal("前置条件：旧 id 应当带墓碑")
	}

	body := `{"resume":"` + oldID + `","cwd":"` + root + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/session code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(oldID); got.SupersededBy != "" {
		t.Fatalf("打开之后墓碑应当被清掉: %+v", got)
	}
}

func TestForkConversation(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "33333333-4444-4555-8666-777777777777"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)
	forkID := "22222222-3333-4444-8555-666666666677"
	// fakeMgr 返回固定的 fork id；预写转录，让 handler 的等待立刻返回。
	writeTranscript(t, srv.d.HistoryDir, forkID, root)

	body := `{"id":"` + oldID + `","title":"旧会话（分叉）"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork code = %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		ID  string `json:"id"`
		Cwd string `json:"cwd"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.ID != forkID || out.Cwd != root {
		t.Fatalf("fork 返回 = %+v", out)
	}
	if fm := srv.d.Manager.(*fakeMgr); len(fm.forked) != 1 || fm.forked[0] != oldID {
		t.Fatalf("manager.Fork 的参数 = %v", fm.forked)
	}
	// 新会话要立刻出现在列表里（转录可能还没写完，靠元数据兜底）。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	var list struct {
		Conversations []struct {
			ID         string `json:"id"`
			Title      string `json:"title"`
			ForkedFrom string `json:"forked_from"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, c := range list.Conversations {
		if c.ID == forkID {
			found = true
			if c.Title != "旧会话（分叉）" {
				t.Fatalf("分叉标题 = %q", c.Title)
			}
			// 来源必须在列表里带出来：转录里查不到这层关系，前端只认这个字段。
			if c.ForkedFrom != oldID {
				t.Fatalf("分叉来源 = %q，期望 %q", c.ForkedFrom, oldID)
			}
		}
	}
	// 原对话自己不是分叉，不能凭空带出来源（否则侧栏每行都会挂「分叉自」）。
	for _, c := range list.Conversations {
		if c.ID == oldID && c.ForkedFrom != "" {
			t.Fatalf("原对话不该有分叉来源: %+v", c)
		}
	}
	if !found {
		t.Fatalf("分叉出来的对话不在列表里: %+v", list.Conversations)
	}
	if got, _ := store.Get(forkID); got.Cwd != root || got.Title != "旧会话（分叉）" {
		t.Fatalf("分叉元数据 = %+v", got)
	}
	// 元数据里也要落来源（列表之外的读法：重启后重建列表、`Get` 的其它调用方）。
	if got, _ := store.Get(forkID); got.ForkedFrom != oldID {
		t.Fatalf("分叉元数据的 forked_from = %q", got.ForkedFrom)
	}

	// 不存在的原对话
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(`{"id":"unknown"}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("未知对话应 404，实际 %d", rec.Code)
	}
}

// fork 出来的对话**立刻**要能回放历史。
//
// 这是用户报过的 bug：CLI 的 `--fork-session` 在分叉会话发出第一条 user 消息之前
// 不写转录文件，于是前端打开看到的是「开始新的对话」——历史复制了，界面是空的。
// 现在转录由 manager 在起进程之前复制好，所以这一条必须是 200 + 有内容。
func TestForkTranscriptReadableImmediately(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "33333333-4444-4555-8666-888888888888"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)

	// 替身照真实实现做「起进程之前复制转录」这一步，否则这条用例钉不住任何东西。
	fm := srv.d.Manager.(*fakeMgr)
	fm.onFork = func(src, dst string) {
		if _, err := history.CloneTranscript(srv.d.HistoryDir, src, dst, 0); err != nil {
			t.Fatalf("复制转录: %v", err)
		}
	}

	body := `{"id":"` + oldID + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork code = %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}

	// 关键断言：不发送任何消息，回放接口现在就能拿到历史。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+out.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork 之后立刻回放应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var tr history.Transcript
	if err := json.Unmarshal(rec.Body.Bytes(), &tr); err != nil {
		t.Fatal(err)
	}
	if len(tr.Lines) == 0 {
		t.Fatal("分叉出来的对话没有任何历史消息")
	}
	if tr.ID != out.ID {
		t.Fatalf("回放的 id = %q，期望 %q", tr.ID, out.ID)
	}
}

// fork 的三类失败必须挡在起进程之前：没有转录（CLI 必然 --resume 失败）、
// 已删除、会话池已满。起进程之后再报错会留下一条永远 resume 不了的元数据。
func TestForkConversationRejectsBadSource(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	fm := srv.d.Manager.(*fakeMgr)

	post := func(id string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(`{"id":"`+id+`"}`)))
		return rec
	}

	// 0) 标题超长：起进程之前就拒绝，否则 fork 成了绕过 120 字上限的后门。
	longTitleID := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeTranscript(t, srv.d.HistoryDir, longTitleID, root)
	rec := httptest.NewRecorder()
	longBody := `{"id":"` + longTitleID + `","title":"` + strings.Repeat("字", 121) + `"}`
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(longBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("标题超长应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 1) 空对话：有元数据、没有转录。
	emptyID := "44444444-5555-4666-8777-888888888888"
	if err := store.Touch(emptyID, root); err != nil {
		t.Fatal(err)
	}
	if rec := post(emptyID); rec.Code != http.StatusBadRequest {
		t.Fatalf("没有转录应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 2) 已删除的对话。
	deletedID := "55555555-6666-4777-8888-999999999999"
	writeTranscript(t, srv.d.HistoryDir, deletedID, root)
	if err := store.Touch(deletedID, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(deletedID); err != nil {
		t.Fatal(err)
	}
	if rec := post(deletedID); rec.Code != http.StatusConflict {
		t.Fatalf("已删除应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 3) 会话池满：manager 的错误是「当前状态冲突」，不是 500。
	fullID := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	writeTranscript(t, srv.d.HistoryDir, fullID, root)
	fm.failOn = "fork"
	if rec := post(fullID); rec.Code != http.StatusConflict {
		t.Fatalf("manager 报错应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	// 失败之后不能留下任何新元数据。
	if len(fm.forked) != 0 {
		t.Fatalf("起进程前就该拦住: %v", fm.forked)
	}
}

func TestConversationsRequireAuthAndRejectBadTranscriptID(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withConversationStore(t, srv)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/history/transcript?id=../../etc/passwd", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("非法 id 应 404，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

// 回归：空对话（新建后还没发过消息、claude 那边没有转录）被 resume 时，
// 必须用同一个 id **新建**，且不能落元数据。
//
// 旧行为是「一律 --resume + touch」，两个后果叠在一起就是 APP 重启后的
// `No conversation found with session ID: <id>`：
//  1. `--resume` 找不到转录，CLI 直接退出，initialize 失败 → 界面弹红条；
//  2. touch 把这条空对话写进 conversations.json，于是后端重启、进程没了之后，
//     前端仍然会按这个 id 去 resume——永远起不来。
func TestResumeEmptyConversationStartsFreshWithSameID(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "77777777-1111-4222-8333-444444444444" // 没有转录
	body := `{"cwd":"` + root + `","resume":"` + id + `"}`

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var info struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if info.ID != id {
		t.Fatalf("同 id 新建返回 id = %q, want %q", info.ID, id)
	}
	if len(mgr.resumed) != 0 {
		t.Fatalf("没有转录时不该走 --resume: %v", mgr.resumed)
	}
	if len(mgr.fresh) != 1 || mgr.fresh[0] != id {
		t.Fatalf("fresh = %v, want [%s]", mgr.fresh, id)
	}
	if _, ok := store.Get(id); ok {
		t.Fatal("空对话不该落元数据（否则重启后会出现 resume 不了的幽灵条目）")
	}
}

func TestResumeConversationUsesStableID(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "33333333-4444-4555-8666-777777777777"
	// 有转录才算「恢复」：没有转录的 id 走同 id 新建（见上一个用例）。
	writeTranscript(t, srv.d.HistoryDir, id, root)
	if err := store.Touch(id, root); err != nil {
		t.Fatal(err)
	}
	body := `{"cwd":"` + root + `","resume":"` + id + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var info struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if info.ID != id {
		t.Fatalf("resume 返回 id = %q", info.ID)
	}
	if len(mgr.resumed) != 1 || mgr.resumed[0] != id {
		t.Fatalf("resumed = %v", mgr.resumed)
	}
	if rec, _ := store.Get(id); rec.LastActive.IsZero() {
		t.Fatal("resume 应刷新 last_active")
	}

	// 已删除的对话不能被 resume 复活。
	if err := store.Delete(id); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("已删除对话应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

// 回归：恢复已有对话必须按**它自己记录的那份模型**起进程。
//
// 以前 resume 不带 model，manager 会回落到设置里选中的默认值（全局 Selected）：
// 用户在 A 里换一次模型，列表里每一条重开时都会跟着换——正是「切换模型会把所有
// 对话的模型同步切换」。现在全局那份只决定新建会话，已有对话读自己的记录。
func TestResumeConversationUsesItsOwnModel(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "55555555-6666-4777-8888-999999999999"
	writeTranscript(t, srv.d.HistoryDir, id, root)
	if err := store.Touch(id, root); err != nil {
		t.Fatal(err)
	}
	if err := store.SetModel(id, "gw-old", "deepseek", "low"); err != nil {
		t.Fatal(err)
	}
	// 请求里带的是「别处刚选的新模型」：恢复这条对话时不能被它带走。
	body := `{"cwd":"` + root + `","resume":"` + id + `","provider":"gw-new","model":"qwen","effort":"high"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	want := manager.ModelRef{Provider: "gw-old", Model: "deepseek", Effort: "low", Set: true}
	if mgr.lastModelRef != want {
		t.Fatalf("恢复时的模型设置 = %+v, want %+v", mgr.lastModelRef, want)
	}
}

// 没有记录（还没落元数据的空对话）才用请求里的模型：新对话页换了档位之后
// 按同一 id 重开，必须按新选择起，否则界面写着新模型、进程还是旧的。
func TestResumeEmptyConversationUsesRequestModel(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	id := "66666666-7777-4888-9999-aaaaaaaaaaaa" // 没有转录、没有记录
	body := `{"cwd":"` + root + `","resume":"` + id + `","provider":"gw-new","model":"qwen","effort":"high"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	want := manager.ModelRef{Provider: "gw-new", Model: "qwen", Effort: "high", Set: true}
	if mgr.lastModelRef != want {
		t.Fatalf("空对话的模型设置 = %+v, want %+v", mgr.lastModelRef, want)
	}
}

// 旧顺序是「重命名（写盘）→ 归档（写盘）→ usage 校验」，usage 不合法返回 400 时
// 标题早就改完了，前端把整次请求当失败，界面与服务端状态不一致。
func TestPatchConversationValidatesBeforeWriting(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	writeTranscript(t, srv.d.HistoryDir, "11111111-2222-3333-4444-555555555555", srv.d.ProjectsRoot)

	// 先落一条元数据。
	if err := store.Touch("11111111-2222-3333-4444-555555555555", srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}

	usage := `{"input_tokens":` + strings.Repeat("9", 3000) + `}`
	body := `{"id":"11111111-2222-3333-4444-555555555555","title":"新标题","usage":` + usage + `}`
	req := httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, req)
	if rec2.Code != http.StatusBadRequest {
		t.Fatalf("超长 usage 应 400，实际 %d: %s", rec2.Code, rec2.Body.String())
	}
	got, ok := store.Get("11111111-2222-3333-4444-555555555555")
	if !ok {
		t.Fatal("对话记录丢失")
	}
	if got.Title != "" {
		t.Fatalf("请求失败但标题被改了: %q", got.Title)
	}

	// 反过来也一样：标题超长时那次 usage 不能已经落盘（两处校验都在写盘之前）。
	body = `{"id":"11111111-2222-3333-4444-555555555555","title":"` + strings.Repeat("字", maxTitleRunes+1) + `","usage":{"input_tokens":1}}`
	rec2 = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec2.Code != http.StatusBadRequest {
		t.Fatalf("超长标题应 400，实际 %d: %s", rec2.Code, rec2.Body.String())
	}
	if got, _ := store.Get("11111111-2222-3333-4444-555555555555"); len(got.Usage) != 0 {
		t.Fatalf("标题被拒时 usage 却写进去了: %s", got.Usage)
	}
}

// 标题规则只有一份：重命名与分叉共用，否则两边会各自漂移。
func TestNormalizeTitle(t *testing.T) {
	cases := []struct {
		name    string
		in      string
		want    string
		wantErr bool
	}{
		{"折叠多余空白", "  会话   甲\n", "会话 甲", false},
		{"刚好上限", strings.Repeat("字", maxTitleRunes), strings.Repeat("字", maxTitleRunes), false},
		{"超过上限", strings.Repeat("字", maxTitleRunes+1), "", true},
		{"全空白等于清空", "   ", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := normalizeTitle(c.in)
			if c.wantErr {
				if err == nil {
					t.Fatalf("应报错，得到 %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != c.want {
				t.Fatalf("normalizeTitle = %q, want %q", got, c.want)
			}
		})
	}
}

// fork 之后只等旧转录所在目录里的新文件：出现就立刻返回，不等满超时。
func TestWaitForkTranscript(t *testing.T) {
	srv, _ := newTestServer(t, "")
	oldID := "88888888-9999-4aaa-8bbb-cccccccccccc"
	newID := "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	writeTranscript(t, srv.d.HistoryDir, oldID, srv.d.ProjectsRoot)

	// 旧转录都找不到时不必等：fork 读不到历史，也就没什么可等的。
	started := time.Now()
	srv.waitForkTranscript("aaaaaaaa-1111-4222-8333-444444444444", newID)
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("没有旧转录时不该干等: %v", elapsed)
	}

	writeTranscript(t, srv.d.HistoryDir, newID, srv.d.ProjectsRoot)
	started = time.Now()
	srv.waitForkTranscript(oldID, newID)
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("转录已存在时应立刻返回: %v", elapsed)
	}

	// 超时上限被调成 0 时只探一次就放弃（测试与降级路径都靠这个开关）。
	defer func(d time.Duration) { forkTranscriptWait = d }(forkTranscriptWait)
	forkTranscriptWait = 0
	started = time.Now()
	srv.waitForkTranscript(oldID, "bbbbbbbb-2222-4333-8444-555555555555")
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("上限为 0 时不该继续轮询: %v", elapsed)
	}
}

// 归档一条还有活在跑的对话：不带 force 时必须先挡下来（409 + 活动清单），
// 带 force 才真归档并结束进程。
//
// 这是 DSH `workspace/session-active` 的镜像：归档在网关里等价于 `Manager.Close`，
// 这一轮作废且不会自动继续。没有这道闸门时，侧栏悬停那一颗小图标就能把一轮正在
// 跑的工作连同子代理一起杀掉，而且**一句都不问**。
func TestArchiveActiveConversationRequiresForce(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "33333333-4444-4555-8666-777777777777"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)

	sess := session.New(id, srv.d.ProjectsRoot, &testBuffer{}, func(session.Event) {})
	// 让它真的处于 busy：ArchiveBlockers 读的就是这个状态。
	if err := sess.Prompt("在跑"); err != nil {
		t.Fatalf("prompt: %v", err)
	}
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "busy"}}
	mgr.sessions = map[string]*session.Session{id: sess}

	// 1) 不带 force：409 + 清单，且什么都没写、进程也没被关。
	body := `{"id":"` + id + `","archived":true}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("归档运行中的对话应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var blocked struct {
		Code     string `json:"code"`
		Activity []struct {
			Kind  string `json:"kind"`
			Count int    `json:"count"`
		} `json:"activity"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &blocked); err != nil {
		t.Fatal(err)
	}
	if blocked.Code != "conversation/active" {
		t.Fatalf("code = %q", blocked.Code)
	}
	if len(blocked.Activity) == 0 || blocked.Activity[0].Kind != "turn" {
		t.Fatalf("activity = %+v", blocked.Activity)
	}
	if got, _ := store.Get(id); got.Archived {
		t.Fatal("被挡下来的请求不该写归档标记")
	}
	if len(mgr.closed) != 0 {
		t.Fatalf("被挡下来时不该结束进程: %v", mgr.closed)
	}

	// 2) 带 force：真归档，并且顺手结束进程（它在后台占着内存）。
	body = `{"id":"` + id + `","archived":true,"force":true}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("带 force 应该放行，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); !got.Archived {
		t.Fatal("带 force 时应真的归档")
	}
	if len(mgr.closed) != 1 || mgr.closed[0] != id {
		t.Fatalf("归档应结束进程: %v", mgr.closed)
	}
}

// 空闲对话（会话不在跑）静默归档，不弹确认：归档它就是「从当前视图收起」。
func TestArchiveIdleConversationIsSilent(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "33333333-4444-4555-8666-888888888888"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	// 进程在跑但空闲（state=ready）：没有进行中的回合，也就不该拦。
	sess := session.New(id, srv.d.ProjectsRoot, &testBuffer{}, func(session.Event) {})
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}
	mgr.sessions = map[string]*session.Session{id: sess}

	body := `{"id":"` + id + `","archived":true}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("空闲对话应直接归档，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); !got.Archived {
		t.Fatal("归档没生效")
	}
}

// 删除对话要连转录文件一起删：只写墓碑的话磁盘上还留着一份完整历史，
// 用户看到的「删了」与磁盘上的状态不一致。
func TestDeleteConversationRemovesTranscriptFile(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "33333333-4444-4555-8666-777777777777"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	path := filepath.Join(srv.d.HistoryDir, "-tmp-work", id+".jsonl")
	// 会话目录（子代理转录 / 插话记账）也要一起消失。
	sub := filepath.Join(srv.d.HistoryDir, "-tmp-work", id, "subagents", "agent-a1.jsonl")
	if err := os.MkdirAll(filepath.Dir(sub), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sub, []byte(`{"type":"assistant","isSidechain":true}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("转录文件应被删除，stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(srv.d.HistoryDir, "-tmp-work", id)); !os.IsNotExist(err) {
		t.Fatalf("会话目录应被删除，stat err = %v", err)
	}
	// 进程也要先结束（否则 CLI 会把转录重新建出来）。
	closed := false
	for _, c := range mgr.closed {
		if c == id {
			closed = true
		}
	}
	if !closed {
		t.Fatalf("删除应先结束会话进程: %v", mgr.closed)
	}
	if got, _ := store.Get(id); !got.Deleted {
		t.Fatalf("墓碑没写下来: %+v", got)
	}
	// 历史列表里也不该再有它。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history", nil))
	var body struct {
		History []struct {
			ID string `json:"id"`
		} `json:"history"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, h := range body.History {
		if h.ID == id {
			t.Fatal("删除后仍出现在历史列表里")
		}
	}
}

// 删除空对话（没有转录）不能被「文件不存在」挡成失败。
func TestDeleteConversationWithoutTranscriptSucceeds(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "44444444-5555-4666-8777-888888888888"
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); !got.Deleted {
		t.Fatalf("墓碑没写下来: %+v", got)
	}
}

// 老版本软删除留下的残骸：墓碑在、转录也还在。历史记录页底部要能列出来并清掉。
func TestOrphanConversationsListAndPurge(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)

	// 1) 残骸：有转录、有 deleted 墓碑（旧版本的删除留下的）。
	orphanID := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeTranscript(t, srv.d.HistoryDir, orphanID, srv.d.ProjectsRoot)
	if err := store.Touch(orphanID, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(orphanID); err != nil {
		t.Fatal(err)
	}
	// 会话目录也要被算进体积并一起删掉。
	sub := filepath.Join(srv.d.HistoryDir, "-tmp-work", orphanID, "subagents", "agent-a1.jsonl")
	if err := os.MkdirAll(filepath.Dir(sub), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sub, []byte(`{"type":"assistant"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 2) 正常对话：有转录、没有墓碑——不能出现在残骸列表里。
	liveID := "88888888-9999-4aaa-8bbb-cccccccccccc"
	writeTranscript(t, srv.d.HistoryDir, liveID, srv.d.ProjectsRoot)
	if err := store.Touch(liveID, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}

	// 3) 墓碑对应的转录已经没了（正常删除之后的常态）：也不列。
	goneID := "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	if err := store.Touch(goneID, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(goneID); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations/orphans", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list code = %d: %s", rec.Code, rec.Body.String())
	}
	var list struct {
		Orphans []struct {
			ID       string `json:"id"`
			Title    string `json:"title"`
			Size     int64  `json:"size"`
			Messages int    `json:"messages"`
		} `json:"orphans"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Orphans) != 1 || list.Orphans[0].ID != orphanID {
		t.Fatalf("残骸列表应只含 %s: %+v", orphanID, list.Orphans)
	}
	if list.Orphans[0].Size <= 0 || list.Orphans[0].Messages == 0 {
		t.Fatalf("应报出体积与消息数: %+v", list.Orphans[0])
	}

	// 清理：转录 + 会话目录消失，墓碑记录本身也丢掉（它已经没有要挡的东西了）。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/orphans/purge", strings.NewReader(`{"ids":["`+orphanID+`"]}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("purge code = %d: %s", rec.Code, rec.Body.String())
	}
	var purged struct {
		Purged []string `json:"purged"`
		Failed []struct {
			ID    string `json:"id"`
			Error string `json:"error"`
		} `json:"failed"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &purged); err != nil {
		t.Fatal(err)
	}
	if len(purged.Purged) != 1 || purged.Purged[0] != orphanID || len(purged.Failed) != 0 {
		t.Fatalf("清理结果不对: %+v", purged)
	}
	if _, err := os.Stat(filepath.Join(srv.d.HistoryDir, "-tmp-work", orphanID+".jsonl")); !os.IsNotExist(err) {
		t.Fatalf("转录应被删除，stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(srv.d.HistoryDir, "-tmp-work", orphanID)); !os.IsNotExist(err) {
		t.Fatalf("会话目录应被删除，stat err = %v", err)
	}
	if _, ok := store.Get(orphanID); ok {
		t.Fatal("墓碑记录本身也该丢掉（磁盘上已经没有要挡的东西了）")
	}
	// 正常对话一个字节都不能动。
	if _, err := os.Stat(filepath.Join(srv.d.HistoryDir, "-tmp-work", liveID+".jsonl")); err != nil {
		t.Fatalf("正常对话的转录不该被动到: %v", err)
	}
}

// 传进来的 id 没有删除墓碑时跳过而不是报错：前端可能拿着刚被别处恢复的列表点进来。
func TestPurgeOrphansSkipsNonDeleted(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/orphans/purge", strings.NewReader(`{"ids":["`+id+`"]}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("purge code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Purged []string `json:"purged"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Purged) != 0 {
		t.Fatalf("没删过的对话不该被清理: %+v", body)
	}
	if _, err := os.Stat(filepath.Join(srv.d.HistoryDir, "-tmp-work", id+".jsonl")); err != nil {
		t.Fatalf("转录不该被动到: %v", err)
	}
	if got, _ := store.Get(id); got.Deleted {
		t.Fatalf("记录不该被改: %+v", got)
	}
}

// ids 为空 = 全部清掉（前端「全部清理」就是这么发的）。
func TestPurgeOrphansEmptyIDsMeansAll(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	var ids []string
	for _, id := range []string{
		"bbbbbbbb-1111-4222-8333-444444444444",
		"cccccccc-1111-4222-8333-444444444444",
	} {
		writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
		if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
			t.Fatal(err)
		}
		if err := store.Delete(id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/orphans/purge", strings.NewReader(`{}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("purge code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Purged []string `json:"purged"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Purged) != len(ids) {
		t.Fatalf("应清掉全部 %d 条: %+v", len(ids), body)
	}
	for _, id := range ids {
		if _, ok := store.Get(id); ok {
			t.Fatalf("%s 的墓碑记录应被丢掉", id)
		}
	}
}

// 打开一条历史对话（`PATCH {touch:true}`）不能改列表里的时间与顺序。
//
// 症状（用户报的）：点一下任何历史对话，它立刻变成「刚刚」并且跑到工作区最上面；
// 于是打开过的对话全部失去真实时间，历史列表被浏览顺序污染。
//
// 规则（对齐 DSH：`updatedAt = max(createdAt, lastPromptAt)`，打开会话不发
// `api-session/activity`）：列表那一行的时间与排序只看 `last_message_at`，
// 打开只推进 `last_active`（「默认恢复哪一条」）。
func TestTouchDoesNotReorderOrRestampList(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	older := "aaaaaaaa-1111-4222-8333-444444444444"
	newer := "bbbbbbbb-1111-4222-8333-444444444444"
	writeTranscript(t, srv.d.HistoryDir, older, root)
	writeTranscript(t, srv.d.HistoryDir, newer, root)
	// 转录自己的时间戳是 2026-11-16（见 writeTranscript），列表时间取「元数据与转录
	// 的较大者」，所以这里给两个更晚的时间，才能确定排序依据是元数据这一份。
	oldAt := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	newAt := oldAt.Add(time.Hour)
	for id, at := range map[string]time.Time{older: oldAt, newer: newAt} {
		if err := store.Ensure(conversation.Record{
			ID: id, Cwd: root, CreatedAt: at, LastActive: at, LastMessageAt: at,
		}); err != nil {
			t.Fatal(err)
		}
	}

	list := func() []struct {
		ID            string    `json:"id"`
		LastActive    time.Time `json:"last_active"`
		LastMessageAt time.Time `json:"last_message_at"`
	} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
		var body struct {
			Conversations []struct {
				ID            string    `json:"id"`
				LastActive    time.Time `json:"last_active"`
				LastMessageAt time.Time `json:"last_message_at"`
			} `json:"conversations"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		// fixture 里还有一条别的会话（sess-1）：只比这两条。
		out := body.Conversations[:0]
		for _, c := range body.Conversations {
			if c.ID == older || c.ID == newer {
				out = append(out, c)
			}
		}
		return out
	}

	before := list()
	if len(before) != 2 || before[0].ID != newer || before[1].ID != older {
		t.Fatalf("初始顺序 = %+v, want [newer older]", before)
	}

	// 打开那条「旧的」。
	body := `{"id":"` + older + `","touch":true}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("touch code = %d: %s", rec.Code, rec.Body.String())
	}

	after := list()
	if len(after) != 2 || after[0].ID != newer || after[1].ID != older {
		t.Fatalf("打开旧对话之后顺序被改了 = %+v", after)
	}
	var oldRow, newRow *struct {
		ID            string    `json:"id"`
		LastActive    time.Time `json:"last_active"`
		LastMessageAt time.Time `json:"last_message_at"`
	}
	for i := range after {
		switch after[i].ID {
		case older:
			oldRow = &after[i]
		case newer:
			newRow = &after[i]
		}
	}
	if oldRow == nil || !oldRow.LastMessageAt.Equal(oldAt) {
		t.Fatalf("打开不该改 last_message_at: %+v", oldRow)
	}
	if !oldRow.LastActive.After(oldAt) {
		t.Fatalf("打开应该推进 last_active（决定默认恢复哪一条）: %+v", oldRow)
	}
	if newRow == nil || !newRow.LastMessageAt.Equal(newAt) {
		t.Fatalf("另一条的时间被连带改了: %+v", newRow)
	}
	if rec, _ := store.Get(older); !rec.LastMessageAt.Equal(oldAt) {
		t.Fatalf("记录里的 last_message_at 被 touch 改了: %v", rec.LastMessageAt)
	}
}

// 列表那一行的时间与顺序**只看用户自己说的话**：模型输出不推进它。
//
// 症状（用户报的）：三条同时在跑的对话，侧栏三行「刚刚」来回洗牌。根因是列表的
// `last_message_at` 抄的是转录最后一行的时间，而那一行在一轮里几乎永远是助手正文
// 或工具回包——每次 `conversations.changed` 都按「模型吐到哪」重算一遍全部行。
//
// 口径对齐 DSH：`updatedAt = max(createdAt, lastPromptAt)`，`lastPromptAt` 只在
// `user/message && source.kind === 'user'` 时推进。回归守卫在
// `history.TestSummarizeTracksLastUserMessageNotModelOutput`，这条钉的是**网关组装**
// 有没有把那个字段接上（曾经接的是 `h.UpdatedAt`）。
func TestListTimeIgnoresModelOutput(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	id := "cccccccc-1111-4222-8333-444444444444"
	// 10:00 用户说了话，之后模型又跑了 9 分钟（转录一直在长）。
	writeTranscriptLines(t, srv.d.HistoryDir, id,
		`{"type":"user","sessionId":"`+id+`","cwd":"`+root+`","timestamp":"2026-12-04T10:00:00Z","message":{"role":"user","content":"跑一下测试"}}`,
		`{"type":"assistant","sessionId":"`+id+`","timestamp":"2026-12-04T10:09:00Z","message":{"role":"assistant","content":[{"type":"text","text":"跑完了"}]}}`,
	)

	var body struct {
		Conversations []struct {
			ID            string    `json:"id"`
			CreatedAt     time.Time `json:"created_at"`
			LastMessageAt time.Time `json:"last_message_at"`
		} `json:"conversations"`
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	var row *struct {
		ID            string    `json:"id"`
		CreatedAt     time.Time `json:"created_at"`
		LastMessageAt time.Time `json:"last_message_at"`
	}
	for i := range body.Conversations {
		if body.Conversations[i].ID == id {
			row = &body.Conversations[i]
		}
	}
	if row == nil {
		t.Fatalf("对话没进列表: %s", rec.Body.String())
	}
	if got := row.LastMessageAt.Format("2006-01-02T15:04:05Z"); got != "2026-12-04T10:00:00Z" {
		t.Fatalf("last_message_at = %s, want 用户那句话的时间（模型输出不该推进它）", got)
	}
	// created_at 必须是第一行，不是最后一行——否则前端的
	// `max(created_at, last_message_at)` 退化成一个值。
	if got := row.CreatedAt.Format("2006-01-02T15:04:05Z"); got != "2026-12-04T10:00:00Z" {
		t.Fatalf("created_at = %s, want 转录第一行的时间", got)
	}
}

// 一条还没说过话的新对话（只有创建时间、没有 last_message_at）不能排到最后：
// 排序用 `max(created_at, last_message_at)`，创建时间就是它的位置。
//
// 这里同时钉住「**不**回落到 last_active」：那条对话刚被点开过（last_active 很新），
// 如果还按打开时间兜底，它会顶到最前——正是这次拆掉的东西。
func TestBlankConversationSortsByCreatedAtNotLastActive(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	// old：很久以前说过话。
	oldID := "dddddddd-1111-4222-8333-444444444444"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)
	oldAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := store.Ensure(conversation.Record{
		ID: oldID, Cwd: root, CreatedAt: oldAt, LastActive: oldAt, LastMessageAt: oldAt,
	}); err != nil {
		t.Fatal(err)
	}
	// blank：刚建的空对话，没说过话，但刚被点开过（LastActive = 现在）。
	blankID := "eeeeeeee-1111-4222-8333-444444444444"
	blankAt := time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)
	if err := store.Ensure(conversation.Record{
		ID: blankID, Cwd: root, CreatedAt: blankAt,
		LastActive: time.Now(), // 刚刚打开
		Title:      "空对话",      // 有标题才不会被「幽灵条目」过滤掉
	}); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	var body struct {
		Conversations []struct {
			ID            string    `json:"id"`
			LastMessageAt time.Time `json:"last_message_at"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	var order []string
	for _, c := range body.Conversations {
		if c.ID == oldID || c.ID == blankID {
			order = append(order, c.ID)
		}
	}
	// blank 的创建时间（12-04）晚于 old 的最后说话（01-01），所以它在前。
	if len(order) != 2 || order[0] != blankID || order[1] != oldID {
		t.Fatalf("顺序 = %v, want [blank old]（按 max(created_at, last_message_at)）", order)
	}
}

// 权限档位要能从 PATCH 落进这条对话的记录。
//
// 它是**没有存活进程时**切换档位的唯一入口：前端只能写局部状态，而档位是下一次
// 拉起进程的启动参数（沙箱配置由它推导）。只写 `settings.permission_mode` 的话，
// 用户在这一页选「仅查看」，这条对话重开时仍按旧档位起来。
func TestPatchConversationPermissionMode(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "11111111-2222-3333-4444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations",
		strings.NewReader(`{"id":"`+id+`","permission_mode":"readOnly"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.PermissionMode != "readOnly" {
		t.Fatalf("档位没落盘: %q", got.PermissionMode)
	}

	// 认不出的值要挡在写盘之前：它会让下一次拉起会话直接起不来（或静默折成
	// default，用户以为自己选了「仅查看」）。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations",
		strings.NewReader(`{"id":"`+id+`","permission_mode":"workspace-write"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("未知档位应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.PermissionMode != "readOnly" {
		t.Fatalf("被拒的请求改了记录: %q", got.PermissionMode)
	}
}

// 模型选择要能从 PATCH 落进这条对话自己的记录。
//
// 这是「换模型只影响这一条对话」的落点：全局 Selected 只决定新建对话，前端在
// 已有对话里换模型时先把新选择 PATCH 到这里，重开进程才按它起。
func TestPatchConversationModel(t *testing.T) {
	srv, _ := newTestServer(t, "")
	// 这条用例只验落盘；提供商是否存在由另一条校验负责（这里没有配提供商）。
	srv.d.Settings = nil
	store := withConversationStore(t, srv)
	id := "22222222-3333-4555-8666-777777777777"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations",
		strings.NewReader(`{"id":"`+id+`","provider":"gw","model":"deepseek","effort":"low"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.Provider != "gw" || got.Model != "deepseek" || got.Effort != "low" {
		t.Fatalf("模型没落盘: %+v", got)
	}

	// 推理强度的空串是**有效值**（默认档），必须能清掉旧档位——与 UpdateMetaMode
	// 的「空串不改」不同，否则切回默认之后重开又回到 low。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations",
		strings.NewReader(`{"id":"`+id+`","provider":"gw","model":"deepseek","effort":""}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.Effort != "" {
		t.Fatalf("档位应被清成默认，实际 %q", got.Effort)
	}

	// 只给一半（缺 model）要挡在写盘之前：半截记录会让下一次重开退回全局默认。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations",
		strings.NewReader(`{"id":"`+id+`","provider":"gw2"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 model 应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if got, _ := store.Get(id); got.Provider != "gw" {
		t.Fatalf("被拒的请求改了记录: %+v", got)
	}
}

// 重开进程必须按**这条对话记录的**权限档位起。
//
// 沙箱配置（denyWrite / allowUnsandboxed）是进程启动参数，按哪个档位起决定了
// 「仅查看」到底写不写得动。这条路径漏掉档位时，一次空闲回收 / 改代理重启
// 就把它静默换回全局默认，而界面上什么都没变。
func TestResumeKeepsConversationPermissionMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "33333333-4444-4555-8666-777777777777"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := store.SetPermissionMode(id, "readOnly"); err != nil {
		t.Fatal(err)
	}

	// 请求里带的是另一个档位：记录里那份才是用户的选择，必须优先。
	body := `{"cwd":"` + srv.d.ProjectsRoot + `","resume":"` + id + `","permission_mode":"default"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastPermissionMode != "readOnly" {
		t.Fatalf("重开用的档位 = %q，want readOnly（记录优先于请求）", mgr.lastPermissionMode)
	}
}

// 「从某条回答处分叉」：网关要把 at_seq 原样交给 manager（截断在那一层做）。
func TestForkConversationPassesAtSeq(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "33333333-4444-4555-8666-999999999999"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)

	body := `{"id":"` + oldID + `","at_seq":7}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork code = %d: %s", rec.Code, rec.Body.String())
	}
	if got := srv.d.Manager.(*fakeMgr).lastForkAtSeq; got != 7 {
		t.Fatalf("传给 manager 的 atSeq = %d，期望 7", got)
	}
}

// 负数（前端算错 / 手写请求）按「复制整份」处理，不能变成「复制 0 行」造出空转录。
func TestForkConversationNegativeAtSeqMeansFull(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	oldID := "33333333-4444-4555-8666-aaaaaaaaaaaa"
	writeTranscript(t, srv.d.HistoryDir, oldID, root)

	body := `{"id":"` + oldID + `","at_seq":-5}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork code = %d: %s", rec.Code, rec.Body.String())
	}
	if got := srv.d.Manager.(*fakeMgr).lastForkAtSeq; got != 0 {
		t.Fatalf("负数的 atSeq 应当折成 0（复制整份），实际 %d", got)
	}
}

// 新建会话时请求里带的权限档位要用上：那是**新对话页上临时选的那一档**
// （`store.newChatPermission`，只作用于这一次新建、不写设置）。
//
// 以前这条路径只从设置里取默认：草稿页上换一档，发首条消息起来的进程仍是旧的
// 那一档——而权限档位带着沙箱配置，差一档就是「界面写着仅查看、进程却写得了文件」。
func TestCreateSessionUsesRequestedPermissionMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	body := `{"cwd":"` + srv.d.ProjectsRoot + `","permission_mode":"readOnly"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastPermissionMode != "readOnly" {
		t.Fatalf("新建用的档位 = %q，want readOnly", mgr.lastPermissionMode)
	}
}

// 认不出的档位挡在写入那一刻：交给 manager 会被静默折成 default，
// 用户以为自己选了「仅查看」而进程在另一档上跑。
func TestCreateSessionRejectsUnknownPermissionMode(t *testing.T) {
	srv, _ := newTestServer(t, "")
	body := `{"cwd":"` + srv.d.ProjectsRoot + `","permission_mode":"workspace-write"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d，want 400: %s", rec.Code, rec.Body.String())
	}
}

// 回归：claude 的保留期清理掉转录之后，「取消归档」不能把没有转录的条目放回侧栏。
//
// 踩过的现场（2026-12-13，CLI 的 cleanupPeriodDays 删了 567 条转录）：
//   - 有标题的：取消归档后照旧显示——那条记录本来就该看得见（用户认得出是它）；
//   - 无标题的：取消归档后被列出来、标题回落成「新对话」，点进去才知道转录没了。
//
// 根因是幽灵条目过滤把 `Archived` 与 `Pinned` 并列当成「用户动过就放行」——
// 归档只写在 conversations.json 里，它**不会**让一条没有转录的对话重新可以 --resume。
func TestUnarchivedTranscriptLessGhostStaysHidden(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot

	// 转录已被 claude 的保留期清掉，只剩元数据（标题为空 = 「新对话」那一类）。
	ghost := "99999999-1111-4222-8333-444444444444"
	if err := store.Touch(ghost, root); err != nil {
		t.Fatal(err)
	}
	if err := store.SetArchived(ghost, true); err != nil {
		t.Fatal(err)
	}
	// 再取消归档：这正是用户点「取消归档」的动作。
	if err := store.SetArchived(ghost, false); err != nil {
		t.Fatal(err)
	}

	// 有标题的那一类：取消归档后仍然要看得见（用户认得出是它，只是打不开）。
	titled := "99999999-2222-4333-8444-555555555555"
	if err := store.Touch(titled, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename(titled, "清掉之后还剩标题的对话"); err != nil {
		t.Fatal(err)
	}
	if err := store.SetArchived(titled, true); err != nil {
		t.Fatal(err)
	}
	if err := store.SetArchived(titled, false); err != nil {
		t.Fatal(err)
	}

	// 归档态仍在时也要挡：侧栏「显示已归档」不该列出这一条。
	stillArchived := "99999999-3333-4444-8555-666666666666"
	if err := store.Touch(stillArchived, root); err != nil {
		t.Fatal(err)
	}
	if err := store.SetArchived(stillArchived, true); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID       string `json:"id"`
			Archived bool   `json:"archived"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, c := range body.Conversations {
		seen[c.ID] = true
	}
	if seen[ghost] {
		t.Fatalf("取消归档的无标题幽灵条目不该回到侧栏（会显示成「新对话」、点进去报错）")
	}
	if seen[stillArchived] {
		t.Fatalf("仍在归档态的无标题幽灵条目也不该显示")
	}
	if !seen[titled] {
		t.Fatalf("有标题的那条要保留：用户认得出是它，只是打不开")
	}
	// 记录一律不删：转录真出现时（或用户改名）它要能自己回来。
	for _, id := range []string{ghost, titled, stillArchived} {
		if _, ok := store.Get(id); !ok {
			t.Fatalf("%s 的元数据不该被顺手删掉", id)
		}
	}
}

// 「记录还在、转录已被 claude 的保留期清理掉」的空壳记录：列出来、能清掉，
// 但**只清记录、绝不碰磁盘**，且判据在清理那一刻再查一遍。
func TestLostTranscriptConversationsListAndPurge(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot

	// A：无标题（「取消归档后显示成新对话」的那一类）。
	ghost := "aaaa1111-2222-4333-8444-555555555555"
	if err := store.Touch(ghost, root); err != nil {
		t.Fatal(err)
	}
	// B：**有标题**——也要列（第一版排除了它，实测漏掉 160 条）。
	titled := "aaaa1111-2222-4333-8444-666666666666"
	if err := store.Touch(titled, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename(titled, "有标题但没有转录"); err != nil {
		t.Fatal(err)
	}
	// C：**已删除墓碑**——也要列（orphan 接口要求「转录还在」，这些在那儿永远不出现，
	// 实测漏掉 134 条）。
	tomb := "aaaa1111-2222-4333-8444-888888888888"
	if err := store.Touch(tomb, root); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(tomb); err != nil {
		t.Fatal(err)
	}
	// D：有转录 → 不是残骸。
	realConv := "aaaa1111-2222-4333-8444-777777777777"
	if err := store.Touch(realConv, root); err != nil {
		t.Fatal(err)
	}
	writeTranscript(t, srv.d.HistoryDir, realConv, root)

	listLost := func() map[string]lostTranscriptEntry {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations/lost", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET code = %d: %s", rec.Code, rec.Body.String())
		}
		var body struct {
			Lost []lostTranscriptEntry `json:"lost"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		seen := map[string]lostTranscriptEntry{}
		for _, e := range body.Lost {
			seen[e.ID] = e
		}
		return seen
	}

	seen := listLost()
	for _, want := range []string{ghost, titled, tomb} {
		if _, ok := seen[want]; !ok {
			t.Fatalf("%s 应当列出来: %v", want, seen)
		}
	}
	if seen[realConv].ID != "" {
		t.Fatalf("有转录的不是残骸: %v", seen)
	}
	if !seen[tomb].Deleted {
		t.Fatal("墓碑那一类要标出 deleted，界面据此说明「清掉不丢内容」")
	}
	if seen[titled].Title != "有标题但没有转录" {
		t.Fatalf("标题要带出来（界面上用它显示名字）: %+v", seen[titled])
	}

	// 全部清掉：只删记录，磁盘上的转录一根汗毛不动。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/lost/purge", strings.NewReader(`{}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("purge code = %d: %s", rec.Code, rec.Body.String())
	}
	for _, id := range []string{ghost, titled, tomb} {
		if _, ok := store.Get(id); ok {
			t.Fatalf("%s 的记录应当被彻底清掉（不是写墓碑）", id)
		}
	}
	if _, ok := store.Get(realConv); !ok {
		t.Fatal("有转录的那条不该被清")
	}
	if !history.TranscriptExists(srv.d.HistoryDir, realConv) {
		t.Fatal("这个入口绝不能删磁盘上的转录")
	}
	if len(listLost()) != 0 {
		t.Fatalf("清完之后列表应当是空的: %v", listLost())
	}
}

// 清理那一刻要**重查判据**：列表拉到一半、用户点清理之间，对话可能已经重新有了
// 转录（别的设备 --resume 起来了，或它刚被打开）。照着旧列表盲删就是把一条
// 正在跑的对话从列表里抹掉。
func TestPurgeLostTranscriptRechecksBeforeDeleting(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	root := srv.d.ProjectsRoot

	id := "bbbb1111-2222-4333-8444-555555555555"
	if err := store.Touch(id, root); err != nil {
		t.Fatal(err)
	}
	// 转录在这之后才出现（模拟「列表拉取之后、点清理之前」的窗口）。
	writeTranscript(t, srv.d.HistoryDir, id, root)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/conversations/lost/purge", strings.NewReader(`{"ids":["`+id+`"]}`))
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, ok := store.Get(id); !ok {
		t.Fatal("转录已经回来的对话不该被清掉")
	}
	var body struct {
		Purged []string `json:"purged"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Purged) != 0 {
		t.Fatalf("不该有任何一条被清: %v", body.Purged)
	}
}

// 列表要给历史记录页**转录文件的 mtime**（保留期倒计时的起点）。
//
// 它不能回落到 `created_at` / `last_message_at` / `last_active`：claude 的 sweep 按
// 文件 mtime 判定，另外三个与清理时刻都不是一回事（见坑库 persistence-replay 4.4.2）。
// 没有转录的条目（新建的空对话）没有 mtime，前端据此不显示倒计时。
func TestConversationsListReportsFileModTime(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, root)

	// 显式给存档一个旧 mtime：内容里的时间戳是 2026-11，两者必须能分辨开。
	path := filepath.Join(srv.d.HistoryDir, "-tmp-work", id+".jsonl")
	past := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(path, past, past); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID          string `json:"id"`
			FileModTime string `json:"file_mod_time"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	var row *struct {
		ID          string `json:"id"`
		FileModTime string `json:"file_mod_time"`
	}
	for i := range body.Conversations {
		if body.Conversations[i].ID == id {
			row = &body.Conversations[i]
		}
	}
	if row == nil {
		t.Fatalf("列表里没有这条对话: %s", rec.Body.String())
	}
	mod, err := time.Parse(time.RFC3339Nano, row.FileModTime)
	if err != nil {
		t.Fatalf("file_mod_time = %q: %v", row.FileModTime, err)
	}
	if d := mod.Sub(past); d < -time.Second || d > time.Second {
		t.Fatalf("file_mod_time = %v, want ≈ %v", mod, past)
	}
}

// 续期：PATCH `{extend:true}` 把转录文件 mtime 推到现在，并推一次
// `conversations.changed`（别的设备上那一行的倒计时也变了）。
func TestConversationsExtendRetention(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withConversationStore(t, srv)
	root := srv.d.ProjectsRoot
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, root)

	path := filepath.Join(srv.d.HistoryDir, "-tmp-work", id+".jsonl")
	old := time.Now().Add(-179 * 24 * time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	body := strings.NewReader(`{"id":"` + id + `","extend":true}`)
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", body))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(info.ModTime()); d > time.Minute {
		t.Fatalf("mtime = %v, want ≈ now（续期没生效）", info.ModTime())
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// 续期只动 mtime：转录内容一个字节都不该变（多一行就是一条假消息）。
	if !bytes.Equal(before, after) {
		t.Fatalf("转录内容被改了")
	}

	// 列表回包里那条的 file_mod_time 跟着走：历史页据此重算倒计时。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	var list struct {
		Conversations []struct {
			ID          string `json:"id"`
			FileModTime string `json:"file_mod_time"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	for _, c := range list.Conversations {
		if c.ID != id {
			continue
		}
		mod, err := time.Parse(time.RFC3339Nano, c.FileModTime)
		if err != nil {
			t.Fatal(err)
		}
		if time.Since(mod) > time.Minute {
			t.Fatalf("file_mod_time = %v, want ≈ now", mod)
		}
	}

	// 没有转录的条目回 404，不报成功。
	rec = httptest.NewRecorder()
	body = strings.NewReader(`{"id":"` + id + `","extend":true}`)
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", body))
	if rec.Code != http.StatusOK {
		t.Fatalf("二次续期 code = %d: %s", rec.Code, rec.Body.String())
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	body = strings.NewReader(`{"id":"` + id + `","extend":true}`)
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/conversations", body))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("转录没了 code = %d, want 404: %s", rec.Code, rec.Body.String())
	}
}
