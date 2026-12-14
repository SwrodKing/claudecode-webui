package gitctl

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func initWatchRepo(t *testing.T, dir string) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "LC_ALL=C", "GIT_TERMINAL_PROMPT=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-q")
	run("config", "user.email", "t@example.com")
	run("config", "user.name", "T")
	file := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(file, []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-qm", "init")
	return file
}

// 一次 WatchSet 盯两个仓库：改动各推各的，互不影响（分栏两栏各看一个仓库就是它）。
func TestWatchSetTwoReposIndependently(t *testing.T) {
	root := t.TempDir()
	fileA := initWatchRepo(t, filepath.Join(root, "a"))
	fileB := initWatchRepo(t, filepath.Join(root, "b"))
	repoA, repoB := filepath.Dir(fileA), filepath.Dir(fileB)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	notify := make(chan string, 4)
	go WatchSet(ctx, func() []string { return []string{repoA, repoB} }, 20*time.Millisecond, func(cwd string) {
		select {
		case notify <- cwd:
		default:
		}
	})
	// 等两轮基线（第一轮只建立基线）。
	time.Sleep(500 * time.Millisecond)

	if err := os.WriteFile(fileB, []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case cwd := <-notify:
		if cwd != repoB {
			t.Fatalf("推送的仓库 = %q，want %q", cwd, repoB)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("B 的改动没有推送")
	}
	if err := os.WriteFile(fileA, []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case cwd := <-notify:
		if cwd != repoA {
			t.Fatalf("推送的仓库 = %q，want %q", cwd, repoA)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("A 的改动没有推送")
	}
}

// 读失败（目录暂时不是仓库 / git 抖动）时不能把基线丢掉：恢复后必须补推一次，
// 否则「失败那一瞬间发生的改动」永远推不出去。
func TestWatchSetPushesAfterReadFailure(t *testing.T) {
	root := t.TempDir()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	// 先建一个空目录（不是仓库：ReadStatus 会失败）。
	dir := filepath.Join(root, "repo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	notify := make(chan string, 4)
	go WatchSet(ctx, func() []string { return []string{dir} }, 20*time.Millisecond, func(cwd string) {
		select {
		case notify <- cwd:
		default:
		}
	})
	time.Sleep(150 * time.Millisecond) // 失败轮次

	// 变成真仓库：恢复后要推一次（哪怕此前没有基线）。
	initWatchRepo(t, dir)
	select {
	case <-notify:
	case <-time.After(3 * time.Second):
		t.Fatal("读失败恢复后应补推一次")
	}
}

// 一次 commit 之后快照键必须变（否则 `git.changed` 不推，历史页停在旧的一页上）。
//
// 回归的是这条报障：「模型提交了修改，等了一会儿历史页没刷新」。根因是快照键只
// 覆盖了 `git status --porcelain=v2` 的输出（路径 + XY + numstat）——提交之后
// 工作区干净、status 一个字节都不变，HEAD 换了新提交号却没人看它。
// 修法是 `Snapshot.Head`（`branch.oid`）进快照，于是这里钉住它。
//
// **用 `--allow-empty` 提交**：若同时改文件，status 的变化会先推一条、提交与它
// 落在同一轮轮询里时被合并成一条，断言就分不清「推的是写文件还是提交」。空提交
// 只动 HEAD、不动 status，推出来的那一条只可能来自 Head。
func TestWatchSetPushesOnCommit(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "repo")
	initWatchRepo(t, dir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	notify := make(chan string, 4)
	go WatchSet(ctx, func() []string { return []string{dir} }, 20*time.Millisecond, func(cwd string) {
		select {
		case notify <- cwd:
		default:
		}
	})
	time.Sleep(300 * time.Millisecond) // 基线

	run := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "LC_ALL=C", "GIT_TERMINAL_PROMPT=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("commit", "-q", "--allow-empty", "-m", "second")

	select {
	case <-notify:
	case <-time.After(3 * time.Second):
		t.Fatal("提交后没有推送：HEAD 变了但快照键没变（历史页会停在旧的一页）")
	}
}
