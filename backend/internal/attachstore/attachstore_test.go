package attachstore

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newTestStore(t *testing.T) *Store {
	t.Helper()
	s := New(t.TempDir(), 0)
	now := time.UnixMilli(1_700_000_000_000)
	s.now = func() time.Time { return now }
	return s
}

// newTestStoreAt 与 newTestStore 相同，但把「当前时刻」固定成调用方给的值，
// 给需要让 mtime 落在 ttl 外/内的用例用。
func newTestStoreAt(t *testing.T, now time.Time) *Store {
	t.Helper()
	s := New(t.TempDir(), 0)
	s.now = func() time.Time { return now }
	return s
}

func TestPutGet内容寻址(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("hello"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if want := Hash([]byte("hello")); id != want {
		t.Fatalf("id = %q, want %q", id, want)
	}
	got, err := s.Get(id)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if string(got) != "hello" {
		t.Fatalf("Get = %q", got)
	}
}

func TestPut同一份字节只存一次(t *testing.T) {
	s := newTestStore(t)
	id1, err := s.Put("s1", "a.txt", "text/plain", []byte("same"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	id2, err := s.Put("s2", "b.txt", "text/plain", []byte("same"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if id1 != id2 {
		t.Fatalf("同一份字节得到两个 id：%q / %q", id1, id2)
	}
	// 两条草稿都记着引用
	for _, key := range []string{"s1", "s2"} {
		metas, err := s.List(key)
		if err != nil {
			t.Fatalf("List(%s): %v", key, err)
		}
		if len(metas) != 1 {
			t.Fatalf("List(%s) = %d 条，want 1", key, len(metas))
		}
	}
}

func TestPut拒绝空与超限(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "e.txt", "text/plain", nil); err == nil {
		t.Fatal("空附件应当报错")
	}
	big := make([]byte, MaxBytes+1)
	if _, err := s.Put("s1", "big.bin", "application/octet-stream", big); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("超限应当返回 ErrTooLarge，得到 %v", err)
	}
}

func TestGet不存在(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Get(Hash([]byte("nope"))); !errors.Is(err, ErrNotFound) {
		t.Fatalf("want ErrNotFound，得到 %v", err)
	}
}

func TestGet拒绝畸形id(t *testing.T) {
	s := newTestStore(t)
	for _, id := range []string{"", "abc", "sha256:zz", "sha256:" + string(make([]byte, 64)), "../../etc/passwd"} {
		if _, err := s.Get(id); err == nil {
			t.Fatalf("id %q 应当被拒", id)
		}
	}
}

func TestList按id排序(t *testing.T) {
	s := newTestStore(t)
	for _, text := range []string{"ccc", "aaa", "bbb"} {
		if _, err := s.Put("s1", text+".txt", "text/plain", []byte(text)); err != nil {
			t.Fatalf("Put: %v", err)
		}
	}
	metas, err := s.List("s1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	for i := 1; i < len(metas); i++ {
		if metas[i-1].ID > metas[i].ID {
			t.Fatalf("顺序不稳定：%v", metas)
		}
	}
	// 别的键看不到
	if other, _ := s.List("s2"); len(other) != 0 {
		t.Fatalf("List(s2) = %v，want 空", other)
	}
}

func TestUnref最后一个引用才删字节(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("x"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if _, err := s.Put("s2", "a.txt", "text/plain", []byte("x")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if err := s.Unref("s1", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	// s2 还引用着，字节必须还在
	if _, err := s.Get(id); err != nil {
		t.Fatalf("还有引用时不该删字节：%v", err)
	}
	if err := s.Unref("s2", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("最后一个引用消失后应当删掉字节，得到 %v", err)
	}
}

func TestUnref不认识的键不做事(t *testing.T) {
	s := newTestStore(t)
	id, _ := s.Put("s1", "a.txt", "text/plain", []byte("x"))
	if err := s.Unref("other", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	if _, err := s.Get(id); err != nil {
		t.Fatalf("别的键不该影响引用：%v", err)
	}
}

func TestRebind搬迁引用(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("ws:/w", "a.txt", "text/plain", []byte("x"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if err := s.Rebind("ws:/w", "new-1"); err != nil {
		t.Fatalf("Rebind: %v", err)
	}
	if metas, _ := s.List("ws:/w"); len(metas) != 0 {
		t.Fatalf("源键不该还有引用：%v", metas)
	}
	metas, err := s.List("new-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(metas) != 1 || metas[0].ID != id {
		t.Fatalf("目标键应当拿到引用，得到 %v", metas)
	}
}

func TestDropKey清空一个草稿的全部引用(t *testing.T) {
	s := newTestStore(t)
	id1, _ := s.Put("s1", "a.txt", "text/plain", []byte("a"))
	id2, _ := s.Put("s1", "b.txt", "text/plain", []byte("b"))
	id3, _ := s.Put("s2", "c.txt", "text/plain", []byte("c"))
	if err := s.DropKey("s1"); err != nil {
		t.Fatalf("DropKey: %v", err)
	}
	for _, id := range []string{id1, id2} {
		if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s 应当被删掉，得到 %v", id, err)
		}
	}
	// 别的对话的不受影响
	if _, err := s.Get(id3); err != nil {
		t.Fatalf("别的键的字节不该被带走：%v", err)
	}
}

func TestSweep只清过期且无引用的(t *testing.T) {
	s := newTestStore(t)
	// 有引用：永远不清
	refID, _ := s.Put("s1", "ref.txt", "text/plain", []byte("ref"))
	// 无引用且过期
	oldID, _ := s.Put("", "old.txt", "text/plain", []byte("old"))
	// 无引用但还新鲜
	freshID, _ := s.Put("", "fresh.txt", "text/plain", []byte("fresh"))

	s.mu.Lock()
	idx, _ := s.loadLocked()
	entry := idx.Entries[oldID]
	entry.At = s.now().Add(-48 * time.Hour).UnixMilli()
	idx.Entries[oldID] = entry
	_ = s.saveLocked(idx)
	s.mu.Unlock()

	s.ttl = 24 * time.Hour
	removed, err := s.Sweep()
	if err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if removed != 1 {
		t.Fatalf("removed = %d, want 1", removed)
	}
	if _, err := s.Get(oldID); !errors.Is(err, ErrNotFound) {
		t.Fatal("过期无引用的应当被清掉")
	}
	if _, err := s.Get(freshID); err != nil {
		t.Fatalf("还新鲜的应当留着：%v", err)
	}
	if _, err := s.Get(refID); err != nil {
		t.Fatalf("有引用的永远不该清：%v", err)
	}
}

func TestSweep未开ttl时不做事(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("", "a.txt", "text/plain", []byte("a")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	removed, err := s.Sweep()
	if err != nil || removed != 0 {
		t.Fatalf("Sweep = %d, %v；ttl=0 时不该清", removed, err)
	}
}

// `At == 0` 是「不知道什么时候写的」（老索引 / 字段被手改掉）。当成 1970 年写的
// 立刻删掉，就是「因为少一个字段把用户还想要的字节清空」。
func TestSweep不清理没有时间戳的条目(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("", "unknown.txt", "text/plain", []byte("x"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	s.mu.Lock()
	idx, _ := s.loadLocked()
	entry := idx.Entries[id]
	entry.At = 0
	idx.Entries[id] = entry
	_ = s.saveLocked(idx)
	s.mu.Unlock()

	s.ttl = 24 * time.Hour
	removed, err := s.Sweep()
	if err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if removed != 0 {
		t.Fatalf("removed = %d，没有时间戳的条目不该被清", removed)
	}
	if _, err := s.Get(id); err != nil {
		t.Fatalf("字节应当还在：%v", err)
	}
}

func TestStats(t *testing.T) {
	s := newTestStore(t)
	_, _ = s.Put("s1", "a.txt", "text/plain", []byte("12345"))
	_, _ = s.Put("s1", "b.txt", "text/plain", []byte("678"))
	count, bytes, err := s.Stats()
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if count != 2 || bytes != 8 {
		t.Fatalf("Stats = %d 份 / %d 字节，want 2 / 8", count, bytes)
	}
}

func Test索引损坏时退回空表(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "a.txt", "text/plain", []byte("a")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if err := os.WriteFile(s.index, []byte("{不是 json"), 0o600); err != nil {
		t.Fatalf("写坏索引: %v", err)
	}
	// 读不出索引 = 没有附件，但不该报错拦住整个功能
	if metas, err := s.List("s1"); err != nil || len(metas) != 0 {
		t.Fatalf("List = %v, %v；want 空表", metas, err)
	}
	// 还能继续写
	if _, err := s.Put("s1", "b.txt", "text/plain", []byte("b")); err != nil {
		t.Fatalf("坏索引之后应当还能写：%v", err)
	}
}

// 索引损坏时必须先把坏文件留档，否则下一次写盘会把它整份覆盖。
//
// 回归用例（真实缺陷）：旧实现解析失败只返回空表，随后 Put 的 saveLocked 用「只有
// 这一条」的索引原子覆盖 → 所有历史附件的 Refs 一起消失，用户看到「昨天贴的图全
// 没了」，而且没有任何留档可供人工找回。
func Test索引损坏时留档而不是直接覆盖(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "a.txt", "text/plain", []byte("a")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	broken := []byte("{不是 json")
	if err := os.WriteFile(s.index, broken, 0o600); err != nil {
		t.Fatalf("写坏索引: %v", err)
	}
	// 触发一次 loadLocked + saveLocked
	if _, err := s.Put("s1", "b.txt", "text/plain", []byte("b")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	got, err := os.ReadFile(s.index + ".corrupt")
	if err != nil {
		t.Fatalf("坏索引应留档为 %s.corrupt: %v", s.index, err)
	}
	if string(got) != string(broken) {
		t.Fatalf("留档内容被改了：%q", got)
	}
}

// Sweep 必须能回收「磁盘上有、索引里没有」的孤儿字节。
//
// 回归用例（真实缺陷）：旧实现只遍历 idx.Entries，索引损坏后全部历史字节都不在
// 清理范围内，永久占着数据目录（原注释却写着「会被 Sweep 按过期清掉」）。
func TestSweep回收索引外的孤儿字节(t *testing.T) {
	now := time.Unix(1000000, 0)
	s := newTestStoreAt(t, now)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("a"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	path, err := s.objectPath(id)
	if err != nil {
		t.Fatalf("objectPath: %v", err)
	}
	// 把索引弄坏：这一份字节从此「磁盘有、索引没有」。
	if err := os.WriteFile(s.index, []byte("{坏了"), 0o600); err != nil {
		t.Fatalf("写坏索引: %v", err)
	}
	// 时间推到 ttl 之后（文件 mtime 是刚才写的，用超长 ttl 让它一定过期）
	s.ttl = time.Second
	old := now.Add(-time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatalf("改 mtime: %v", err)
	}

	n, err := s.Sweep()
	if err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if n == 0 {
		t.Fatal("孤儿字节一次都没被回收")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("孤儿字节应当被删掉，实际还在: %v", err)
	}
}

// 刚写进 blob、索引还没落盘的字节不能被 Sweep 当成孤儿删掉。
func TestSweep不删刚写的孤儿字节(t *testing.T) {
	now := time.Unix(1000000, 0)
	s := newTestStoreAt(t, now)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("a"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	path, err := s.objectPath(id)
	if err != nil {
		t.Fatalf("objectPath: %v", err)
	}
	if err := os.WriteFile(s.index, []byte("{坏了"), 0o600); err != nil {
		t.Fatalf("写坏索引: %v", err)
	}
	s.ttl = time.Hour
	// mtime 保持「刚刚」，在 ttl 之内
	if _, err := s.Sweep(); err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("ttl 之内的字节不该被删: %v", err)
	}
}

func Test索引文件权限0600(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "secret.png", "image/png", []byte("bytes")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	info, err := os.Stat(s.index)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("索引权限 = %o, want 600", perm)
	}
	path, err := s.objectPath(Hash([]byte("bytes")))
	if err != nil {
		t.Fatalf("objectPath: %v", err)
	}
	blob, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat blob: %v", err)
	}
	if perm := blob.Mode().Perm(); perm != 0o600 {
		t.Fatalf("字节文件权限 = %o, want 600", perm)
	}
}

func Test对象路径分两层(t *testing.T) {
	s := newTestStore(t)
	id, _ := s.Put("s1", "a.txt", "text/plain", []byte("a"))
	path, err := s.objectPath(id)
	if err != nil {
		t.Fatalf("objectPath: %v", err)
	}
	rel, err := filepath.Rel(s.root, path)
	if err != nil {
		t.Fatalf("Rel: %v", err)
	}
	parts := strings.Split(rel, string(filepath.Separator))
	if len(parts) != 3 || parts[0] != "blobs" || len(parts[1]) != 2 {
		t.Fatalf("对象应当落在 <root>/blobs/<两位>/<sha>，得到 %q", rel)
	}
}
