package project

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestListSkipsHiddenAndFiles(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"alpha", "beta"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
	}
	// 隐藏目录与普通文件都不应出现在列表里
	_ = os.Mkdir(filepath.Join(root, ".hidden"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "note.txt"), []byte("x"), 0o644)
	// beta 带 .git
	_ = os.Mkdir(filepath.Join(root, "beta", ".git"), 0o755)

	got, err := List(root, 0)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("条数 = %d, want 2: %v", len(got), got)
	}
	if got[0].Name != "alpha" || got[1].Name != "beta" {
		t.Fatalf("应按名称排序: %v", got)
	}
	if got[0].HasGit {
		t.Fatal("alpha 不应有 .git")
	}
	if !got[1].HasGit {
		t.Fatal("beta 应识别到 .git")
	}
}

func TestListRespectsLimit(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"a", "b", "c"} {
		_ = os.Mkdir(filepath.Join(root, d), 0o755)
	}
	got, err := List(root, 2)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("条数 = %d, want 2", len(got))
	}
}

func TestValidateAccepteDirectory(t *testing.T) {
	dir := t.TempDir()
	abs, err := Validate(dir)
	if err != nil {
		t.Fatalf("Validate: %v", err)
	}
	if abs != dir {
		t.Fatalf("abs = %q, want %q", abs, dir)
	}
}

func TestValidateRejects(t *testing.T) {
	file := filepath.Join(t.TempDir(), "f")
	_ = os.WriteFile(file, []byte("x"), 0o644)

	if _, err := Validate(file); err == nil {
		t.Fatal("普通文件应被拒绝")
	}
	if _, err := Validate(""); err == nil {
		t.Fatal("空路径应被拒绝")
	}
	if _, err := Validate("/definitely/not/here"); err == nil {
		t.Fatal("不存在的路径应被拒绝")
	}
}

func TestBrowseSkipsFilesAndHidden(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"alpha", "beta", ".hidden"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
	}
	_ = os.WriteFile(filepath.Join(root, "note.txt"), []byte("x"), 0o644)

	got, err := Browse(root, false, 0)
	if err != nil {
		t.Fatalf("Browse: %v", err)
	}
	if got.Path != root || got.Parent != filepath.Dir(root) {
		t.Fatalf("browse = %+v", got)
	}
	if len(got.Entries) != 2 || got.Entries[0].Name != "alpha" || got.Entries[1].Name != "beta" {
		t.Fatalf("entries = %+v", got.Entries)
	}

	got, err = Browse(root, true, 0)
	if err != nil {
		t.Fatalf("Browse hidden: %v", err)
	}
	if len(got.Entries) != 3 || got.Entries[0].Name != ".hidden" {
		t.Fatalf("hidden entries = %+v", got.Entries)
	}
}

func TestMkdirCreatesSingleLevel(t *testing.T) {
	root := t.TempDir()
	got, err := Mkdir(root, "新目录 ")
	if err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	if got != filepath.Join(root, "新目录") {
		t.Fatalf("path = %q", got)
	}
	if st, err := os.Stat(got); err != nil || !st.IsDir() {
		t.Fatalf("目录未创建: %v", err)
	}
}

func TestMkdirRejectsBadNames(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"", "   ", ".", "..", "a/b", `a\b`} {
		if _, err := Mkdir(root, name); err == nil {
			t.Fatalf("名字 %q 应被拒绝", name)
		}
	}
	if _, err := Mkdir(filepath.Join(root, "nope"), "x"); err == nil {
		t.Fatal("父目录不存在应报错")
	}
	// 同名目录不能再建一次
	if _, err := Mkdir(root, "dup"); err != nil {
		t.Fatalf("首次 Mkdir: %v", err)
	}
	if _, err := Mkdir(root, "dup"); err == nil {
		t.Fatal("同名目录应报错")
	}
}

func TestCheckWritable(t *testing.T) {
	dir := t.TempDir()
	if err := CheckWritable(dir); err != nil {
		t.Fatalf("可写目录应返回 nil: %v", err)
	}
	// 探测是「真写一次」，必须自己收尾，不能在用户目录里留垃圾。
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("探测文件未清理: %v", entries)
	}

	// root 无视权限位，只读断言在那种环境下没有意义。
	if os.Geteuid() != 0 {
		ro := filepath.Join(dir, "ro")
		if err := os.Mkdir(ro, 0o555); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := CheckWritable(ro); err == nil {
			t.Fatal("只读目录应报不可写")
		}
	}

	if err := CheckWritable(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("不存在的目录应报错")
	}
	file := filepath.Join(dir, "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := CheckWritable(file); err == nil {
		t.Fatal("普通文件应报错")
	}
}

// 父目录没有写权限时，错误必须**说清下一步**，并且能被 errors.Is 认出来。
//
// 守的是这条实测现场（本机 /vol2/1000/Soul/Documents）：
//
//	mkdir /vol2/1000/Soul/Documents/论文: permission denied
//
// 那是 Go 的 *os.PathError，只说「不行」，不说为什么、该怎么办。飞牛上这条错几乎
// 总是「该目录还没把应用用户写进 trim_acl」，而补救入口（在飞牛里授权该目录）界面
// 上本来就有——只是没人把它和这句 errno 连起来。
func TestMkdirExplainsPermissionDenied(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root 无视权限位，这条断言没有意义")
	}
	parent := filepath.Join(t.TempDir(), "ro")
	if err := os.Mkdir(parent, 0o555); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	_, err := Mkdir(parent, "child")
	if err == nil {
		t.Fatal("不可写父目录应报错")
	}
	// 哨兵值：网关据此回 403，前端据此走「先授权再重试」。
	if !errors.Is(err, ErrNotWritable) {
		t.Fatalf("应能被 errors.Is(ErrNotWritable) 认出来，实际: %v", err)
	}
	// 人话里要指到**父目录**（能不能新增目录项取决于父目录），并且给出下一步。
	if !strings.Contains(err.Error(), parent) {
		t.Fatalf("错误应指向父目录 %s，实际: %v", parent, err)
	}
	if !strings.Contains(err.Error(), "授权") {
		t.Fatalf("错误应给出下一步（去飞牛授权该目录），实际: %v", err)
	}
	// 不能再把裸 errno 原样漏出去：那句 `mkdir <path>: permission denied` 会让人
	// 以为是名字或路径写错了。
	if strings.HasPrefix(err.Error(), "mkdir "+parent) {
		t.Fatalf("不该原样透出 *os.PathError 文本: %v", err)
	}
}

// 非权限类失败必须原样返回：把「磁盘满」「路径过长」也说成权限问题，会把人指向
// 一个改不了的地方。
func TestMkdirKeepsNonPermissionErrors(t *testing.T) {
	root := t.TempDir()
	if _, err := Mkdir(filepath.Join(root, "nope"), "x"); err == nil {
		t.Fatal("父目录不存在应报错")
	} else if errors.Is(err, ErrNotWritable) {
		t.Fatalf("父目录不存在不该被归成不可写: %v", err)
	}
}

// 探测不可写目录时同样要用哨兵值（「添加」按钮靠它决定要不要弹飞牛授权）。
func TestCheckWritablePermissionSentinel(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root 无视权限位")
	}
	ro := filepath.Join(t.TempDir(), "ro")
	if err := os.Mkdir(ro, 0o555); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	err := CheckWritable(ro)
	if err == nil {
		t.Fatal("只读目录应报不可写")
	}
	if !errors.Is(err, ErrNotWritable) {
		t.Fatalf("应能被 errors.Is(ErrNotWritable) 认出来，实际: %v", err)
	}
}
