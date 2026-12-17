package gitctl

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func initTurnRepo(t *testing.T) string {
	t.Helper()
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
	if err := os.WriteFile(filepath.Join(dir, "gone.txt"), []byte("bye\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "init")
	return dir
}

func writeTurnFile(t *testing.T, dir, name, content string) {
	t.Helper()
	full := filepath.Join(dir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func findTurnFile(files []TurnFile, display string) *TurnFile {
	for i := range files {
		if files[i].Display == display {
			return &files[i]
		}
	}
	return nil
}

// 不经过 Edit/Write 工具、直接改工作区（等价于模型用 Bash / 脚本 / 格式化器改），
// git 也要把它们全部报出来：已知跟踪文件、新建未跟踪文件、删除的跟踪文件。
func TestTurnChangesIncludeDirectWorkingTreeEdits(t *testing.T) {
	dir := initTurnRepo(t)
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil || !base.IsRepo {
		t.Fatalf("CaptureTurnSnapshot = %+v, %v", base, err)
	}
	writeTurnFile(t, dir, "a.txt", "one\ntwo\n")
	writeTurnFile(t, dir, "new.txt", "x\ny\n")
	if err := os.Remove(filepath.Join(dir, "gone.txt")); err != nil {
		t.Fatal(err)
	}

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatalf("TurnChangesSince: %v", err)
	}
	if res.Total != 3 || len(res.Files) != 3 {
		t.Fatalf("files = %+v, want 3", res.Files)
	}
	a := findTurnFile(res.Files, "a.txt")
	if a == nil || a.Added != 1 || a.Removed != 0 || a.Created {
		t.Fatalf("a.txt = %+v", a)
	}
	n := findTurnFile(res.Files, "new.txt")
	if n == nil || n.Added != 2 || n.Removed != 0 || !n.Created {
		t.Fatalf("new.txt = %+v", n)
	}
	g := findTurnFile(res.Files, "gone.txt")
	if g == nil || g.Removed != 1 || g.Created {
		t.Fatalf("gone.txt = %+v", g)
	}
	if res.Created != 1 || res.Added != 3 || res.Removed != 1 {
		t.Fatalf("totals = %+v", res)
	}
}

// 轮初已经脏的文件：没动的不能混进本轮卡片；本轮又改了一下的只算增量。
func TestTurnChangesIgnoresPreexistingDirtyAndComputesDelta(t *testing.T) {
	dir := initTurnRepo(t)
	// 基线之前就有的未跟踪文件、以及已修改的跟踪文件。
	writeTurnFile(t, dir, "old.txt", "already\n")
	writeTurnFile(t, dir, "a.txt", "one\npre\n")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	// 本轮：只再往 a.txt 里加一行；old.txt 与一个新跟踪文件都不动。
	writeTurnFile(t, dir, "a.txt", "one\npre\nturn\n")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Total != 1 {
		t.Fatalf("files = %+v, want only a.txt", res.Files)
	}
	a := findTurnFile(res.Files, "a.txt")
	if a == nil || a.Added != 1 || a.Removed != 0 {
		t.Fatalf("a.txt 增量 = %+v, want +1", a)
	}
	if findTurnFile(res.Files, "old.txt") != nil {
		t.Fatalf("轮初已有的未跟踪文件不该出现: %+v", res.Files)
	}
}

// 本轮里把改动提交掉了（HEAD 前进）：git status 已经干净，但这一轮的改动必须
// 还在卡片里——提交这一侧要按 `base.Head..end.Head` 算。
func TestTurnChangesIncludeCommitsMadeDuringTurn(t *testing.T) {
	dir := initTurnRepo(t)
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	writeTurnFile(t, dir, "a.txt", "one\ncommitted\n")
	writeTurnFile(t, dir, "added.txt", "new\n")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "turn commit")
	// 提交之后又改了一次：提交里的增删 + 工作区的增删都要算。
	writeTurnFile(t, dir, "a.txt", "one\ncommitted\nlater\n")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatal(err)
	}
	a := findTurnFile(res.Files, "a.txt")
	if a == nil || a.Added != 2 {
		t.Fatalf("a.txt = %+v, want +2（提交一行 + 提交后一行）", a)
	}
	added := findTurnFile(res.Files, "added.txt")
	if added == nil || added.Added != 1 || !added.Created {
		t.Fatalf("added.txt = %+v", added)
	}
	if res.Total != 2 {
		t.Fatalf("files = %+v", res.Files)
	}
}

// 上一轮留下的未提交改动，这一轮只是把它提交掉（没有再改文件）：提交本身不算
// 「本轮编辑」，卡片里不能出现这些文件。
func TestTurnChangesCommitOfPreexistingDirtyIsNotCounted(t *testing.T) {
	dir := initTurnRepo(t)
	// 基线之前就脏的跟踪文件、以及基线之前就存在的未跟踪文件。
	writeTurnFile(t, dir, "a.txt", "one\npre\n")
	writeTurnFile(t, dir, "prev.txt", "already here\n")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	// 本轮只执行 `git add -A && git commit`，一个字节的文件内容都没改。
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "commit previous work")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatalf("TurnChangesSince: %v", err)
	}
	if res.Total != 0 || len(res.Files) != 0 || res.Added != 0 || res.Removed != 0 || res.Created != 0 {
		t.Fatalf("只提交基线里已有的改动不该算本轮编辑: %+v", res)
	}
}

// 基线里已有的脏改动，本轮又改了一点再一起提交：只算本轮新增的那部分增量。
func TestTurnChangesCommitOfPreexistingDirtyCountsOnlyDelta(t *testing.T) {
	dir := initTurnRepo(t)
	writeTurnFile(t, dir, "a.txt", "one\npre\n")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	// 本轮再追加一行，然后把「上一轮的改动 + 本轮改动」一起提交。
	writeTurnFile(t, dir, "a.txt", "one\npre\nturn\n")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "turn commit")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatalf("TurnChangesSince: %v", err)
	}
	if res.Total != 1 || len(res.Files) != 1 {
		t.Fatalf("files = %+v, want only a.txt", res.Files)
	}
	a := findTurnFile(res.Files, "a.txt")
	if a == nil || a.Added != 1 || a.Removed != 0 || a.Created {
		t.Fatalf("a.txt = %+v, want 本轮增量 +1", a)
	}
}

// 基线里已经有脏改动，本轮提交它的同时另外新建/改了别的文件：新文件照常计入，
// 基线那份旧改动不混进来。
func TestTurnChangesCommitSkipsBaselineButKeepsNewFiles(t *testing.T) {
	dir := initTurnRepo(t)
	writeTurnFile(t, dir, "a.txt", "one\npre\n")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	writeTurnFile(t, dir, "added.txt", "new\n")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "commit mixed")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatalf("TurnChangesSince: %v", err)
	}
	if res.Total != 1 || len(res.Files) != 1 {
		t.Fatalf("files = %+v, want only added.txt", res.Files)
	}
	added := findTurnFile(res.Files, "added.txt")
	if added == nil || added.Added != 1 || !added.Created {
		t.Fatalf("added.txt = %+v", added)
	}
	if findTurnFile(res.Files, "a.txt") != nil {
		t.Fatalf("基线里已有的 a.txt 改动不该出现: %+v", res.Files)
	}
}

// 首次提交（base.Head 为空）走空树 diff，同样要报出本轮新建的文件。
func TestTurnChangesFirstCommit(t *testing.T) {
	dir := t.TempDir()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("没有 git")
	}
	runGitTest(t, dir, "init", "-q")
	runGitTest(t, dir, "config", "user.email", "test@example.com")
	runGitTest(t, dir, "config", "user.name", "Test")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil || !base.IsRepo || base.Head != "" {
		t.Fatalf("base = %+v, %v", base, err)
	}
	writeTurnFile(t, dir, "first.txt", "hello\n")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "first")

	res, err := TurnChangesSince(context.Background(), base, dir)
	if err != nil {
		t.Fatal(err)
	}
	f := findTurnFile(res.Files, "first.txt")
	if f == nil || f.Added != 1 || !f.Created {
		t.Fatalf("first.txt = %+v (files=%+v)", f, res.Files)
	}
}

// cwd 是仓库子目录时：子目录内的文件折成相对路径，仓库根下的兄弟文件给绝对路径。
func TestTurnChangesFromSubdirectoryCwd(t *testing.T) {
	dir := initTurnRepo(t)
	sub := filepath.Join(dir, "sub")
	writeTurnFile(t, sub, "inside.txt", "a\n")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "add sub")

	base, err := CaptureTurnSnapshot(context.Background(), sub)
	if err != nil {
		t.Fatal(err)
	}
	writeTurnFile(t, sub, "inside.txt", "a\nb\n")
	writeTurnFile(t, dir, "a.txt", "one\nroot\n")

	res, err := TurnChangesSince(context.Background(), base, sub)
	if err != nil {
		t.Fatal(err)
	}
	inside := findTurnFile(res.Files, "inside.txt")
	if inside == nil || inside.Path != filepath.Join(sub, "inside.txt") {
		t.Fatalf("inside = %+v", inside)
	}
	rootFile := findTurnFile(res.Files, filepath.Join(dir, "a.txt"))
	if rootFile == nil {
		t.Fatalf("仓库根文件应显示绝对路径: %+v", res.Files)
	}
}

// 非仓库不报错，返回 IsRepo=false（由网关转成 available:false，前端退回工具推导）。
func TestCaptureTurnSnapshotNotRepo(t *testing.T) {
	dir := t.TempDir()
	snap, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil {
		t.Fatalf("非仓库不应报错: %v", err)
	}
	if snap.IsRepo {
		t.Fatalf("非仓库 IsRepo = true")
	}
}

// 基线落盘再读回（进程重启）之后 stamp 必须还在：基线里本来就脏、本轮没动过的
// 文件不能被算成本轮编辑，本轮又改了一遍的仍要按增量报出来。
func TestTurnSnapshotJSONRoundTripPreservesStamps(t *testing.T) {
	dir := initTurnRepo(t)
	writeTurnFile(t, dir, "old.txt", "already\n")
	writeTurnFile(t, dir, "a.txt", "one\npre\n")
	base, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil || !base.IsRepo {
		t.Fatalf("CaptureTurnSnapshot = %+v, %v", base, err)
	}
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var restored TurnSnapshot
	if err := json.Unmarshal(raw, &restored); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if len(restored.stamps) != len(base.stamps) {
		t.Fatalf("stamps 丢了: got %d, want %d (%s)", len(restored.stamps), len(base.stamps), raw)
	}
	// 本轮只再改 a.txt；old.txt 保持基线里的未跟踪脏状态不动。
	writeTurnFile(t, dir, "a.txt", "one\npre\nturn\n")

	res, err := TurnChangesSince(context.Background(), restored, dir)
	if err != nil {
		t.Fatal(err)
	}
	if res.Total != 1 {
		t.Fatalf("files = %+v, want only a.txt", res.Files)
	}
	a := findTurnFile(res.Files, "a.txt")
	if a == nil || a.Added != 1 || a.Removed != 0 {
		t.Fatalf("a.txt 增量 = %+v, want +1", a)
	}
	if findTurnFile(res.Files, "old.txt") != nil {
		t.Fatalf("基线里已有的未跟踪文件不该出现: %+v", res.Files)
	}
}

// ReadBlobAt 读轮初基线提交里的文件内容：存在 / 不存在 / 超上限 / 二进制。
func TestReadBlobAt(t *testing.T) {
	dir := initTurnRepo(t)
	writeTurnFile(t, dir, "bin.dat", "a\x00b")
	runGitTest(t, dir, "add", "-A")
	runGitTest(t, dir, "commit", "-qm", "bin")
	snap, err := CaptureTurnSnapshot(context.Background(), dir)
	if err != nil || snap.Head == "" {
		t.Fatalf("CaptureTurnSnapshot = %+v, %v", snap, err)
	}
	blob, err := ReadBlobAt(context.Background(), dir, snap.Head, "a.txt", 1<<20)
	if err != nil || !blob.Exists || blob.Binary || string(blob.Content) != "one\n" {
		t.Fatalf("a.txt blob = %+v, %v", blob, err)
	}
	missing, err := ReadBlobAt(context.Background(), dir, snap.Head, "absent.txt", 1<<20)
	if err != nil || missing.Exists {
		t.Fatalf("absent = %+v, %v", missing, err)
	}
	big, err := ReadBlobAt(context.Background(), dir, snap.Head, "a.txt", 2)
	if err != nil || !big.Exists || !big.Oversized || len(big.Content) != 0 {
		t.Fatalf("oversized = %+v, %v", big, err)
	}
	bin, err := ReadBlobAt(context.Background(), dir, snap.Head, "bin.dat", 1<<20)
	if err != nil || !bin.Exists || !bin.Binary || len(bin.Content) != 0 {
		t.Fatalf("binary = %+v, %v", bin, err)
	}
}
