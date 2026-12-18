package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
)

func assistantToolFrame(tool, input string) json.RawMessage {
	return json.RawMessage(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"` +
		tool + `","input":` + input + `}]}}`)
}

type turnDiffBody struct {
	Kind    string         `json:"kind"`
	Path    string         `json:"path"`
	Display string         `json:"display"`
	Before  *bool          `json:"before"`
	After   *bool          `json:"after"`
	Hunks   []turnDiffHunk `json:"hunks"`
	Coarse  bool           `json:"coarse"`
}

func getTurnDiff(t *testing.T, srv *Server, id string, index int) turnDiffBody {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet,
		"/api/session/turn-diff?id="+url.QueryEscape(id)+"&index="+strconv.Itoa(index), nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("turn-diff code = %d: %s", rec.Code, rec.Body.String())
	}
	var body turnDiffBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析 diff: %v (%s)", err, rec.Body.String())
	}
	return body
}

// 仓库内被 .gitignore 忽略的文件：git 看不见，靠 assistant 帧上的文件工具捕获兜底。
func TestTurnCaptureIgnoredFileInsideRepo(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("secret.log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".gitignore")
	runGit(t, repo, "commit", "-qm", "ignore")
	secret := filepath.Join(repo, "secret.log")
	if err := os.WriteFile(secret, []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv.NoteTurnStart("sess-ign", repo)
	// assistant 帧先到：Write 还没执行，此刻文件内容就是本轮改前内容。
	srv.ObserveTurnFrame("sess-ign", "assistant",
		assistantToolFrame("Write", `{"file_path":"`+secret+`","content":"old\nnew\n"}`))
	if err := os.WriteFile(secret, []byte("old\nnew\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-ign")

	body := getTurnChanges(t, srv, "sess-ign")
	if !body.Available || body.Changes == nil {
		t.Fatalf("忽略文件应靠捕获出现在结果里: %+v", body)
	}
	if body.Changes.Total != 1 || len(body.Changes.Files) != 1 {
		t.Fatalf("files = %+v", body.Changes.Files)
	}
	f := body.Changes.Files[0]
	if f.Display != "secret.log" || f.Added != 1 || f.Removed != 0 || f.Created {
		t.Fatalf("secret.log = %+v", f)
	}
	diff := getTurnDiff(t, srv, "sess-ign", 0)
	if diff.Kind != "text" || diff.Before == nil || !*diff.Before || diff.After == nil || !*diff.After {
		t.Fatalf("diff = %+v", diff)
	}
	if !reflect.DeepEqual(diff.Hunks[0].Lines, []string{" old", "+new"}) {
		t.Fatalf("diff lines = %#v", diff.Hunks[0].Lines)
	}

	// 新一轮开始：旧捕获（及 blob）不能沿用到新一轮。
	srv.NoteTurnStart("sess-ign", repo)
	finishTurn(t, srv, "sess-ign")
	if _, err := os.Stat(srv.turnBlobDir("sess-ign")); !os.IsNotExist(err) {
		t.Fatalf("新一轮应清掉上一轮的 blob 目录，stat err = %v", err)
	}
	next := getTurnChanges(t, srv, "sess-ign")
	if !next.Available || next.Changes == nil || next.Changes.Total != 0 {
		t.Fatalf("新一轮不该沿用上一轮捕获: %+v", next)
	}
	if d := getTurnDiff(t, srv, "sess-ign", 0); d.Kind != "unavailable" {
		t.Fatalf("新一轮旧下标应不可用: %+v", d)
	}
}

// 仓库外的文件：既有改前已存在（Edit），也有本轮新建（Write 前不存在）。
func TestTurnCaptureOutsideRepoAndCreated(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	outsideDir := t.TempDir()
	existing := filepath.Join(outsideDir, "notes.md")
	if err := os.WriteFile(existing, []byte("before\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	created := filepath.Join(outsideDir, "fresh.txt")

	srv.NoteTurnStart("sess-out", repo)
	srv.ObserveTurnFrame("sess-out", "assistant",
		assistantToolFrame("Edit", `{"file_path":"`+existing+`","old_string":"before","new_string":"after"}`))
	if err := os.WriteFile(existing, []byte("after\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 第二个工具调用：新建文件前的捕获是 absent。
	srv.ObserveTurnFrame("sess-out", "assistant",
		assistantToolFrame("Write", `{"file_path":"`+created+`","content":"hello\n"}`))
	if err := os.WriteFile(created, []byte("hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-out")

	body := getTurnChanges(t, srv, "sess-out")
	if !body.Available || body.Changes == nil || body.Changes.Total != 2 {
		t.Fatalf("仓库外文件应被捕获: %+v", body)
	}
	byDisplay := map[string]struct {
		idx    int
		added  int
		remove int
		create bool
	}{}
	for i, f := range body.Changes.Files {
		byDisplay[f.Display] = struct {
			idx    int
			added  int
			remove int
			create bool
		}{i, f.Added, f.Removed, f.Created}
	}
	if got := byDisplay[existing]; got.added != 1 || got.remove != 1 || got.create {
		t.Fatalf("modified outside file = %+v", got)
	}
	if got := byDisplay[created]; got.added != 1 || got.remove != 0 || !got.create {
		t.Fatalf("created outside file = %+v", got)
	}
	editDiff := getTurnDiff(t, srv, "sess-out", byDisplay[existing].idx)
	if editDiff.Kind != "text" || !*editDiff.Before || !*editDiff.After {
		t.Fatalf("edit diff = %+v", editDiff)
	}
	if !reflect.DeepEqual(editDiff.Hunks[0].Lines, []string{"-before", "+after"}) {
		t.Fatalf("edit diff lines = %#v", editDiff.Hunks[0].Lines)
	}
	createDiff := getTurnDiff(t, srv, "sess-out", byDisplay[created].idx)
	if createDiff.Kind != "text" || *createDiff.Before || !*createDiff.After {
		t.Fatalf("create diff = %+v", createDiff)
	}
	if !reflect.DeepEqual(createDiff.Hunks[0].Lines, []string{"+hello"}) {
		t.Fatalf("create diff lines = %#v", createDiff.Hunks[0].Lines)
	}
}

// 非仓库目录：没有 git 基线也能凭捕获给出改动（以前只能 available:false）。
func TestTurnCaptureNonGitRepoAvailable(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	plain := t.TempDir()
	if _, err := srv.d.Workspaces.Add(plain); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(plain, "note.txt")
	if err := os.WriteFile(file, []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-plain", plain)
	// 相对路径按会话 cwd 补全（工具入参偶尔给相对写法）。
	srv.ObserveTurnFrame("sess-plain", "assistant",
		assistantToolFrame("Edit", `{"file_path":"note.txt","old_string":"a","new_string":"a\nb"}`))
	if err := os.WriteFile(file, []byte("a\nb\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-plain")
	body := getTurnChanges(t, srv, "sess-plain")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("非仓库目录应凭捕获可用: %+v", body)
	}
	if f := body.Changes.Files[0]; f.Display != "note.txt" || f.Added != 1 {
		t.Fatalf("note.txt = %+v", f)
	}
	if d := getTurnDiff(t, srv, "sess-plain", 0); d.Kind != "text" {
		t.Fatalf("diff = %+v", d)
	}
}

// 审批路径同样触发捕获（CLI 停在 can_use_tool 上，此时一定是改前状态）。
func TestTurnCaptureOnPermissionPayload(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("tmp.out\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".gitignore")
	runGit(t, repo, "commit", "-qm", "ignore")
	target := filepath.Join(repo, "tmp.out")
	if err := os.WriteFile(target, []byte("x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-perm", repo)
	srv.NotePermissionTarget("sess-perm", json.RawMessage(
		`{"tool_name":"Edit","input":{"file_path":"`+target+`","old_string":"x","new_string":"x\ny"}}`))
	if err := os.WriteFile(target, []byte("x\ny\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-perm")
	body := getTurnChanges(t, srv, "sess-perm")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("审批路径应触发捕获: %+v", body)
	}
	if f := body.Changes.Files[0]; f.Display != "tmp.out" || f.Added != 1 {
		t.Fatalf("tmp.out = %+v", f)
	}
}

// git 覆盖的文件：diff 内容源按「基线 HEAD / 基线脏副本 → 轮末磁盘」给出，且重启后仍可读。
func TestTurnChangesDiffForGitCoveredFiles(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, "gone.txt"), []byte("bye\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "gone.txt")
	runGit(t, repo, "commit", "-qm", "add gone")

	srv.NoteTurnStart("sess-diff", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("n1\nn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(repo, "gone.txt")); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-diff")

	body := getTurnChanges(t, srv, "sess-diff")
	if !body.Available || body.Changes == nil || body.Changes.Total != 3 {
		t.Fatalf("changes = %+v", body)
	}
	idx := map[string]int{}
	for i, f := range body.Changes.Files {
		idx[f.Display] = i
	}
	check := func(name string, before, after bool, want []string) {
		t.Helper()
		d := getTurnDiff(t, srv, "sess-diff", idx[name])
		if d.Kind != "text" || d.Before == nil || *d.Before != before || d.After == nil || *d.After != after {
			t.Fatalf("%s diff = %+v", name, d)
		}
		if !reflect.DeepEqual(d.Hunks[0].Lines, want) {
			t.Fatalf("%s lines = %#v, want %#v", name, d.Hunks[0].Lines, want)
		}
	}
	check("a.txt", true, true, []string{" one", "+two"})
	check("new.txt", false, true, []string{"+n1", "+n2"})
	check("gone.txt", true, false, []string{"-bye"})

	// 结果与内容源一起落盘：重启后 diff 仍是同一份答案。
	fresh := New(srv.d, nil)
	restarted := getTurnDiff(t, fresh, "sess-diff", idx["a.txt"])
	if restarted.Kind != "text" || !reflect.DeepEqual(restarted.Hunks[0].Lines, []string{" one", "+two"}) {
		t.Fatalf("重启后 diff = %+v", restarted)
	}
}

// 基线里已经脏的文件：diff 的「改前」必须是轮初拍下的内容，而不是更早的 HEAD。
func TestTurnChangesDiffUsesBaselineDirtyCopy(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\npre\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-dirty", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\npre\nturn\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-dirty")
	body := getTurnChanges(t, srv, "sess-dirty")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 || body.Changes.Files[0].Added != 1 {
		t.Fatalf("changes = %+v", body)
	}
	d := getTurnDiff(t, srv, "sess-dirty", 0)
	if d.Kind != "text" {
		t.Fatalf("diff = %+v", d)
	}
	if !reflect.DeepEqual(d.Hunks[0].Lines, []string{" one", " pre", "+turn"}) {
		t.Fatalf("lines = %#v（应只显示本轮增量，改前一侧含 pre）", d.Hunks[0].Lines)
	}

	// 本轮提交掉：改前仍是轮初副本，改后仍是最终内容。
	if err := os.WriteFile(filepath.Join(repo, "b.txt"), []byte("b0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "b.txt")
	runGit(t, repo, "commit", "-qm", "base b")
	srv.NoteTurnStart("sess-commit-diff", repo)
	if err := os.WriteFile(filepath.Join(repo, "b.txt"), []byte("b0\nb1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", "b.txt")
	runGit(t, repo, "commit", "-qm", "turn b")
	finishTurn(t, srv, "sess-commit-diff")
	committed := getTurnChanges(t, srv, "sess-commit-diff")
	if !committed.Available || committed.Changes == nil || committed.Changes.Total != 1 {
		t.Fatalf("committed = %+v", committed)
	}
	cd := getTurnDiff(t, srv, "sess-commit-diff", 0)
	if cd.Kind != "text" || !reflect.DeepEqual(cd.Hunks[0].Lines, []string{" b0", "+b1"}) {
		t.Fatalf("committed diff = %+v", cd)
	}
}

// 二进制内容标 binary（不给行数、不尝试文本 diff）。
func TestTurnCaptureBinaryMarked(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	bin := filepath.Join(repo, "bin.dat")
	if err := os.WriteFile(bin, []byte("a\x00b"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-bin", repo)
	srv.ObserveTurnFrame("sess-bin", "assistant",
		assistantToolFrame("Write", `{"file_path":"`+bin+`","content":"x"}`))
	if err := os.WriteFile(bin, []byte("a\x00c"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-bin")
	body := getTurnChanges(t, srv, "sess-bin")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("changes = %+v", body)
	}
	f := body.Changes.Files[0]
	if !f.Binary || f.Added != 0 || f.Removed != 0 || body.Changes.Added != 0 {
		t.Fatalf("binary file = %+v, totals = %+v", f, body.Changes)
	}
	if d := getTurnDiff(t, srv, "sess-bin", 0); d.Kind != "binary" {
		t.Fatalf("diff = %+v", d)
	}
}

// 内容捕获的上限与预算控制。
func TestCaptureTurnContentLimits(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	budget := &turnBudget{left: turnCaptureMaxTotalBytes}
	big := filepath.Join(t.TempDir(), "big.txt")
	if err := os.WriteFile(big, bytes.Repeat([]byte("a\n"), turnDiffMaxFileBytes/2+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if ref := srv.captureTurnContent("sess-limit", big, budget); ref.Kind != turnRefOversized {
		t.Fatalf("超上限应标 oversized: %+v", ref)
	}
	small := filepath.Join(t.TempDir(), "small.txt")
	if err := os.WriteFile(small, []byte("hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tight := &turnBudget{left: 1}
	if ref := srv.captureTurnContent("sess-limit", small, tight); ref.Kind != turnRefUnavailable {
		t.Fatalf("预算用尽应标 unavailable: %+v", ref)
	}
	if ref := srv.captureTurnContent("sess-limit", filepath.Join(t.TempDir(), "missing"), budget); ref.Kind != turnRefAbsent {
		t.Fatalf("不存在的文件应是 absent: %+v", ref)
	}
}

// 被忽略的二进制 / 超限文件被改写时必须报出来：改前改后同为 binary/oversized
// 不能当成「没变」跳过（靠摘要 + 大小区分）。
func TestTurnCaptureBinaryChangeDetected(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("assets.bin\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "add", ".gitignore")
	runGit(t, repo, "commit", "-qm", "ignore")
	bin := filepath.Join(repo, "assets.bin")
	if err := os.WriteFile(bin, []byte("a\x00b"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv.NoteTurnStart("sess-bin-ign", repo)
	srv.ObserveTurnFrame("sess-bin-ign", "assistant",
		assistantToolFrame("Write", `{"file_path":"`+bin+`","content":"x"}`))
	if err := os.WriteFile(bin, []byte("a\x00c"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-bin-ign")
	body := getTurnChanges(t, srv, "sess-bin-ign")
	if !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("二进制忽略文件被改写应出现: %+v", body)
	}
	if f := body.Changes.Files[0]; !f.Binary {
		t.Fatalf("应标 binary: %+v", f)
	}
	if d := getTurnDiff(t, srv, "sess-bin-ign", 0); d.Kind != "binary" {
		t.Fatalf("diff = %+v", d)
	}
}

// diff 端点按路径定位（前端列表经过合并 / 过滤后下标会漂移，不能按下标查）。
func TestTurnDiffByPath(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	repo := srv.d.ProjectsRoot
	initTurnChangesRepo(t, repo)
	srv.NoteTurnStart("sess-path", repo)
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	finishTurn(t, srv, "sess-path")
	if body := getTurnChanges(t, srv, "sess-path"); !body.Available || body.Changes == nil || body.Changes.Total != 1 {
		t.Fatalf("changes = %+v", body)
	}
	// 路径是工作区内的绝对路径；相对写法也按会话 cwd 解析。
	for _, p := range []string{filepath.Join(repo, "a.txt"), "a.txt"} {
		req := httptest.NewRequest(http.MethodGet,
			"/api/session/turn-diff?id=sess-path&path="+url.QueryEscape(p), nil)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("path %q code=%d: %s", p, rec.Code, rec.Body.String())
		}
		var d turnDiffBody
		if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
			t.Fatalf("解析: %v", err)
		}
		if d.Kind != "text" || !reflect.DeepEqual(d.Hunks[0].Lines, []string{" one", "+two"}) {
			t.Fatalf("path %q diff = %+v", p, d)
		}
	}
	// 不存在的路径回 unavailable，而不是错开成别的文件。
	req := httptest.NewRequest(http.MethodGet,
		"/api/session/turn-diff?id=sess-path&path="+url.QueryEscape("/tmp/never-heard-of.txt"), nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	var missing turnDiffBody
	if err := json.Unmarshal(rec.Body.Bytes(), &missing); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if missing.Kind != "unavailable" {
		t.Fatalf("missing path = %+v", missing)
	}
}

func TestToolMutationPathsByShape(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  []string
	}{
		{"Write", `{"file_path":"/w/a","content":"x"}`, []string{"/w/a"}},
		{"Edit", `{"file_path":"/w/a","old_string":"a","new_string":"b"}`, []string{"/w/a"}},
		{"MultiEdit", `{"file_path":"/w/a","edits":[{"old_string":"a","new_string":"b"}]}`, []string{"/w/a"}},
		{"NotebookEdit", `{"notebook_path":"/w/n.ipynb","new_source":"x"}`, []string{"/w/n.ipynb"}},
		{"str_replace_editor", `{"path":"/w/a","old_str":"a","new_str":"b"}`, []string{"/w/a"}},
		{"Read", `{"file_path":"/w/a"}`, nil},
		{"Bash", `{"command":"rm /w/a"}`, nil},
	}
	for _, c := range cases {
		got := toolMutationPaths(json.RawMessage(c.input))
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}
