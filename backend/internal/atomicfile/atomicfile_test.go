package atomicfile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestWriteCreatesFileWithPerm(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.json")

	if err := Write(path, []byte("hello\n"), Options{Perm: 0o640}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(got) != "hello\n" {
		t.Fatalf("内容 = %q，期望 %q", got, "hello\n")
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if fi.Mode().Perm() != 0o640 {
		t.Fatalf("权限 = %v，期望 0640", fi.Mode().Perm())
	}
}

func TestWriteDefaultsTo0600(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := Write(path, []byte("x"), Options{}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if fi.Mode().Perm() != DefaultPerm {
		t.Fatalf("权限 = %v，期望 %v（默认必须是 0600，文件里有密钥）", fi.Mode().Perm(), DefaultPerm)
	}
}

func TestWriteKeepPermUsesExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := os.WriteFile(path, []byte("old"), 0o644); err != nil {
		t.Fatalf("预置文件: %v", err)
	}
	if err := Write(path, []byte("new"), Options{KeepPerm: true, Perm: 0o600}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	// 目标已存在：沿用 0644，而不是被 opts.Perm 顶掉。
	if fi.Mode().Perm() != 0o644 {
		t.Fatalf("权限 = %v，期望沿用 0644", fi.Mode().Perm())
	}
}

func TestWriteKeepPermFallsBackWhenMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := Write(path, []byte("x"), Options{KeepPerm: true, Perm: 0o644}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if fi.Mode().Perm() != 0o644 {
		t.Fatalf("权限 = %v，期望文件不存在时用 opts.Perm（0644）", fi.Mode().Perm())
	}
}

func TestWriteMkdirPerm(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "deep", "a.json")

	// MkdirPerm 为 0 且父目录不存在时必须报错，不能悄悄补建。
	if err := Write(path, []byte("x"), Options{}); err == nil {
		t.Fatal("父目录不存在且未给 MkdirPerm，期望报错")
	}
	if err := Write(path, []byte("x"), Options{MkdirPerm: 0o700}); err != nil {
		t.Fatalf("Write 带 MkdirPerm: %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("文件没写出来: %v", err)
	}
}

func TestWriteReplacesExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := os.WriteFile(path, []byte("0123456789"), 0o600); err != nil {
		t.Fatalf("预置: %v", err)
	}
	if err := Write(path, []byte("new"), Options{}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	got, _ := os.ReadFile(path)
	// 替换而不是覆盖：短内容不该留下旧文件的尾巴。
	if string(got) != "new" {
		t.Fatalf("内容 = %q，期望 %q", got, "new")
	}
}

func TestWriteLeavesNoTempFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.json")
	if err := Write(path, []byte("x"), Options{Prefix: ".probe-"}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, e := range entries {
		if e.Name() != "a.json" {
			t.Fatalf("残留临时文件: %s", e.Name())
		}
	}
}

func TestWriteJSONAddsTrailingNewline(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := WriteJSON(path, map[string]int{"n": 1}, Options{}); err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if want := "{\n  \"n\": 1\n}\n"; string(got) != want {
		t.Fatalf("内容 = %q，期望 %q", got, want)
	}
	var back map[string]int
	if err := json.Unmarshal(got, &back); err != nil {
		t.Fatalf("读回来不是合法 JSON: %v", err)
	}
}

func TestWriteJSONIsIndented(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	if err := WriteJSON(path, struct {
		A string `json:"a"`
	}{A: "x"}, Options{}); err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}
	got, _ := os.ReadFile(path)
	// 这些文件用户会用编辑器 / git diff 看，必须缩进。
	if want := "{\n  \"a\": \"x\"\n}\n"; string(got) != want {
		t.Fatalf("内容 = %q，期望 %q", got, want)
	}
}

func TestWriteBestEffortSkipsSync(t *testing.T) {
	// BestEffort 只在「可再生的缓存」上用；这里只断言它照样能写出正确内容
	// （跳过 fsync 不改变可见结果，无法在测试里直接观察 fsync 是否发生）。
	path := filepath.Join(t.TempDir(), "cache.json")
	if err := Write(path, []byte("cached"), Options{BestEffort: true}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	got, _ := os.ReadFile(path)
	if string(got) != "cached" {
		t.Fatalf("内容 = %q", got)
	}
}
