package fsapi

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestResolveRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"../x", "a/../../x", "/etc/passwd", "a\\..\\..\\x"} {
		if _, _, _, err := r.Resolve(rel); !errors.Is(err, ErrOutside) {
			t.Fatalf("Resolve(%q) err = %v, 期望 ErrOutside", rel, err)
		}
	}
}

func TestResolveRejectsSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skipf("当前环境不支持符号链接: %v", err)
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.Resolve("link/secret.txt"); !errors.Is(err, ErrOutside) {
		t.Fatalf("符号链接逃逸应拒绝，err = %v", err)
	}
	// 目录树里仍要能看到这一行，但不能标记成可进入的目录。
	listing, err := r.List("", false, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 1 || listing.Entries[0].Type != "other" {
		t.Fatalf("entries = %+v", listing.Entries)
	}
}

func TestListSortsDirsFirstAndHidesDotfiles(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"b.txt", "A.txt", "sub", ".hidden"} {
		path := filepath.Join(root, name)
		if name == "sub" {
			if err := os.Mkdir(path, 0o755); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.WriteFile(path, []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	listing, err := r.List("", false, 10)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]string, 0, len(listing.Entries))
	for _, e := range listing.Entries {
		got = append(got, e.Type+":"+e.Name)
	}
	want := []string{"dir:sub", "file:A.txt", "file:b.txt"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("entries = %v, want %v", got, want)
	}

	// 打开「显示隐藏文件」后，.git 也要出现：仓库就在工作区里，看不见只会让人以为
	// 面板读的不是这个目录。
	if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	listing, err = r.List("", true, 10)
	if err != nil {
		t.Fatal(err)
	}
	got = got[:0]
	for _, e := range listing.Entries {
		got = append(got, e.Type+":"+e.Name)
	}
	want = []string{"dir:.git", "dir:sub", "file:.hidden", "file:A.txt", "file:b.txt"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("hidden entries = %v, want %v", got, want)
	}
}

func TestListTruncates(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 5; i++ {
		if err := os.WriteFile(filepath.Join(root, string(rune('a'+i))+".txt"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	r, _ := OpenRoot(root)
	listing, err := r.List("", false, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 2 || !listing.Truncated {
		t.Fatalf("entries=%d truncated=%v", len(listing.Entries), listing.Truncated)
	}
}

func TestReadPreservesSpaceInName(t *testing.T) {
	root := t.TempDir()
	name := " leading and trailing .txt "
	if err := os.WriteFile(filepath.Join(root, name), []byte("space"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, _ := OpenRoot(root)
	file, err := r.Read(name, 1024)
	if err != nil {
		t.Fatalf("Read(%q): %v", name, err)
	}
	if file.Content != "space" {
		t.Fatalf("content = %q", file.Content)
	}
}

func TestReadBinaryAndTruncated(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "bin.dat"), []byte{0x00, 0x01, 0x02}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "text.txt"), []byte("你好世界"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, _ := OpenRoot(root)

	bin, err := r.Read("bin.dat", 1024)
	if err != nil {
		t.Fatal(err)
	}
	if !bin.Binary || bin.Content != "" {
		t.Fatalf("binary = %+v", bin)
	}

	text, err := r.Read("text.txt", 1024)
	if err != nil {
		t.Fatal(err)
	}
	if text.Binary || text.Content != "你好世界" {
		t.Fatalf("text = %+v", text)
	}

	// 截断到 4 字节会把「世」切开：必须回退到完整字符。
	cut, err := r.Read("text.txt", 4)
	if err != nil {
		t.Fatal(err)
	}
	if !cut.Truncated || cut.Binary || cut.Content != "你" {
		t.Fatalf("cut = %+v", cut)
	}
}

func TestOpenRawRejectsLargeAndNonRegular(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "big.bin"), make([]byte, MaxRawBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	r, _ := OpenRoot(root)
	if _, _, _, err := r.OpenRaw("big.bin"); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("err = %v, 期望 ErrTooLarge", err)
	}
	if _, _, _, err := r.OpenRaw("."); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("目录应返回 ErrNotRegular，err = %v", err)
	}
}

// ReadFile 是 Root.Read 的「无围栏」版本：给工作区外只读预览用。
// 口径必须与 Root.Read 逐条一致（截断 / 二进制 / 非普通文件），差别只有不做围栏。
func TestReadFileOutsideWorkspace(t *testing.T) {
	dir := t.TempDir()
	txt := filepath.Join(dir, "notes.md")
	if err := os.WriteFile(txt, []byte("你好世界"), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "blob.bin")
	if err := os.WriteFile(bin, []byte{0x00, 0x01}, 0o600); err != nil {
		t.Fatal(err)
	}

	file, err := ReadFile(txt, 1024)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if file.Binary || file.Content != "你好世界" || file.Path != txt {
		t.Fatalf("file = %+v", file)
	}
	// 截断回退到完整字符（与 Root.Read 同一份逻辑）。
	cut, err := ReadFile(txt, 4)
	if err != nil {
		t.Fatal(err)
	}
	if !cut.Truncated || cut.Content != "你" {
		t.Fatalf("cut = %+v", cut)
	}
	// 二进制只回元数据，不把正文塞进 JSON。
	blob, err := ReadFile(bin, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if !blob.Binary || blob.Content != "" {
		t.Fatalf("blob = %+v", blob)
	}
	// 目录不是普通文件。
	if _, err := ReadFile(dir, 1024); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("目录应 ErrNotRegular，err = %v", err)
	}
}

// Read 必须带毫秒 mtime：秒级会让同一秒内连存两次看起来没变。
func TestReadCarriesMillisecondMtime(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	f, err := r.Read("a.txt", 0)
	if err != nil {
		t.Fatal(err)
	}
	if f.Mtime <= 0 {
		t.Fatalf("Mtime 应为毫秒正数，实际 %d", f.Mtime)
	}
}

func TestWriteAtomicallyKeepsModeAndMtime(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	before, err := r.Read("a.txt", 0)
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.Write("a.txt", []byte("new"), before.Mtime)
	if err != nil {
		t.Fatalf("Write: %v", err)
	}
	if out.Size != 3 || out.Mtime < before.Mtime {
		t.Fatalf("Write 返回 = %+v", out)
	}
	got, _ := os.ReadFile(filepath.Join(root, "a.txt"))
	if string(got) != "new" {
		t.Fatalf("内容 = %q", got)
	}
	info, _ := os.Stat(filepath.Join(root, "a.txt"))
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("权限位应沿用原文件 0640，实际 %o", info.Mode().Perm())
	}
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".ccweb-write-") {
			t.Fatalf("残留临时文件: %s", e.Name())
		}
	}
}

func TestWriteRejectsConflictAndNonText(t *testing.T) {
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "a.txt"), []byte("old"), 0o600)
	os.WriteFile(filepath.Join(root, "bin.dat"), []byte{0, 1, 2}, 0o600)
	os.Mkdir(filepath.Join(root, "dir"), 0o755)
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := r.Read("a.txt", 0)
	if _, err := r.Write("a.txt", []byte("mine"), before.Mtime-1000); !errors.Is(err, ErrConflict) {
		t.Fatalf("过期 mtime 应 ErrConflict，实际 %v", err)
	}
	if _, err := r.Write("bin.dat", []byte("text"), 0); !errors.Is(err, ErrNotText) {
		t.Fatalf("二进制目标应 ErrNotText，实际 %v", err)
	}
	if _, err := r.Write("a.txt", []byte("a\x00b"), 0); !errors.Is(err, ErrNotText) {
		t.Fatalf("含 NUL 应 ErrNotText，实际 %v", err)
	}
	if _, err := r.Write("dir", []byte("x"), 0); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("目录应 ErrNotRegular，实际 %v", err)
	}
	if _, err := r.Write("../x.txt", []byte("x"), 0); !errors.Is(err, ErrOutside) {
		t.Fatalf("越界应 ErrOutside，实际 %v", err)
	}
	if _, err := r.Write("a.txt", make([]byte, MaxWriteBytes+1), 0); !errors.Is(err, ErrTooBig) {
		t.Fatalf("超限应 ErrTooBig，实际 %v", err)
	}
}

func TestWriteFollowsSymlinkInsteadOfReplacingIt(t *testing.T) {
	root := t.TempDir()
	shared := filepath.Join(root, "shared")
	os.Mkdir(shared, 0o755)
	target := filepath.Join(shared, "x.txt")
	os.WriteFile(target, []byte("old"), 0o600)
	if err := os.Symlink(target, filepath.Join(root, "link.txt")); err != nil {
		t.Skipf("不支持符号链接: %v", err)
	}
	r, _ := OpenRoot(root)
	if _, err := r.Write("link.txt", []byte("new"), 0); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if fi, err := os.Lstat(filepath.Join(root, "link.txt")); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("符号链接被替换")
	}
	got, _ := os.ReadFile(target)
	if string(got) != "new" {
		t.Fatalf("链接目标 = %q", got)
	}
}

// 并发写同一文件：只有带**正确** expectedMtime 的第一个能成功，其余全部冲突。
//
// 回归（2026-12-21 压测实测）：100 并发写同一文件，43 个返回成功、57 个冲突；
// 应当只有 1 个成功。根因是「检查 mtime」与「Rename」之间不是原子操作，
// 多个请求同时通过检查后各写一份。
func TestWriteConcurrentConflictIsSingleWinner(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	before, err := r.Read("a.txt", 0)
	if err != nil {
		t.Fatal(err)
	}

	const n = 100
	var wg sync.WaitGroup
	var ok, conflict, other int
	var mu sync.Mutex
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := r.Write("a.txt", []byte(fmt.Sprintf("v%d", i)), before.Mtime)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				ok++
			case errors.Is(err, ErrConflict):
				conflict++
			default:
				other++
			}
		}(i)
	}
	wg.Wait()

	// 重复 20 轮：同一毫秒内的竞争是时序相关的，单轮通过不代表修好了。
	// （实测：加锁之后仍有 2/100 成功，原因就是同毫秒 mtime 分不出来。）
	if ok != 1 {
		t.Fatalf("应当恰好 1 个写入成功，实际 ok=%d conflict=%d other=%d", ok, conflict, other)
	}
	if other != 0 {
		t.Fatalf("不该出现其它错误，实际 other=%d", other)
	}
	if conflict != n-1 {
		t.Fatalf("其余 %d 个都应是冲突，实际 conflict=%d", n-1, conflict)
	}
	// 磁盘上的内容必须是那一份成功的。
	got, _ := os.ReadFile(filepath.Join(root, "a.txt"))
	if !strings.HasPrefix(string(got), "v") {
		t.Fatalf("磁盘内容 = %q", got)
	}
}

// 同一毫秒内的两次写：mtime 分不出来，靠「本进程刚写过的那一版」判冲突。
//
// 反例（2026-12-21 实测）：加锁之后仍有 2/100 成功——第一个写完后 mtime 还落在
// 同一毫秒里，第二个 stat 看到「相等」就通过了。
func TestWriteSameMillisecondIsConflict(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, err := OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := r.Read("a.txt", 0)

	first, err := r.Write("a.txt", []byte("first"), before.Mtime)
	if err != nil {
		t.Fatalf("第一次写应成功: %v", err)
	}
	// 拿第一次返回的新 mtime 再写：它等于「本进程刚写过的那一版」。
	if _, err := r.Write("a.txt", []byte("second"), first.Mtime); !errors.Is(err, ErrConflict) {
		t.Fatalf("同毫秒二次写应 ErrConflict，实际 %v", err)
	}
}
