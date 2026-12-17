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

func TestTurnChangesFollowsSessionIDReplaceAndDropsOnClose(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("old-id", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\nchanged\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// /clear 换了会话 id：基线跟着搬，新 id 仍能拿到同一轮结果。
	srv.NoteSessionReplaced("old-id", "new-id")
	if body := getTurnChanges(t, srv, "new-id"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("/clear 后基线没搬过去: %+v", body)
	}
	if body := getTurnChanges(t, srv, "old-id"); body.Available {
		t.Fatalf("旧 id 应已摘掉: %+v", body)
	}
	// 会话关闭后清掉条目，避免表随对话数无限增长。
	srv.NoteSessionClosed("new-id")
	if body := getTurnChanges(t, srv, "new-id"); body.Available {
		t.Fatalf("关闭后应不可用: %+v", body)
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
