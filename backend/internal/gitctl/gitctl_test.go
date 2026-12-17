package gitctl

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseStatusPorcelainV2(t *testing.T) {
	// 结构取自 `git status --porcelain=v2 --branch --ahead-behind -z`。
	raw := "1 .M N... 100644 100644 100644 aaa bbb dir/a b.txt\x00" +
		"1 M. N... 100644 100644 100644 aaa bbb 中文 文件.txt\x00" +
		"2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\x00old name.txt\x00" +
		"? untracked.txt\x00" +
		"u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt\x00" +
		"# branch.oid deadbeef\x00# branch.head main\x00# branch.upstream origin/main\x00# branch.ab +2 -3\x00"
	got := parseStatus(raw)
	if !got.IsRepo || got.Branch != "main" || got.Upstream != "origin/main" || got.Ahead != 2 || got.Behind != 3 {
		t.Fatalf("header = %+v", got)
	}
	// HEAD 的提交号要留下来：`WatchSet` 的快照键靠它发现「提交了」
	// （只改文件不提交时 status 会变，提交之后 status 不变、只有 HEAD 变）。
	if got.Head != "deadbeef" {
		t.Fatalf("Head = %q, want deadbeef", got.Head)
	}
	if len(got.Entries) != 5 {
		t.Fatalf("entries = %d: %+v", len(got.Entries), got.Entries)
	}
	want := []struct{ path, xy string }{
		{"dir/a b.txt", " M"},
		{"中文 文件.txt", "M "},
		{"new name.txt", "R "},
		{"untracked.txt", "??"},
		{"conflict.txt", "UU"},
	}
	for i, w := range want {
		if got.Entries[i].Path != w.path || got.Entries[i].XY != w.xy {
			t.Fatalf("entry[%d] = %+v, want %v", i, got.Entries[i], w)
		}
	}
}

func TestParseStatusDetached(t *testing.T) {
	got := parseStatus("# branch.head (detached)\x00")
	if !got.Detached || got.Branch != "" {
		t.Fatalf("status = %+v", got)
	}
}

// 空仓库（还没有任何提交）：`branch.oid` 是 `(initial)`，不该被当成一个提交号。
//
// 记错的话 `Snapshot.Head` 会变成字面量 `(initial)`，两次不同的空仓库之间快照键
// 一样——虽然不影响推送（空仓库本来也没内容变），但这个字段的语义必须是「提交号」。
func TestParseStatusInitialCommit(t *testing.T) {
	got := parseStatus("# branch.oid (initial)\x00# branch.head main\x00")
	if got.Head != "" {
		t.Fatalf("Head = %q, want 空（还没有提交）", got.Head)
	}
	if got.Branch != "main" {
		t.Fatalf("Branch = %q, want main", got.Branch)
	}
}

func TestParseNumstat(t *testing.T) {
	raw := "1\t2\ta.txt\x00" +
		"-\t-\timg.png\x00" +
		"3\t4\t\x00old.txt\x00new.txt\x00"
	got := parseNumstat(raw)
	if got["a.txt"] == nil || got["a.txt"].Additions != 1 || got["a.txt"].Deletions != 2 {
		t.Fatalf("a.txt = %+v", got["a.txt"])
	}
	if got["img.png"] == nil || !got["img.png"].Binary {
		t.Fatalf("img.png = %+v", got["img.png"])
	}
	if got["new.txt"] == nil || got["new.txt"].Additions != 3 {
		t.Fatalf("new.txt = %+v", got["new.txt"])
	}
}

func TestParseLog(t *testing.T) {
	raw := "abc123\x1f标题\x1f张三\x1f2026-01-02 03:04:05 +0800\x1fabc123full\x1fHEAD -> main, origin/main\x1fparent1 parent2\n"
	got := parseLog(raw)
	if len(got) != 1 {
		t.Fatalf("log = %+v", got)
	}
	e := got[0]
	if e.Hash != "abc123" || e.Subject != "标题" || e.HashFull != "abc123full" || len(e.Parents) != 2 {
		t.Fatalf("entry = %+v", e)
	}
}

func TestCleanPathPreservesSpaces(t *testing.T) {
	if p, err := cleanPath(" leading and trailing .txt "); err != nil || p != " leading and trailing .txt " {
		t.Fatalf("cleanPath = %q, %v", p, err)
	}
}

func TestCleanPathRejectsEscape(t *testing.T) {
	for _, p := range []string{"../x", "a/../../x", "/etc/passwd"} {
		if _, err := cleanPath(p); err == nil {
			t.Fatalf("cleanPath(%q) 应报错", p)
		}
	}
	if _, err := cleanPath("a/../b"); err == nil {
		// `..` 作为中间分量同样拒绝。
		t.Fatal("a/../b 应报错")
	}
}

func TestValidHash(t *testing.T) {
	if !validHash("abc1234") || validHash("-abc123") || validHash("xyz1234") || validHash("abc") {
		t.Fatal("hash 校验不符合预期")
	}
}

func TestStatusOnRealRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	dir := t.TempDir()
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, dir, "add", ".")
	runGitTest(t, dir, "commit", "-qm", "init")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "新文件.txt"), []byte("hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := ReadStatus(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if !st.IsRepo || len(st.Entries) != 2 {
		t.Fatalf("status = %+v", st)
	}
	if st.Branch == "" || st.Root == "" {
		t.Fatalf("缺少分支/根目录: %+v", st)
	}
	diff, err := Diff(context.Background(), dir, "a.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(diff, "+two") {
		t.Fatalf("diff = %q", diff)
	}
}

func runGitTest(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "GIT_TERMINAL_PROMPT=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func TestStageCommitUnstageAndDiscard(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	dir := t.TempDir()
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, dir, "add", ".")
	runGitTest(t, dir, "commit", "-qm", "init")

	ctx := context.Background()
	if err := os.WriteFile(filepath.Join(dir, "b.txt"), []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Stage(ctx, dir, "b.txt"); err != nil {
		t.Fatalf("Stage: %v", err)
	}
	st, err := ReadStatus(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Entries) != 1 || !strings.Contains(st.Entries[0].XY, "A") {
		t.Fatalf("staged status = %+v", st.Entries)
	}
	if err := Commit(ctx, dir, "add b"); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	page, err := Log(ctx, dir, LogOptions{Count: 5})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) == 0 || page.Entries[0].Subject != "add b" {
		t.Fatalf("log = %+v", page.Entries)
	}

	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("changed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Discard(ctx, dir, "a.txt"); err != nil {
		t.Fatalf("Discard: %v", err)
	}
	content, err := os.ReadFile(filepath.Join(dir, "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "one\n" {
		t.Fatalf("discard 后内容 = %q", content)
	}

	branches, err := ListBranches(ctx, dir)
	if err != nil || branches.Current == "" {
		t.Fatalf("branches = %+v, %v", branches, err)
	}
	if err := Pull(ctx, dir); err == nil {
		// 没有 upstream 时 pull 必须失败；这里只是验证命令确实执行了。
		t.Log("pull 在无 upstream 的仓库上意外成功（git 版本差异？）")
	}
}

// Fetch 的意义只有一条：让 `branch.ab` 里的 behind 变成真数。
//
// 拿本地 bare 仓库当远端，不碰网络：`git status` 比的是**本地保存的**
// refs/remotes/origin/master，远端那边多了提交、不 fetch 的话 behind 一直是 0。
func TestFetchUpdatesBehind(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	remote := t.TempDir()
	runGitTest(t, remote, "init", "-q", "--bare", "-b", "main")

	// 另一处检出充当「别人」：先推一笔基线，让远端有东西可克隆。
	other := t.TempDir()
	runGitTest(t, other, "clone", "-q", remote, ".")
	runGitTest(t, other, "config", "user.email", "test@example.com")
	runGitTest(t, other, "config", "user.name", "Test")
	runGitTest(t, other, "checkout", "-q", "-B", "main")
	write := func(root, name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(other, "base.txt", "base\n")
	runGitTest(t, other, "add", ".")
	runGitTest(t, other, "commit", "-qm", "base")
	runGitTest(t, other, "push", "-q", "origin", "main")

	// 面板这边在**基线那一刻**克隆：本地引用停在这里，之后远端再涨它也不知道。
	dir := t.TempDir()
	runGitTest(t, dir, "clone", "-q", remote, ".")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	runGitTest(t, dir, "checkout", "-q", "-B", "main")

	// 远端再涨两笔。
	write(other, "a.txt", "one\n")
	runGitTest(t, other, "add", ".")
	runGitTest(t, other, "commit", "-qm", "one")
	write(other, "b.txt", "two\n")
	runGitTest(t, other, "add", ".")
	runGitTest(t, other, "commit", "-qm", "two")
	runGitTest(t, other, "push", "-q", "origin", "main")

	ctx := context.Background()
	// fetch 之前：本地引用还停在克隆那一刻，behind 是 0（这正是界面原来的现象）。
	before, err := ReadStatus(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if before.Upstream == "" {
		t.Fatalf("克隆出来的仓库应当有上游: %+v", before)
	}
	if before.Behind != 0 {
		t.Fatalf("fetch 之前 behind 应为 0（引用未更新），实际 %d", before.Behind)
	}

	if err := Fetch(ctx, dir); err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	after, err := ReadStatus(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if after.Behind != 2 {
		t.Fatalf("fetch 之后 behind 应为 2，实际 %d", after.Behind)
	}
	if after.Ahead != 0 {
		t.Fatalf("没有本地提交，ahead 应为 0，实际 %d", after.Ahead)
	}

	// fetch 只更新引用：工作区文件一个都不该多出来（那是 pull 的事）。
	if _, err := os.Stat(filepath.Join(dir, "a.txt")); !os.IsNotExist(err) {
		t.Fatalf("fetch 不应把远端文件落到工作区: %v", err)
	}
}

func TestCommitDetails(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	dir := t.TempDir()
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, dir, "add", ".")
	// 正文要带空行：`%B` 原样返回正文，而详情页只渲染标题之外的正文，
	// 少一个空行就会把「标题」与「正文」粘成一行。
	runGitTest(t, dir, "commit", "-qm", "标题行", "-m", "第一段正文\n\n第二段正文")

	ctx := context.Background()
	page, err := Log(ctx, dir, LogOptions{Count: 5})
	if err != nil || len(page.Entries) == 0 {
		t.Fatalf("log = %+v, %v", page.Entries, err)
	}
	entries := page.Entries
	got, err := CommitDetails(ctx, dir, entries[0].Hash)
	if err != nil {
		t.Fatalf("CommitDetails: %v", err)
	}
	if got.HashFull != entries[0].HashFull || got.Hash != entries[0].Hash {
		t.Fatalf("hash = %q / %q，want %q / %q", got.Hash, got.HashFull, entries[0].Hash, entries[0].HashFull)
	}
	if got.Subject != "标题行" {
		t.Fatalf("subject = %q", got.Subject)
	}
	if got.Author != "Test" || got.AuthorEmail != "test@example.com" {
		t.Fatalf("author = %q <%q>", got.Author, got.AuthorEmail)
	}
	if !strings.Contains(got.Message, "第一段正文") || !strings.Contains(got.Message, "第二段正文") {
		t.Fatalf("message = %q", got.Message)
	}
	if len(got.Parents) != 0 {
		t.Fatalf("首个提交不该有父提交: %+v", got.Parents)
	}
	// 元数据不能混进补丁：否则前端按 `diff --git` 切文件时会多出一段无法归属的头部。
	if strings.Contains(got.Diff, "标题行") {
		t.Fatalf("补丁里混进了提交信息:\n%s", got.Diff)
	}
	if !strings.Contains(got.Diff, "a.txt") {
		t.Fatalf("补丁里没有文件:\n%s", got.Diff)
	}

	// 非法的 hash 必须在跑 git 之前挡掉。
	if _, err := CommitDetails(ctx, dir, "--upload-pack=x"); err == nil {
		t.Fatal("非法 hash 应报错")
	}
}

// 历史页的两件事：翻页边界（has_more）与「只看某个分支」。
func TestLogPaginationAndBranchFilter(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	dir := t.TempDir()
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	commit := func(name string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		runGitTest(t, dir, "add", ".")
		runGitTest(t, dir, "commit", "-qm", name)
	}
	commit("a")
	commit("b")
	// 从第一个提交拉一条分叉：master 上再走一步，topic 上另走一步。
	runGitTest(t, dir, "checkout", "-q", "-b", "topic", "HEAD~1")
	commit("c-topic")
	runGitTest(t, dir, "checkout", "-q", "master")
	commit("d-master")

	ctx := context.Background()
	first, err := Log(ctx, dir, LogOptions{Count: 2})
	if err != nil {
		t.Fatalf("Log: %v", err)
	}
	if len(first.Entries) != 2 || !first.HasMore {
		t.Fatalf("第一页 = %d 条 hasMore=%v", len(first.Entries), first.HasMore)
	}
	second, err := Log(ctx, dir, LogOptions{Count: 2, Skip: 2})
	if err != nil {
		t.Fatalf("Log(skip=2): %v", err)
	}
	// 4 笔提交、每页 2 条：第二页正好排满，`-n 3 --skip 2` 只回 2 条，所以
	// has_more 为 false 才是对的——翻到底了。
	if len(second.Entries) != 2 || second.HasMore {
		t.Fatalf("第二页 = %d 条 hasMore=%v", len(second.Entries), second.HasMore)
	}
	// 两页之间不能有重复：skip 是按已拿到的条数走的，不是按页号。
	seen := map[string]bool{}
	for _, e := range append(first.Entries, second.Entries...) {
		if seen[e.HashFull] {
			t.Fatalf("翻页拿到了重复提交: %s", e.HashFull)
		}
		seen[e.HashFull] = true
	}
	last, err := Log(ctx, dir, LogOptions{Count: 2, Skip: 4})
	if err != nil {
		t.Fatalf("Log(skip=4): %v", err)
	}
	if last.HasMore || len(last.Entries) != 0 {
		t.Fatalf("翻过末尾应当空且没有更多: %+v", last.Entries)
	}
	if len(first.Entries)+len(second.Entries) != 4 {
		t.Fatalf("两页合计 %d 条，want 4（两个分支各两笔）",
			len(first.Entries)+len(second.Entries))
	}

	// 只看 topic：master 独有的 d-master 不该出现。
	only, err := Log(ctx, dir, LogOptions{Count: 20, Branch: "refs/heads/topic"})
	if err != nil {
		t.Fatalf("Log(topic): %v", err)
	}
	subjects := make([]string, 0, len(only.Entries))
	for _, e := range only.Entries {
		subjects = append(subjects, e.Subject)
	}
	joined := strings.Join(subjects, ",")
	if !strings.Contains(joined, "c-topic") {
		t.Fatalf("topic 的历史里没有自己的提交: %s", joined)
	}
	if strings.Contains(joined, "d-master") {
		t.Fatalf("按分支过滤后仍然混进了别的分支: %s", joined)
	}

	// 形状不对或不存在都必须挡在 git 之前（否则界面收到的是一句英文原文）。
	for _, bad := range []string{
		"master",
		"refs/heads/gone",
		"refs/heads/../../etc",
		"refs/heads/a b",
		"--all",
	} {
		if _, err := Log(ctx, dir, LogOptions{Count: 5, Branch: bad}); err == nil {
			t.Fatalf("branch=%q 应报错", bad)
		}
	}

	branches, err := ListBranches(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if branches.Current != "master" || len(branches.Names) != 2 {
		t.Fatalf("branches = %+v", branches)
	}
	// Names 只放本地分支（切换用），Refs 是历史页的查看选项，两者都带完整 ref。
	found := false
	for _, ref := range branches.Refs {
		if ref.Ref == "refs/heads/topic" && ref.Name == "topic" && !ref.Remote {
			found = true
		}
	}
	if !found {
		t.Fatalf("Refs 里没有 refs/heads/topic: %+v", branches.Refs)
	}

	// 远程分支：Ref 是完整 refname，名字不带 `remotes/` 前缀（与 `%D` 里的写法一致），
	// 而且**不能**混进 Names——那是切换分支的选项，切到远程只会得到分离 HEAD。
	runGitTest(t, dir, "update-ref", "refs/remotes/origin/master", "HEAD")
	branches, err = ListBranches(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	remote := false
	for _, ref := range branches.Refs {
		if ref.Ref == "refs/remotes/origin/master" {
			remote = ref.Name == "origin/master" && ref.Remote
		}
	}
	if !remote {
		t.Fatalf("Refs 里没有 origin/master: %+v", branches.Refs)
	}
	for _, name := range branches.Names {
		if strings.Contains(name, "/") {
			t.Fatalf("Names 里混进了远程分支: %+v", branches.Names)
		}
	}
}

func TestGitEnvProxy(t *testing.T) {
	// 继承的代理变量必须被剔除，避免和面板设置打架。
	t.Setenv("HTTPS_PROXY", "http://inherited:3128")
	t.Setenv("http_proxy", "http://inherited:3128")

	SetProxySource(nil)
	env := gitEnv()
	for _, kv := range env {
		if strings.HasPrefix(strings.ToLower(kv), "https_proxy=") || strings.HasPrefix(strings.ToLower(kv), "http_proxy=") {
			t.Fatalf("没配代理时不应带代理变量：%s", kv)
		}
	}

	SetProxySource(func() string { return "http://127.0.0.1:7890" })
	env = gitEnv()
	joined := strings.Join(env, "\n")
	for _, want := range []string{
		"https_proxy=http://127.0.0.1:7890",
		"HTTPS_PROXY=http://127.0.0.1:7890",
		"no_proxy=localhost,127.0.0.1,::1",
		"LC_ALL=C",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("缺少 %q：\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "inherited") {
		t.Fatalf("继承的代理变量应被剔除：\n%s", joined)
	}
	SetProxySource(nil)
}

// WatchSet 是「面板不再轮询」的替代：文件一改就要推一次，基线那一轮不推。
func TestWatchSetNotifiesOnChange(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	dir := t.TempDir()
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	file := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(file, []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, dir, "add", ".")
	runGitTest(t, dir, "commit", "-qm", "init")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changed := make(chan string, 4)
	go WatchSet(ctx, func() []string { return []string{dir} }, 20*time.Millisecond, func(cwd string) {
		select {
		case changed <- cwd:
		default:
		}
	})

	// 未被修改时不该推送（基线那一轮与后续相同）。
	select {
	case cwd := <-changed:
		t.Fatalf("仓库没变却收到了推送: %q", cwd)
	case <-time.After(150 * time.Millisecond):
	}

	if err := os.WriteFile(file, []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case cwd := <-changed:
		if cwd != dir {
			t.Fatalf("推送的仓库 = %q，want %q", cwd, dir)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("文件改动后没有收到推送")
	}
}

func TestClassifyError(t *testing.T) {
	cases := []struct {
		name    string
		err     error
		kind    string
		path    string
		wantNil bool
	}{
		{
			// 飞牛上应用以独立用户跑、工作区目录属于飞牛用户，这条必然触发。
			name: "dubious ownership 带路径",
			err:  &CommandError{Message: "fatal: detected dubious ownership in repository at '/vol1/1000/workspace/buildbot' To add an exception for this directory, call: git config --global --add safe.directory /vol1/1000/workspace/buildbot"},
			kind: IssueDubiousOwnership,
			path: "/vol1/1000/workspace/buildbot",
		},
		{
			// git 升级把格式改掉时摘不出路径：不猜，交给界面用通配。
			name: "dubious 但摘不出路径",
			err:  &CommandError{Message: "fatal: detected dubious ownership in repository"},
			kind: IssueDubiousOwnership,
			path: "",
		},
		{
			name: "不是仓库",
			err:  &CommandError{Message: "fatal: not a git repository (or any of the parent directories): .git"},
			kind: IssueNotRepo,
		},
		{
			name: "上次中断留下的锁",
			err:  &CommandError{Message: "fatal: Unable to create '/x/.git/index.lock': File exists."},
			kind: IssueIndexLock,
		},
		{
			// 认不出就返回 nil，界面照旧显示原文——糊成「操作失败」会把原因吞掉。
			name:    "认不出的错误",
			err:     &CommandError{Message: "fatal: something else entirely"},
			wantNil: true,
		},
		{
			name:    "nil 不 panic",
			err:     nil,
			wantNil: true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := ClassifyError(c.err)
			if c.wantNil {
				if got != nil {
					t.Fatalf("ClassifyError = %+v, want nil", got)
				}
				return
			}
			if got == nil {
				t.Fatal("ClassifyError = nil")
			}
			if got.Kind != c.kind || got.Path != c.path {
				t.Fatalf("ClassifyError = %+v, want kind=%q path=%q", got, c.kind, c.path)
			}
			// 原文必须留着：界面在「详情」里要能展开，用户拿它去搜。
			if got.Detail == "" {
				t.Fatal("Detail 丢了原文")
			}
		})
	}
}

// Checkout 只接受真实存在的本地分支：`*` 会被 git 当成 pathspec 还原所有已跟踪
// 文件（丢掉未提交改动），HEAD~1 会切到 detached HEAD，都必须拒绝。
func TestCheckoutOnlyAcceptsLocalBranch(t *testing.T) {
	repo := t.TempDir()
	mustGit := func(args ...string) {
		t.Helper()
		c := exec.Command("git", args...)
		c.Dir = repo
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	mustGit("init", "-q", "-b", "main", ".")
	mustGit("config", "user.email", "a@b.c")
	mustGit("config", "user.name", "t")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", "a.txt")
	mustGit("commit", "-qm", "init")
	mustGit("branch", "dev")
	if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	for _, bad := range []string{"*", ".", "HEAD~1", "main~1", "refs/heads/dev", "dev^{}"} {
		if err := Checkout(ctx, repo, bad); err == nil {
			t.Fatalf("Checkout(%q) 应当被拒绝", bad)
		}
	}
	// 未提交改动不能被 "*" 之类还原掉。
	if b, _ := os.ReadFile(filepath.Join(repo, "a.txt")); string(b) != "dirty\n" {
		t.Fatalf("工作区改动被还原了: %q", b)
	}
	// 真实本地分支照常切换。
	if err := Checkout(ctx, repo, "dev"); err != nil {
		t.Fatalf("Checkout(dev): %v", err)
	}
	cur := exec.Command("git", "rev-parse", "--abbrev-ref", "HEAD")
	cur.Dir = repo
	out, err := cur.Output()
	if err != nil || strings.TrimSpace(string(out)) != "dev" {
		t.Fatalf("当前分支 = %q, err=%v", out, err)
	}
}
