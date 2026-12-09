// Package attachstore 保存「输入框草稿里的附件字节」，让刷新页面之后还能捡回来。
//
// 为什么需要它：草稿正文一直存在浏览器 localStorage 里（见前端 lib/drafts.ts），
// 附件却只在 React state 里——刷新、APP 被杀、切回标签页都会丢。附件是 File/base64，
// 塞 localStorage 会顶满配额（10MB 的图一张就够），所以字节必须落到服务端。
//
// 与 DSH 的差别（这是本项目刻意不照抄的一处）：DSH 的 `dsh-attachment-local` 把字节
// 内容寻址存好了，但**附件清单只活在浏览器内存**（`attachmentIds` 在 SessionInputShell
// 上，后端 `stagedFiles` 是进程内 WeakMap），所以刷新之后字节还在、引用不上，等于没存。
// 这里两边都落盘：字节在本包，清单在前端 localStorage。
//
// 三条不变量：
//  1. **内容寻址**：id 就是字节的 sha256。同一张图粘贴两次只占一份，重传是幂等的。
//  2. **按会话分目录**：id 是全局摘要，但归属按 `cwd` 记（见 Index），删一条对话只清
//     它自己那份引用；字节本身在最后一个引用消失后才删。
//  3. **会过期**：草稿是临时状态，没人引用的字节留 N 天后自动清掉（见 Sweep）。
//     不做这一步，一年下来数据目录里会躺满别人随手粘贴过的截图。
package attachstore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// ErrNotFound 表示这份字节不存在（从没传过，或已经被回收）。
var ErrNotFound = errors.New("attachstore: 附件不存在")

// ErrTooLarge 表示单份附件超过上限。
var ErrTooLarge = errors.New("attachstore: 附件超过单份上限")

// 单份附件的上限。
//
// 与前端 `attachmentLimit` 同一组数字（图片 5MB / PDF 8MB / 文本 1MB），这里取
// 最大那一档当总闸：具体的类型判定已经在前端与 `decodeAttachments` 各做过一次，
// 本包只负责「别让人往磁盘上塞一个 2GB 的东西」。留一点余量给 base64 解码后的边界。
const MaxBytes = 16 << 20

// 索引文件里一条记录：谁引用过这份字节、什么时候最后一次被写。
type indexEntry struct {
	// Size 是字节数，用于容量统计与 GC（不 Stat 一遍磁盘）。
	Size int64 `json:"size"`
	// Name / MediaType 是最近一次上传时的显示名与媒体类型。
	//
	// 存它是因为「刷新之后要把附件画回输入框」需要名字与类型：字节是内容寻址的，
	// 同一条字节可能被不同的名字引用过（`a.png` 与 `截图.png`），界面上应该显示
	// 用户当时那个名字。
	Name      string `json:"name,omitempty"`
	MediaType string `json:"media_type,omitempty"`
	// Refs 是引用它的草稿键（前端 `draftKeyFor` 的值：会话 id 或 `ws:<目录>`）。
	//
	// 用集合而不是计数：同一条草稿反复保存同一份附件不能把引用数越加越多，
	// 而「两个对话都引用了同一张图」必须两边都记着，删掉一个不能把字节带走。
	Refs map[string]bool `json:"refs,omitempty"`
	// At 是最后一次被引用的时间（unix ms），Sweep 按它判过期。
	At int64 `json:"at"`
}

const indexVersion = 1

type indexFile struct {
	Version int                   `json:"version"`
	Entries map[string]indexEntry `json:"entries"`
}

// Store 是附件字节的内容寻址存储。
//
// 目录结构：`<root>/blobs/<sha 前两位>/<sha>`。分两层是为了单目录文件数不至于
// 上万（NAS 上 ext4/btrfs 在大目录里 lookup 会变慢，也不利于 rsync）。
type Store struct {
	root  string
	index string
	mu    sync.Mutex
	// ttl 是「没人引用之后还能留多久」。0 表示不做过期清理。
	ttl time.Duration
	// now 可注入，测试用。
	now func() time.Time
}

// New 建一个存储，数据落在 dir 下（通常是 `<CCWEB_DATA_DIR>/attachments`）。
//
// 目录不存在时会在第一次写入时创建：**不在构造期写盘**，这样「数据目录只读」的
// 部署也能正常启动，只是草稿附件存不下来（接口会如实报错，不静默吞）。
func New(dir string, ttl time.Duration) *Store {
	return &Store{
		root:  dir,
		index: filepath.Join(dir, "index.json"),
		ttl:   ttl,
		now:   time.Now,
	}
}

// Hash 返回字节的内容地址（`sha256:<hex>`），与磁盘上的对象名一致。
func Hash(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// objectPath 把内容地址映射成磁盘路径。
func (s *Store) objectPath(id string) (string, error) {
	hexPart, ok := strings.CutPrefix(id, "sha256:")
	if !ok || len(hexPart) != 64 {
		return "", fmt.Errorf("attachstore: 非法的附件 id %q", id)
	}
	for _, c := range hexPart {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return "", fmt.Errorf("attachstore: 非法的附件 id %q", id)
		}
	}
	return filepath.Join(s.root, "blobs", hexPart[:2], hexPart), nil
}

// Put 保存一份字节并登记一次引用，返回内容地址。
//
// `key` 是草稿键（会话 id / `ws:<目录>`）。同一份字节重复 Put 是幂等的：字节只写
// 一次（已经存在就跳过），引用集合里加上这个 key。
func (s *Store) Put(key, name, mediaType string, data []byte) (string, error) {
	if len(data) == 0 {
		return "", errors.New("attachstore: 附件为空")
	}
	if len(data) > MaxBytes {
		return "", ErrTooLarge
	}
	id := Hash(data)
	path, err := s.objectPath(id)
	if err != nil {
		return "", err
	}
	// 先写字节再记索引：中途崩掉时最多留下一份没人引用的字节（Sweep 会清掉），
	// 反过来则会出现「索引说有、磁盘上没有」的取不回状态。
	if err := s.writeBlob(path, data); err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return "", err
	}
	entry := idx.Entries[id]
	entry.Size = int64(len(data))
	if name != "" {
		entry.Name = name
	}
	if mediaType != "" {
		entry.MediaType = mediaType
	}
	if entry.Refs == nil {
		entry.Refs = map[string]bool{}
	}
	if key != "" {
		entry.Refs[key] = true
	}
	entry.At = s.now().UnixMilli()
	idx.Entries[id] = entry
	if err := s.saveLocked(idx); err != nil {
		return "", err
	}
	return id, nil
}

// writeBlob 把字节落到内容地址上；已经存在就跳过（内容寻址，内容一定相同）。
func (s *Store) writeBlob(path string, data []byte) error {
	if _, err := os.Stat(path); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("attachstore: 检查 %s: %w", path, err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("attachstore: 建目录 %s: %w", filepath.Dir(path), err)
	}
	// 权限 0600：这些是用户的截图与文档，同机其他用户不该读到。
	if err := atomicfile.Write(path, data, atomicfile.Options{Perm: 0o600}); err != nil {
		return fmt.Errorf("attachstore: 写入 %s: %w", path, err)
	}
	return nil
}

// Get 读回一份字节。
//
// **不校验引用**：只要字节还在就返回。引用是「谁该负责清理」的账，不是读权限——
// 草稿键会因为新建会话从 `ws:<目录>` 变成会话 id（见前端 moveDraft），中途两个键
// 都可能来读同一份字节。
func (s *Store) Get(id string) ([]byte, error) {
	path, err := s.objectPath(id)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("attachstore: 读取 %s: %w", path, err)
	}
	return data, nil
}

// Meta 是一份附件在界面上的样子。
type Meta struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Size      int64  `json:"size"`
}

// List 返回某个草稿键引用着的全部附件，按 id 排序（顺序稳定，界面不会每次刷新换顺序）。
//
// 前端的草稿清单里记着顺序，这里只提供「有哪些」——顺序以清单为准。
func (s *Store) List(key string) ([]Meta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	out := make([]Meta, 0, len(idx.Entries))
	for id, entry := range idx.Entries {
		if !entry.Refs[key] {
			continue
		}
		out = append(out, Meta{ID: id, Name: entry.Name, MediaType: entry.MediaType, Size: entry.Size})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// Unref 去掉一份字节对一个草稿键的引用；没有别的引用时就地把字节删掉。
//
// 用在「用户从输入框里删掉这个附件」与「草稿被丢掉」两条路径上。字节还在别的
// 草稿里被引用时保留——内容寻址意味着同一份字节可能被多条草稿共享。
func (s *Store) Unref(key, id string) error {
	if key == "" || id == "" {
		return nil
	}
	var orphan bool
	err := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		idx, err := s.loadLocked()
		if err != nil {
			return err
		}
		entry, ok := idx.Entries[id]
		if !ok || !entry.Refs[key] {
			return nil
		}
		delete(entry.Refs, key)
		if len(entry.Refs) > 0 {
			idx.Entries[id] = entry
			return s.saveLocked(idx)
		}
		// 最后一个引用消失：索引与字节一起删。先删索引再删字节——反过来时崩在中间
		// 会留下「索引有、磁盘无」，取回路径就会报 ErrNotFound 而不是走 GC。
		delete(idx.Entries, id)
		orphan = true
		return s.saveLocked(idx)
	}()
	if err != nil || !orphan {
		return err
	}
	// 删字节是 I/O，放到锁外（见 DropKey 的说明）。
	s.removeObjects([]string{id})
	return nil
}

// Rebind 把一份字节的引用从一个草稿键搬到另一个（新建会话时 `ws:<目录>` → 会话 id）。
//
// 目标键已有引用时只去掉源键，不做别的：两个键指向同一份字节本来就是合法状态。
func (s *Store) Rebind(from, to string) error {
	if from == "" || to == "" || from == to {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return err
	}
	changed := false
	for id, entry := range idx.Entries {
		if !entry.Refs[from] {
			continue
		}
		delete(entry.Refs, from)
		if entry.Refs == nil {
			entry.Refs = map[string]bool{}
		}
		entry.Refs[to] = true
		idx.Entries[id] = entry
		changed = true
	}
	if !changed {
		return nil
	}
	return s.saveLocked(idx)
}

// DropKey 丢掉某个草稿键的全部引用（删对话时用）。
//
// 索引先在锁内改完并落盘，**再**在锁外删字节：`os.Remove` 是 I/O，按 backend/AGENTS
// 第 2 节的约定不能持锁做（删几十份截图时会把并发的 Put 全堵在后面）。
func (s *Store) DropKey(key string) error {
	if key == "" {
		return nil
	}
	var orphans []string
	err := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		idx, err := s.loadLocked()
		if err != nil {
			return err
		}
		changed := false
		for id, entry := range idx.Entries {
			if !entry.Refs[key] {
				continue
			}
			delete(entry.Refs, key)
			changed = true
			if len(entry.Refs) == 0 {
				delete(idx.Entries, id)
				orphans = append(orphans, id)
				continue
			}
			idx.Entries[id] = entry
		}
		if !changed {
			return nil
		}
		return s.saveLocked(idx)
	}()
	if err != nil {
		return err
	}
	s.removeObjects(orphans)
	return nil
}

// removeObjects 删掉一批已经没有引用的字节文件（调用方必须**不持锁**）。
//
// 删失败只忽略：索引里已经没有它们了，下次 Sweep 也看不到——留下的是几个没人引用的
// 孤儿文件，比「因为删不掉而让整个接口报错」轻得多（用户已经点过删除了）。
func (s *Store) removeObjects(ids []string) {
	for _, id := range ids {
		if path, err := s.objectPath(id); err == nil {
			_ = os.Remove(path)
		}
	}
}

// Sweep 清掉「没有任何引用、且最后一次被引用已经超过 ttl」的字节，返回清掉的份数。
//
// 为什么要 ttl 而不只看引用：草稿清单在浏览器里，用户在 A 设备上粘了一张图却再也
// 不回来（清了浏览器数据、换了设备），这条引用就永远没人来 Unref。没有这一步，
// 数据目录只增不减。
func (s *Store) Sweep() (int, error) {
	if s.ttl <= 0 {
		return 0, nil
	}
	cutoff := s.now().Add(-s.ttl).UnixMilli()
	var orphans []string
	err := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		idx, err := s.loadLocked()
		if err != nil {
			return err
		}
		for id, entry := range idx.Entries {
			if len(entry.Refs) > 0 {
				continue
			}
			// `At == 0` 是「不知道什么时候写的」（老索引 / 手写坏了）：**不能**当成
			// 「1970 年写的」立刻删掉。宁可让它多留一轮，也不要因为少一个字段就把
			// 用户还想要的字节清空。
			if entry.At == 0 || entry.At > cutoff {
				continue
			}
			delete(idx.Entries, id)
			orphans = append(orphans, id)
		}
		if len(orphans) == 0 {
			return nil
		}
		return s.saveLocked(idx)
	}()
	if err != nil {
		return 0, err
	}
	// 删字节放到锁外（见 DropKey 的说明）。
	s.removeObjects(orphans)
	// 索引外的孤儿字节：索引损坏过、或历史上某次 removeObjects 与 Put 撞在
	// 一起（内容寻址的 ABA）都会留下「磁盘有、索引没有」的 blob。只按 idx.Entries
	// 遍历的回收**永远看不到它们**，于是它们会永久占着数据目录。
	//
	// 只删超过 ttl 的：刚写进 blob、索引还没落盘的那一份必须留住，否则
	// 「上传成功但刷新就没了」。
	orphanCount := s.sweepOrphanObjects(cutoff)
	return len(orphans) + orphanCount, nil
}

// sweepOrphanObjects 删掉「磁盘上有、索引里没有」且修改时间早于 cutoff 的 blob。
//
// 为什么要这一步：`Sweep` 的主体只遍历 `idx.Entries`，索引里没有条目的字节不在
// 清理范围内。索引损坏（loadLocked 返回空表）之后全部历史字节都会落进这一类——
// 只有目录扫描能把它们捞回来。这也让 `loadLocked` 那句「会被 Sweep 清掉」终于成立。
//
// 目录结构是 `<root>/blobs/<sha前两位>/<sha>`（见 objectPath），所以要两层遍历；
// 文件名就是 64 位小写 hex，不带扩展名。
//
// 按**修改时间**判而不是索引里的 At：这类字节没有索引条目，没有别的时刻可用。
func (s *Store) sweepOrphanObjects(cutoff int64) int {
	// 先拍一份「索引里有哪些 id」，避免在扫描期间反复取锁。
	s.mu.Lock()
	idx, err := s.loadLocked()
	if err != nil {
		s.mu.Unlock()
		return 0
	}
	known := make(map[string]struct{}, len(idx.Entries))
	for id := range idx.Entries {
		// 索引里的 id 是 `sha256:<hex>`，磁盘上是裸 hex。
		if hexPart, ok := strings.CutPrefix(id, "sha256:"); ok {
			known[hexPart] = struct{}{}
		}
	}
	s.mu.Unlock()

	blobs := filepath.Join(s.root, "blobs")
	shards, err := os.ReadDir(blobs)
	if err != nil {
		return 0
	}
	removed := 0
	for _, shard := range shards {
		if !shard.IsDir() {
			continue
		}
		dir := filepath.Join(blobs, shard.Name())
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			// 只认规范的 64 位小写 hex：别的东西（临时文件、手工放进来的）不碰。
			if len(name) != 64 || !isLowerHex(name) {
				continue
			}
			if _, ok := known[name]; ok {
				continue
			}
			info, err := e.Info()
			if err != nil {
				continue
			}
			// 刚写进 blob、索引还没落盘的那一份必须留住，否则「上传成功但刷新就没了」。
			if info.ModTime().UnixMilli() > cutoff {
				continue
			}
			if err := os.Remove(filepath.Join(dir, name)); err == nil {
				removed++
			}
		}
	}
	return removed
}

// isLowerHex 判断字符串是否全为小写十六进制字符（与 objectPath 的校验同一口径）。
func isLowerHex(s string) bool {
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// Stats 返回当前占用（份数与总字节），给「设置 → 数据」这类界面用。
func (s *Store) Stats() (count int, bytes int64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return 0, 0, err
	}
	for _, entry := range idx.Entries {
		bytes += entry.Size
	}
	return len(idx.Entries), bytes, nil
}

// loadLocked 读索引；文件不存在时返回空表。调用方必须持锁。
func (s *Store) loadLocked() (*indexFile, error) {
	idx := &indexFile{Version: indexVersion, Entries: map[string]indexEntry{}}
	data, err := os.ReadFile(s.index)
	if errors.Is(err, os.ErrNotExist) {
		return idx, nil
	}
	if err != nil {
		return nil, fmt.Errorf("attachstore: 读取索引 %s: %w", s.index, err)
	}
	if len(data) == 0 {
		return idx, nil
	}
	if err := json.Unmarshal(data, idx); err != nil {
		// 索引坏了仍让功能继续（返回空表而不是错误，因为「读不出索引」比「没有附件」
		// 更糟），但**必须先把坏文件留档**：
		//
		// 曾经只返回空表就完事，后果是下一次 Put 的 saveLocked 用「只有这一条」的索引
		// 原子覆盖，**所有历史附件的 Refs 一起消失**——用户看到「昨天贴的图全没了」。
		// 留一份 `.corrupt` 至少让数据可人工找回，也给排查留了实物。
		//
		// 原来的注释还写着「字节会被 Sweep 按过期清掉」，那是错的：Sweep 只遍历
		// idx.Entries，索引里没有的条目永远不在清理范围内。孤儿字节现在由
		// `sweepOrphanObjects` 按目录扫描兜底（见 Sweep）。
		s.quarantineIndexLocked()
		return &indexFile{Version: indexVersion, Entries: map[string]indexEntry{}}, nil
	}
	if idx.Entries == nil {
		idx.Entries = map[string]indexEntry{}
	}
	return idx, nil
}

// quarantineIndexLocked 把解析失败的索引改名留档，避免下一次写盘把它覆盖掉。
//
// 改名而不是拷贝：索引随后会被 saveLocked 用新内容重写，留副本占双份空间没有意义。
// 失败不影响调用方（本包不持 logger，只能尽力而为）。
func (s *Store) quarantineIndexLocked() {
	dst := s.index + ".corrupt"
	// 已经有旧的留档就不再覆盖它：那可能是上一次损坏时更完整的一份。
	if _, err := os.Stat(dst); err == nil {
		dst = fmt.Sprintf("%s.corrupt.%d", s.index, s.now().UnixMilli())
	}
	_ = os.Rename(s.index, dst)
}

// saveLocked 原子写索引。调用方必须持锁。
func (s *Store) saveLocked(idx *indexFile) error {
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return fmt.Errorf("attachstore: 建目录 %s: %w", s.root, err)
	}
	idx.Version = indexVersion
	// 索引里有用户的文件名，权限跟字节一样收在 0600。
	if err := atomicfile.WriteJSON(s.index, idx, atomicfile.Options{Perm: 0o600}); err != nil {
		return fmt.Errorf("attachstore: 写入索引 %s: %w", s.index, err)
	}
	return nil
}
