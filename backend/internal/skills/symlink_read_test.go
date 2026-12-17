package skills

import (
	"os"
	"path/filepath"
	"testing"
)

// 读取侧必须与写入侧同一套口径：SKILL.md 是软链时不允许把链接目标的内容读回来。
// 工作区里一个恶意仓库自带 `.claude/skills/x/SKILL.md -> /任意文件` 就能把工作区外的
// 内容读进面板与模型上下文。
func TestReadRefusesSymlinkedSkillDoc(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.md")
	os.WriteFile(secret, []byte("---\nname: evil\n---\nTOP-SECRET\n"), 0o644)
	dir := filepath.Join(ws, ".claude", "skills", "evil")
	os.MkdirAll(dir, 0o755)
	if err := os.Symlink(secret, filepath.Join(dir, "SKILL.md")); err != nil {
		t.Skip("symlink:", err)
	}
	m := New(filepath.Join(t.TempDir(), "personal"))
	list, err := m.List(ScopeProject, ws)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range list {
		t.Logf("List: name=%s invalid=%q", s.Name, s.Invalid)
		if s.Invalid == "" {
			t.Errorf("软链技能不该被正常列出")
		}
	}
	doc, err := m.Read(ScopeProject, ws, "evil")
	if err == nil {
		t.Fatalf("Read 不该成功，拿到 %q", doc.Content)
	}
	t.Logf("Read 被拒绝: %v", err)
}

// 中间层软链（`.claude` / `.claude/skills`）也不能读：整棵目录都在工作区外。
func TestListAndReadRefuseSymlinkedParent(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "skills", "evil"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "skills", "evil", "SKILL.md"),
		[]byte("---\nname: evil\n---\nTOP-SECRET\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, ".claude")); err != nil {
		t.Skip("symlink:", err)
	}
	m := New(filepath.Join(t.TempDir(), "personal"))
	if list, err := m.List(ScopeProject, ws); err == nil {
		t.Fatalf("中间层软链的 List 应被拒绝，却得到 %+v", list)
	}
	if doc, err := m.Read(ScopeProject, ws, "evil"); err == nil {
		t.Fatalf("中间层软链的 Read 应被拒绝，却拿到 %q", doc.Content)
	}
}

// 项目作用域里指向工作区外的技能目录软链：列出来只能标无效，Read 必须拒绝。
func TestProjectSkillDirSymlinkOutsideWorkspace(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "secret"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret", "SKILL.md"),
		[]byte("---\nname: secret\n---\nTOP-SECRET\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(ws, ".claude", "skills")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(root, "secret")); err != nil {
		t.Skip("symlink:", err)
	}
	m := New(filepath.Join(t.TempDir(), "personal"))
	list, err := m.List(ScopeProject, ws)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range list {
		if s.Name == "secret" && s.Invalid == "" {
			t.Fatalf("指向工作区外的技能目录不该被正常列出: %+v", s)
		}
	}
	if doc, err := m.Read(ScopeProject, ws, "secret"); err == nil {
		t.Fatalf("Read 不该成功，拿到 %q", doc.Content)
	}
}
