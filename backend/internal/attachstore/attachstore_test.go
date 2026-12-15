package attachstore

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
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

func TestPut只拒绝空附件(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "e.txt", "text/plain", nil); err == nil {
		t.Fatal("空附件应当报错")
	}
	// **不设大小上限**（对齐 dsh：saveFile/ saveFileStream 接受任意长度）
	// 只验证大一点的字节能照常落盘，不再有「超过阈值就拒」的分支。
	big := make([]byte, 8<<20)
	if _, err := s.Put("s1", "big.bin", "application/octet-stream", big); err != nil {
		t.Fatalf("不应当有大小上限: %v", err)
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

func TestListAll按上传时间倒序(t *testing.T) {
	s := newTestStore(t)
	base := time.UnixMilli(1_700_000_000_000)
	s.now = func() time.Time { return base }
	old, _ := s.Put("s1", "old.txt", "text/plain", []byte("old"))
	s.now = func() time.Time { return base.Add(time.Hour) }
	mid, _ := s.Put("s1", "mid.txt", "text/plain", []byte("mid"))
	s.now = func() time.Time { return base.Add(2 * time.Hour) }
	newest, _ := s.Put("s1", "new.txt", "text/plain", []byte("new"))

	page, err := s.ListAll(0, 10, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if page.Total != 3 || len(page.Items) != 3 {
		t.Fatalf("total = %d / items = %d，want 3 / 3", page.Total, len(page.Items))
	}
	// 最新的在最前。
	if page.Items[0].ID != newest || page.Items[1].ID != mid || page.Items[2].ID != old {
		t.Fatalf("顺序不对：%v", []string{page.Items[0].Name, page.Items[1].Name, page.Items[2].Name})
	}
	if page.TotalBytes != 9 {
		t.Fatalf("total_bytes = %d，want 9", page.TotalBytes)
	}
}

func TestListAll重传不刷新上传时间(t *testing.T) {
	s := newTestStore(t)
	base := time.UnixMilli(1_700_000_000_000)
	s.now = func() time.Time { return base }
	id, _ := s.Put("s1", "a.txt", "text/plain", []byte("same"))
	// 一天后另一条草稿传了同一份字节：内容寻址 → 同一个 id。
	s.now = func() time.Time { return base.Add(24 * time.Hour) }
	if again, _ := s.Put("s2", "a.txt", "text/plain", []byte("same")); again != id {
		t.Fatalf("同一份字节应当得到同一个 id")
	}
	page, err := s.ListAll(0, 10, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if len(page.Items) != 1 {
		t.Fatalf("items = %d，want 1", len(page.Items))
	}
	// Created 保持第一次落盘的时间；At 刷新成最后一次引用。
	if want := base.UnixMilli(); page.Items[0].Created != want {
		t.Fatalf("created = %d，want %d（重传不该改上传时间）", page.Items[0].Created, want)
	}
	if want := base.Add(24 * time.Hour).UnixMilli(); page.Items[0].At != want {
		t.Fatalf("at = %d，want %d", page.Items[0].At, want)
	}
}

func TestListAll分页与越界(t *testing.T) {
	s := newTestStore(t)
	for i := 0; i < 5; i++ {
		if _, err := s.Put("s1", "f"+strconv.Itoa(i), "text/plain", []byte("x"+strconv.Itoa(i))); err != nil {
			t.Fatalf("Put: %v", err)
		}
	}
	page, err := s.ListAll(0, 2, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if page.Total != 5 || len(page.Items) != 2 {
		t.Fatalf("total = %d / items = %d，want 5 / 2", page.Total, len(page.Items))
	}
	// 越界的 offset 回第一页，而不是空页或报错（别的标签页删过东西，页码就跳过了）。
	page, err = s.ListAll(99, 2, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if len(page.Items) != 2 || page.Offset != 0 {
		t.Fatalf("越界 offset 应当回第一页，得到 offset = %d / items = %d", page.Offset, len(page.Items))
	}
	// limit 上限 200，防止一次请求把几万条塞进 JSON。
	page, err = s.ListAll(0, 9999, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if page.Limit != 200 {
		t.Fatalf("limit = %d，want 200", page.Limit)
	}
}

func TestListAll按文件名过滤(t *testing.T) {
	s := newTestStore(t)
	_, _ = s.Put("s1", "Manifest", "text/plain", []byte("1"))
	_, _ = s.Put("s1", "notes.md", "text/plain", []byte("2"))
	page, err := s.ListAll(0, 10, "manif")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if page.Total != 1 || page.Items[0].Name != "Manifest" {
		t.Fatalf("按名字过滤（大小写不敏感）失败：%+v", page.Items)
	}
	// 过滤只影响 items/total，不影响总占用（界面上「一共占多大」要的是全量）。
	if page.TotalCount != 2 || page.TotalBytes != 2 {
		t.Fatalf("total_count = %d / total_bytes = %d，want 2 / 2", page.TotalCount, page.TotalBytes)
	}
}

func TestDelete不管引用直接删字节(t *testing.T) {
	s := newTestStore(t)
	id, _ := s.Put("s1", "a.txt", "text/plain", []byte("bye"))
	// 另一条草稿也引用着同一份字节：Delete 是「这份字节我不要了」，
	// 与 Unref 的「这条草稿不要了」语义不同。
	if _, err := s.Put("s2", "a.txt", "text/plain", []byte("bye")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	removed, err := s.Delete([]string{id, "sha256:" + strings.Repeat("0", 64)})
	if err != nil {
		t.Fatalf("Delete: %v", err)
	}
	// 不存在的 id 不计入。
	if removed != 1 {
		t.Fatalf("removed = %d，want 1", removed)
	}
	if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("字节应当被删掉，得到 %v", err)
	}
	// 索引里也不能留（否则设置页还会列出它）。
	page, err := s.ListAll(0, 10, "")
	if err != nil {
		t.Fatalf("ListAll: %v", err)
	}
	if page.Total != 0 {
		t.Fatalf("索引里还有 %d 条", page.Total)
	}
}

func TestDelete空列表不做事(t *testing.T) {
	s := newTestStore(t)
	if removed, err := s.Delete(nil); err != nil || removed != 0 {
		t.Fatalf("Delete(nil) = %d, %v", removed, err)
	}
}

func TestFileLeafName消毒(t *testing.T) {
	cases := map[string]string{
		"":                 "attachment",
		".":                "attachment",
		"..":               "attachment",
		"a.txt":            "a.txt",
		"/etc/passwd":      "passwd",
		`C:\Users\x\a.txt`: "a.txt",
		"dir/sub/a.txt":    "a.txt",
		"a\x00b.txt":       "ab.txt",
		"a<b>c:d.txt":      "a_b_c_d.txt",
		"trailing.  ":      "trailing",
		"con":              "_con",
		"CON":              "_CON",
		"con.txt":          "_con.txt",
		"nul.log":          "_nul.log",
		"lpt9":             "_lpt9",
		"console":          "console",
		"图片.png":           "图片.png",
	}
	for in, want := range cases {
		if got := FileLeafName(in); got != want {
			t.Fatalf("FileLeafName(%q) = %q，want %q", in, got, want)
		}
	}
}

func TestFileLeafName按UTF8边界截断(t *testing.T) {
	// 200 个汉字 = 600 字节，必须截到 255 字节以内且不劈开汉字。
	long := strings.Repeat("中", 200)
	got := FileLeafName(long)
	if len(got) > 255 {
		t.Fatalf("长度 %d 超过 255", len(got))
	}
	if !utf8.ValidString(got) {
		t.Fatalf("截断劈开了多字节字符: %q", got)
	}
	if !strings.HasPrefix(got, "中") {
		t.Fatalf("前缀丢了: %q", got)
	}
}

func TestEnsureReadable建别名(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("hello"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	path, err := s.EnsureReadable(id, "a.txt")
	if err != nil {
		t.Fatalf("EnsureReadable: %v", err)
	}
	// 路径形状：files/<sha前2位>/<sha>/<原名>——模型能看出这是什么文件。
	if !strings.HasSuffix(path, filepath.Join("files", strings.TrimPrefix(id, "sha256:")[:2],
		strings.TrimPrefix(id, "sha256:"), "a.txt")) {
		t.Fatalf("路径形状不对: %s", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读别名: %v", err)
	}
	if string(data) != "hello" {
		t.Fatalf("别名内容 = %q", data)
	}
	// 幂等：再调一次不报错、路径不变。
	again, err := s.EnsureReadable(id, "a.txt")
	if err != nil || again != path {
		t.Fatalf("第二次 EnsureReadable = %q, %v", again, err)
	}
}

func TestEnsureReadable名字消毒(t *testing.T) {
	s := newTestStore(t)
	id, _ := s.Put("s1", "../../etc/passwd", "text/plain", []byte("x"))
	path, err := s.EnsureReadable(id, "../../etc/passwd")
	if err != nil {
		t.Fatalf("EnsureReadable: %v", err)
	}
	// 绝不能逃出附件目录。
	if !strings.HasPrefix(path, s.Root()) {
		t.Fatalf("路径逃出了根目录: %s", path)
	}
	if filepath.Base(path) != "passwd" {
		t.Fatalf("文件名没消毒: %s", filepath.Base(path))
	}
}

func TestEnsureReadable字节不存在(t *testing.T) {
	s := newTestStore(t)
	// 一个格式合法但没存过的 id。
	id := Hash([]byte("never stored"))
	if _, err := s.EnsureReadable(id, "a.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("应当报 ErrNotFound，得到 %v", err)
	}
}

func TestReadablePath不碰磁盘(t *testing.T) {
	s := newTestStore(t)
	id := Hash([]byte("x"))
	path, err := s.ReadablePath(id, "a.txt")
	if err != nil {
		t.Fatalf("ReadablePath: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadablePath 不该写盘")
	}
}

func TestDeleteOrphans只删没有引用的(t *testing.T) {
	s := newTestStore(t)
	// 草稿里还挂着的：不能删。
	kept, _ := s.Put("s1", "draft.txt", "text/plain", []byte("draft"))
	// 没有引用的：可以删。
	orphan, _ := s.Put("", "orphan.txt", "text/plain", []byte("orphan"))

	count, bytes, err := s.OrphanStats()
	if err != nil {
		t.Fatalf("OrphanStats: %v", err)
	}
	if count != 1 || bytes != 6 {
		t.Fatalf("OrphanStats = %d 份 / %d 字节，want 1 / 6", count, bytes)
	}

	removed, removedBytes, err := s.DeleteOrphans()
	if err != nil {
		t.Fatalf("DeleteOrphans: %v", err)
	}
	if removed != 1 || removedBytes != 6 {
		t.Fatalf("DeleteOrphans = %d 份 / %d 字节，want 1 / 6", removed, removedBytes)
	}
	// 草稿里那份必须还在（用户可能明天回来还想发）。
	if _, err := s.Get(kept); err != nil {
		t.Fatalf("有引用的那份被误删了: %v", err)
	}
	if _, err := s.Get(orphan); !errors.Is(err, ErrNotFound) {
		t.Fatalf("孤儿字节应当被删掉，得到 %v", err)
	}
}

func TestDeleteOrphans没有孤儿时不做事(t *testing.T) {
	s := newTestStore(t)
	if _, err := s.Put("s1", "a.txt", "text/plain", []byte("x")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if count, bytes, err := s.DeleteOrphans(); err != nil || count != 0 || bytes != 0 {
		t.Fatalf("DeleteOrphans = %d / %d / %v，want 0 / 0 / nil", count, bytes, err)
	}
}

// 删字节时必须连可读别名一起删。只删 blob 的话，别名文件还在（硬链接数从 2 变 1），
// 而索引条目已经没了——它既不在设置页里、也不在 DeleteOrphans 的判据里，成了永久
// 占空间又谁都清不掉的孤儿（踩过：发出去的文本附件）。
func TestDelete连可读别名一起删(t *testing.T) {
	s := newTestStore(t)
	id, err := s.Put("s1", "a.txt", "text/plain", []byte("hello"))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	alias, err := s.EnsureReadable(id, "a.txt")
	if err != nil {
		t.Fatalf("EnsureReadable: %v", err)
	}
	if _, err := os.Stat(alias); err != nil {
		t.Fatalf("别名应当存在: %v", err)
	}
	if _, err := s.Delete([]string{id}); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	// blob 没了。
	if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("blob 应当被删: %v", err)
	}
	// 别名也没了（整个目录删掉）。
	if _, err := os.Stat(alias); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("别名应当被删掉，得到 %v", err)
	}
	// 别名目录本身也不该留着（否则 files/ 会堆满空目录）。
	if _, err := os.Stat(filepath.Dir(alias)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("别名目录应当被删掉，得到 %v", err)
	}
}

// Pin 登记一个 `sent:` 永久引用：前端的草稿 Unref 之后，字节必须还在。
func TestPin发出去之后Unref不掉(t *testing.T) {
	s := newTestStore(t)
	data := []byte("hello")
	// 前端先以草稿键存一份（用户粘进输入框）。
	id, err := s.Put("s1", "a.txt", "text/plain", data)
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	// 发送时后端钉住（路径进了消息正文）。
	if _, err := s.Pin(id, "a.txt", "text/plain", "s1", data); err != nil {
		t.Fatalf("Pin: %v", err)
	}
	// 前端清草稿（Unref 草稿键）。
	if err := s.Unref("s1", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	// **字节必须还在**：消息里那条路径还要靠它。
	if _, err := s.Get(id); err != nil {
		t.Fatalf("字节被删了，历史对话里的路径会 404: %v", err)
	}
	// 别名也还在。
	path, err := s.ReadablePath(id, "a.txt")
	if err != nil {
		t.Fatalf("ReadablePath: %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("别名应当还在: %v", err)
	}
	// 「清理草稿附件」不能碰它（它有 sent: 引用）。
	count, _, err := s.OrphanStats()
	if err != nil {
		t.Fatalf("OrphanStats: %v", err)
	}
	if count != 0 {
		t.Fatalf("已发出的附件不该被算成孤儿，count = %d", count)
	}
}

// 用户仍然可以在设置页显式删掉已发出的附件（那是主动动作）。
func TestDelete能删已发出的附件(t *testing.T) {
	s := newTestStore(t)
	data := []byte("hello")
	id, _ := s.Put("s1", "a.txt", "text/plain", data)
	if _, err := s.Pin(id, "a.txt", "text/plain", "s1", data); err != nil {
		t.Fatalf("Pin: %v", err)
	}
	if removed, err := s.Delete([]string{id}); err != nil || removed != 1 {
		t.Fatalf("Delete = %d, %v", removed, err)
	}
	if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("显式删除应当生效: %v", err)
	}
}
