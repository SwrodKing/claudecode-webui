package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"ccweb/backend/internal/gitctl"
)

func initTurnChangesRepo(t *testing.T, dir string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	runGit(t, dir, "init", "-q")
	runGit(t, dir, "config", "user.email", "test@example.com")
	runGit(t, dir, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "commit", "-qm", "init")
}

type turnChangesBody struct {
	Available bool               `json:"available"`
	Root      string             `json:"root"`
	Changes   *gitctl.TurnResult `json:"changes"`
}

func getTurnChanges(t *testing.T, srv *Server, id string) turnChangesBody {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/session/turn-changes?id="+url.QueryEscape(id), nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body turnChangesBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析: %v (%s)", err, rec.Body.String())
	}
	return body
}

// finishTurn 模拟这一轮结束（会话回到 ready）：轮末结果只在这之后才允许算并冻结。
func finishTurn(t *testing.T, srv *Server, id string) {
	t.Helper()
	srv.NoteSessionState(id, json.RawMessage(`{"state":"ready"}`))
}

func TestTurnChangesEndpointReportsGitEdits(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)

	srv.NoteTurnStart("sess-1", repo)
	// 模拟模型用 Bash 直接改文件：没有 Edit/Write 工具调用，git 仍然看得到。
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "bash-new.txt"), []byte("x\ny\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-1")

	body := getTurnChanges(t, srv, "sess-1")
	if !body.Available || body.Changes == nil {
		t.Fatalf("body = %+v", body)
	}
	if body.Changes.Total != 2 {
		t.Fatalf("total = %d, files = %+v", body.Changes.Total, body.Changes.Files)
	}
	names := map[string]gitctl.TurnFile{}
	for _, f := range body.Changes.Files {
		names[f.Display] = f
	}
	if a, ok := names["a.txt"]; !ok || a.Added != 1 {
		t.Fatalf("a.txt = %+v", a)
	}
	if n, ok := names["bash-new.txt"]; !ok || !n.Created || n.Added != 2 {
		t.Fatalf("bash-new.txt = %+v", n)
	}
}

// 上一轮留下的未提交改动，这一轮只执行 git commit：提交本身不是本轮编辑，
// 接口不能把上一轮的文件算到这一轮卡片上。
func TestTurnChangesEndpointIgnoresCommitOfPreexistingDirty(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nprior\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "prev.txt"), []byte("already\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv.NoteTurnStart("sess-commit", repo)
	// 本轮只提交，没有改任何文件内容。
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "commit prior work")
	finishTurn(t, srv, "sess-commit")

	body := getTurnChanges(t, srv, "sess-commit")
	if !body.Available || body.Changes == nil {
		t.Fatalf("提交后仍应有基线可用: %+v", body)
	}
	if body.Changes.Total != 0 || len(body.Changes.Files) != 0 || body.Changes.Added != 0 || body.Changes.Removed != 0 {
		t.Fatalf("只提交基线里已有的改动不该算本轮编辑: %+v", body.Changes)
	}
}

// 基线里已有的未提交改动，本轮又补了一点再提交：只报本轮新增的增量。
func TestTurnChangesEndpointCommitOfPreexistingDirtyCountsDelta(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nprior\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-commit-delta", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nprior\nturn\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "turn work")
	finishTurn(t, srv, "sess-commit-delta")

	body := getTurnChanges(t, srv, "sess-commit-delta")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("body = %+v", body)
	}
	if f := body.Changes.Files[0]; f.Display != "a.txt" || f.Added != 1 || f.Removed != 0 {
		t.Fatalf("a.txt = %+v, want 本轮增量 +1", f)
	}
}

func TestTurnChangesEndpointWithoutBaselineIsUnavailable(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 没拍过基线的会话（例如刚重启 / 打开一条历史对话）：明确回 available:false，
	// 前端据此退回工具推导，而不是当成「本轮一个文件都没改」。
	body := getTurnChanges(t, srv, "never-started")
	if body.Available || body.Changes != nil {
		t.Fatalf("body = %+v", body)
	}
}

func TestTurnChangesEndpointNotGitRepoIsUnavailable(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 授权根下的一个非仓库子目录：不成 repo 时明确回 available:false。
	sub := filepath.Join(srv.d.ProjectsRoot, "plain")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-plain", sub)
	finishTurn(t, srv, "sess-plain")
	body := getTurnChanges(t, srv, "sess-plain")
	if body.Available {
		t.Fatalf("非仓库不应 available: true: %+v", body)
	}
}

func TestTurnChangesEndpointRequiresAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/session/turn-changes?id=x", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
}

func TestTurnChangesFollowsSessionIDReplaceAndSurvivesCloseAndRestart(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("old-id", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nchanged\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "old-id")
	// /clear 换了会话 id：基线跟着搬，新 id 仍能拿到同一轮结果。
	srv.NoteSessionReplaced("old-id", "new-id")
	if body := getTurnChanges(t, srv, "new-id"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("/clear 后基线没搬过去: %+v", body)
	}
	if body := getTurnChanges(t, srv, "old-id"); body.Available {
		t.Fatalf("旧 id 应已摘掉: %+v", body)
	}
	// 会话进程关闭（空闲回收 / 崩溃 / 服务重启）只清内存，落盘的基线/结果还在：
	// 重开这条对话时轮末改动卡必须还是同一份（以前连基线一起丢，卡片退回工具推导，
	// Bash / 子代理改的文件全不见）。
	srv.NoteSessionClosed("new-id")
	if body := getTurnChanges(t, srv, "new-id"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("会话关闭后改动卡信息丢了: %+v", body)
	}
	// 整个 ccweb 进程重启（内存表清空）之后仍从磁盘恢复同一份答案。
	fresh := New(srv.d, nil)
	if body := getTurnChanges(t, fresh, "new-id"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("重启后改动卡信息丢了: %+v", body)
	}
}

// 轮初基线落盘、结果还没人来问过就重启：重启后能按落盘基线现算，且 stamp 还在
// （基线里本来就脏的文件不能被算成本轮编辑）。
func TestTurnChangesSurviveRestartFromPersistedBaseline(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, "old.txt"), []byte("pre\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-restart", repo)
	// 模拟模型用 Bash 直接改文件：没有 Edit/Write 工具调用，git 仍然看得到。
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 还没人来问过（结果尚未落盘）就重启了。
	fresh := New(srv.d, nil)
	body := getTurnChanges(t, fresh, "sess-restart")
	if !body.Available || body.Changes == nil {
		t.Fatalf("重启后应能从落盘基线现算: %+v", body)
	}
	if body.Changes.Total != 1 {
		t.Fatalf("total = %d, files = %+v", body.Changes.Total, body.Changes.Files)
	}
	if a := body.Changes.Files[0]; a.Display != "a.txt" || a.Added != 1 || a.Removed != 0 {
		t.Fatalf("a.txt = %+v, want +1", a)
	}
}

// 算好的结果随基线一起落盘：轮末之后磁盘又被别人动过，重启后仍报「第一次来问时」
// 的那份答案（与内存缓存同一口径，不重算）。
func TestTurnChangesComputedResultFrozenAcrossRestart(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("sess-frozen", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-frozen")
	if body := getTurnChanges(t, srv, "sess-frozen"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("第一次查询: %+v", body)
	}
	// 轮末之后磁盘上又多了一个文件：重启后的卡片不该把它算进来。
	if err := os.WriteFile(filepath.Join(repo, "later.txt"), []byte("later\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fresh := New(srv.d, nil)
	body := getTurnChanges(t, fresh, "sess-frozen")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("重启后应沿用已落盘的结果: %+v", body)
	}
	if f := body.Changes.Files[0]; f.Display != "a.txt" {
		t.Fatalf("files = %+v, want only a.txt", body.Changes.Files)
	}
}

// 新一轮开始（又拍了一次基线）会覆盖上一轮落盘的结果；非仓库目录的新一轮则把
// 旧结果清掉——重启后也不能把上一轮的改动挂到这一轮上。
func TestTurnChangesNewRoundReplacesPersistedResult(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("sess-next", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-next")
	if body := getTurnChanges(t, srv, "sess-next"); !body.Available || body.Changes.Total != 1 {
		t.Fatalf("第一轮: %+v", body)
	}

	// 第二轮：基线重新拍（此时 a.txt 已经是脏的），本轮什么都没改。
	srv.NoteTurnStart("sess-next", repo)
	finishTurn(t, srv, "sess-next")
	if body := getTurnChanges(t, srv, "sess-next"); !body.Available || body.Changes.Total != 0 {
		t.Fatalf("新一轮不该沿用上一轮的结果: %+v", body)
	}
	fresh := New(srv.d, nil)
	if body := getTurnChanges(t, fresh, "sess-next"); !body.Available || body.Changes.Total != 0 {
		t.Fatalf("重启后新一轮也不该沿用上一轮: %+v", body)
	}

	// 同一 id 在非仓库目录开始新一轮：上一轮的落盘文件要删掉。
	plain := t.TempDir()
	if _, err := srv.d.Workspaces.Add(plain); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-next", plain)
	finishTurn(t, srv, "sess-next")
	if body := getTurnChanges(t, srv, "sess-next"); body.Available {
		t.Fatalf("非仓库不应 available: %+v", body)
	}
	fresh2 := New(srv.d, nil)
	if body := getTurnChanges(t, fresh2, "sess-next"); body.Available {
		t.Fatalf("非仓库新一轮重启后也不该沿用旧结果: %+v", body)
	}
}

// 对话删除时落盘的基线文件一起清掉，不留孤儿文件。
func TestTurnChangesDroppedWhenConversationDeleted(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	store := withConversationStore(t, srv)
	if err := store.Touch("sess-del", repo); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-del", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-del")
	if body := getTurnChanges(t, srv, "sess-del"); !body.Available {
		t.Fatalf("删除前应可用: %+v", body)
	}
	path := srv.turnGitPath("sess-del")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("基线应已落盘: %v", err)
	}
	blobDir := srv.turnBlobDir("sess-del")
	if entries, err := os.ReadDir(blobDir); err != nil || len(entries) == 0 {
		t.Fatalf("内容源 blob 应已落盘: %v (%v)", entries, err)
	}
	req := httptest.NewRequest(http.MethodDelete, "/api/conversations?id=sess-del", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("删除对话 code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("对话删除后基线文件应被删掉，stat err = %v", err)
	}
	if _, err := os.Stat(blobDir); !os.IsNotExist(err) {
		t.Fatalf("对话删除后 blob 目录应被删掉，stat err = %v", err)
	}
	if body := getTurnChanges(t, srv, "sess-del"); body.Available {
		t.Fatalf("删除后不应再可用: %+v", body)
	}
}

// 不安全的会话 id 不能拼进落盘路径（路径穿越）。
func TestTurnChangesUnsafeIDIsNotPersisted(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("../escape", repo)
	if path := srv.turnGitPath("../escape"); path != "" {
		t.Fatalf("不安全的 id 不该有落盘路径: %q", path)
	}
	if entries, err := os.ReadDir(filepath.Join(srv.d.Cfg.DataDir, turnGitDirName)); err == nil && len(entries) != 0 {
		t.Fatalf("不该写出文件: %v", entries)
	}
}

func TestTurnChangesEndpointWorkspaceWithSubdirRepo(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 会话开在工作区根（不是仓库），仓库在子目录里——用户截图里的部署形态。
	ws := srv.d.ProjectsRoot
	repo := filepath.Join(ws, "app")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	initTurnChangesRepo(t, repo)
	// 基线之前就脏的未跟踪文件：本轮没动过，不该混进卡片。
	if err := os.WriteFile(filepath.Join(repo, "old.txt"), []byte("pre\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv.NoteTurnStart("sess-ws", ws)
	// 模拟模型用 Bash 追加 / 新建：没有 Edit/Write 工具调用，git 必须看得到。
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("x\ny\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-ws")

	body := getTurnChanges(t, srv, "sess-ws")
	if !body.Available || body.Changes == nil {
		t.Fatalf("工作区根下的仓库应可用: %+v", body)
	}
	if body.Changes.Total != 2 {
		t.Fatalf("total = %d, files = %+v", body.Changes.Total, body.Changes.Files)
	}
	names := map[string]gitctl.TurnFile{}
	for _, f := range body.Changes.Files {
		names[f.Display] = f
	}
	if a, ok := names["app/a.txt"]; !ok || a.Added != 1 {
		t.Fatalf("app/a.txt = %+v (files=%+v)", a, body.Changes.Files)
	}
	if n, ok := names["app/new.txt"]; !ok || !n.Created || n.Added != 2 {
		t.Fatalf("app/new.txt = %+v", n)
	}
	if find := names["app/old.txt"]; find.Display != "" {
		t.Fatalf("基线里已有的未跟踪文件不该出现: %+v", find)
	}
	if len(body.Changes.Roots) != 1 {
		t.Fatalf("roots = %v, want 1 个仓库", body.Changes.Roots)
	}
}

func TestTurnChangesEndpointMergesSiblingReposInWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	ws := srv.d.ProjectsRoot
	repo1 := filepath.Join(ws, "app1")
	repo2 := filepath.Join(ws, "app2")
	for _, dir := range []string{repo1, repo2} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		initTurnChangesRepo(t, dir)
	}

	srv.NoteTurnStart("sess-multi", ws)
	for _, dir := range []string{repo1, repo2} {
		if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\nchanged\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	finishTurn(t, srv, "sess-multi")

	body := getTurnChanges(t, srv, "sess-multi")
	if !body.Available || body.Changes == nil {
		t.Fatalf("多仓库工作区应可用: %+v", body)
	}
	if body.Changes.Total != 2 {
		t.Fatalf("total = %d, files = %+v", body.Changes.Total, body.Changes.Files)
	}
	names := map[string]gitctl.TurnFile{}
	for _, f := range body.Changes.Files {
		names[f.Display] = f
	}
	for _, want := range []string{"app1/a.txt", "app2/a.txt"} {
		if f, ok := names[want]; !ok || f.Added != 1 {
			t.Fatalf("%s = %+v (files=%+v)", want, f, body.Changes.Files)
		}
	}
	if body.Changes.Root != "" {
		t.Fatalf("多仓库时 root 应为空串，实际 %q", body.Changes.Root)
	}
	if len(body.Changes.Roots) != 2 {
		t.Fatalf("roots = %v, want 2 个仓库", body.Changes.Roots)
	}
}

// 轮还没结束（会话仍在跑）时来的查询不能把当前磁盘算出来的结果冻结；尤其是轮初
// 那份空结果。前端刚发出消息、session.state=busy 还没到达时会把新一轮误判成已结束
// 并立刻来问 /api/session/turn-changes，缓存了空结果的话整轮结束后的改动卡会把它
// 当成最终答案，把本轮的改动全部丢掉（用户看到「已编辑」闪现一下又消失）。
func TestTurnChangesMidTurnQueryDoesNotFreeze(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)

	srv.NoteTurnStart("sess-mid", repo)
	// 轮初（还没改文件）就来问：未结束，不返回结果、更不能落盘 done。
	if body := getTurnChanges(t, srv, "sess-mid"); body.Available || body.Changes != nil {
		t.Fatalf("轮未结束不应返回冻结结果: %+v", body)
	}
	// 这一轮里改文件并提交。
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nturn\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("n\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "turn work")
	// 轮中再问一次：仍不冻结（否则会把半截结果当成最终答案）。
	if body := getTurnChanges(t, srv, "sess-mid"); body.Available || body.Changes != nil {
		t.Fatalf("轮中查询不应冻结结果: %+v", body)
	}
	// 会话回到 ready 之后：正常算出本轮（已提交）的改动。
	finishTurn(t, srv, "sess-mid")
	body := getTurnChanges(t, srv, "sess-mid")
	if !body.Available || body.Changes == nil || body.Changes.Total != 2 {
		t.Fatalf("轮末应返回本轮提交掉的改动: %+v", body)
	}
	names := map[string]gitctl.TurnFile{}
	for _, f := range body.Changes.Files {
		names[f.Display] = f
	}
	if a := names["a.txt"]; a.Added != 1 || a.Created {
		t.Fatalf("a.txt = %+v, want +1", a)
	}
	if n := names["new.txt"]; n.Added != 1 || !n.Created {
		t.Fatalf("new.txt = %+v, want 新建 +1", n)
	}
	// 算完冻结：轮末之后再改磁盘不影响这一轮的答案。
	if err := os.WriteFile(filepath.Join(repo, "later.txt"), []byte("x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	again := getTurnChanges(t, srv, "sess-mid")
	if !again.Available || again.Changes == nil || again.Changes.Total != 2 {
		t.Fatalf("轮末结果应保持冻结: %+v", again)
	}
}
