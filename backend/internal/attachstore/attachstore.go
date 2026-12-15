// Package attachstore 保存「输入框里挂着的附件字节」，让刷新页面之后还能捡回来。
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
//  2. **按草稿键记引用**：id 是全局摘要，引用集合记「哪条草稿在用它」；删一条对话只清
//     它自己那份引用，字节本身在最后一个引用消失后才删。
//  3. **不自动过期**（见下面「为什么取消了 TTL」）。
//
// # 为什么取消了 TTL
//
// 这里曾经有一份 30 天 TTL + 后台 Sweep：没人引用的字节 30 天后自动删。取消它的原因是
// **附件从「草稿临时状态」变成了「模型要 Read 的文件」**（对齐 DSH：上传落进统一目录，
// 消息里给路径，模型自己去读）。
//
// 一旦附件进了消息正文，它就与转录同寿：转录是永久保留的，附件 30 天后消失会留下
// 一条指向不存在路径的指令——用户翻到三个月前的对话，模型读文件报 ENOENT，而界面上
// 什么都看不出来。**「转录永久、附件有时限」这个组合本身就是错的**，只能二选一。
//
// 选「不自动删」还有一个理由：DSH 也不删（`dsh-attachment-local` 的 Config 里没有任何
// 保留期选项，全包只有两处 unlink，都是写入失败时的回滚）。它靠的是「用户自己管
// 数据目录」。这里补一个界面来管：设置 → 附件，列出全部字节，支持单个/批量删除。
//
// 代价说清楚：**磁盘只增不减**，除非用户去设置里删。所以列表必须给出总占用，
// 让人能判断该不该清。
package attachstore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"ccweb/backend/internal/atomicfile"
)

// ErrNotFound 表示这份字节不存在（从没传过，或已经被回收）。
var ErrNotFound = errors.New("attachstore: 附件不存在")

// **没有单份大小上限**（对齐 dsh：`saveFile` / `saveFileStream` 的契约是
// 「any byte content and length is accepted」）。字节只受磁盘空间限制——不设人为
// 阈值，否则又回到「上传通道对齐了 dsh、限制只是挪了个地方」。

// 流式写入时每块的大小。
const streamChunkBytes = 1 << 20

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
	// At 是最后一次被引用的时间（unix ms）。
	//
	// 它不再是「过期判定」（TTL 已取消，见包注释），而是**设置页的「上传时间」**。
	// 同一份字节被重新引用时会刷新——内容寻址意味着重传是幂等的，用户感知上
	// 「我刚传的这份」就该显示成刚刚，而不是几个月前第一次传它的时间。
	At int64 `json:"at"`
	// Created 是第一次落盘的时间（unix ms），**永不刷新**。
	//
	// 与 `At` 分开是因为设置页要按「什么时候进来的」排序与显示；只有 `At` 的话，
	// 一份三个月前传的字节只要今天被某条草稿重新引用一次，就会跳到列表最前面，
	// 用户找不着它。老索引里没有这个字段（0），读取时回落 `At`。
	Created int64 `json:"created,omitempty"`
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
	// ttl 曾是「没人引用之后还能留多久」，0 表示不清理。
	//
	// **现在恒为 0**（见包注释「为什么取消了 TTL」）。字段保留是因为 `Sweep` 与
	// `New` 的签名还在被测试与 cmd 用，删掉要动一大圈；语义不变——0 就是不清理。
	ttl time.Duration
	// now 可注入，测试用。
	now func() time.Time
}

// New 建一个存储，数据落在 dir 下（通常是 `<CCWEB_DATA_DIR>/attachments`）。
//
// 目录不存在时会在第一次写入时创建：**不在构造期写盘**，这样「数据目录只读」的
// 部署也能正常启动，只是附件存不下来（接口会如实报错，不静默吞）。
//
// ttl 传 0 表示不做过期清理，**现在调用方一律传 0**（见包注释）。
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
	hexPart, err := s.hexOf(id)
	if err != nil {
		return "", err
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
	id := Hash(data)
	path, err := s.objectPath(id)
	if err != nil {
		return "", err
	}
	// 先写字节再记索引：中途崩掉时最多留下一份没人引用的字节（不会自动清，
	// 会在设置 → 附件里显示出来，由用户删），
	// 反过来则会出现「索引说有、磁盘上没有」的取不回状态。
	if err := s.writeBlob(path, data); err != nil {
		return "", err
	}
	if err := s.commitEntry(id, key, name, mediaType, int64(len(data))); err != nil {
		return "", err
	}
	return id, nil
}

// commitEntry 把一份已落盘的字节登记进索引（引用 + 元数据）。不持锁调用。
func (s *Store) commitEntry(id, key, name, mediaType string, size int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return err
	}
	entry := idx.Entries[id]
	entry.Size = size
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
	now := s.now().UnixMilli()
	entry.At = now
	// 第一次落盘才写 Created：重传同一份字节（内容寻址，幂等）不该把它改成「刚刚」，
	// 否则设置页按「什么时候进来的」排序就永远只在最近几份里打转。
	if entry.Created == 0 {
		entry.Created = now
	}
	idx.Entries[id] = entry
	return s.saveLocked(idx)
}

// PutStream 同 Put，但从 r 流式读入，**不把整份字节留在内存里**。
//
// 对齐 dsh 的 `saveFileStream`（通用文件没有大小上限，几 GB 的压缩包也得传得上去）。
// 做法：先把流写成同目录临时文件并同时算 sha256，得到摘要之后才决定内容寻址路径并
// rename 过去（同一文件系统内 rename 是原子的）。已存在就删掉临时文件（幂等）。
//
// 中途任何失败（含读流出错）都清掉临时文件，不留半截。
// @param key - 草稿键（会话 id / `ws:<目录>`），可为空。
// @param name - 显示名（调用方应已消毒，这里仍会过 FileLeafName）。
// @param mediaType - 声明类型，仅作索引元数据。
// @param r - 精确字节的来源；读多少就存多少。
// @returns 内容地址与落盘字节数。
func (s *Store) PutStream(key, name, mediaType string, r io.Reader) (string, int64, error) {
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return "", 0, fmt.Errorf("attachstore: 建目录 %s: %w", s.root, err)
	}
	tmp, err := os.CreateTemp(s.root, ".upload-*")
	if err != nil {
		return "", 0, fmt.Errorf("attachstore: 建临时文件: %w", err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()

	hash := sha256.New()
	buf := make([]byte, streamChunkBytes)
	var size int64
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			size += int64(n)
			if _, err := hash.Write(buf[:n]); err != nil {
				_ = tmp.Close()
				return "", 0, fmt.Errorf("attachstore: 计算摘要: %w", err)
			}
			if _, err := tmp.Write(buf[:n]); err != nil {
				_ = tmp.Close()
				return "", 0, fmt.Errorf("attachstore: 写临时文件: %w", err)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			_ = tmp.Close()
			return "", 0, fmt.Errorf("attachstore: 读上传流: %w", readErr)
		}
	}
	if size == 0 {
		_ = tmp.Close()
		return "", 0, errors.New("attachstore: 附件为空")
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", 0, fmt.Errorf("attachstore: 落盘临时文件: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return "", 0, fmt.Errorf("attachstore: 关闭临时文件: %w", err)
	}
	id := "sha256:" + hex.EncodeToString(hash.Sum(nil))
	path, err := s.objectPath(id)
	if err != nil {
		return "", 0, err
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return "", 0, fmt.Errorf("attachstore: 建目录 %s: %w", filepath.Dir(path), err)
		}
		if err := os.Chmod(tmpName, 0o600); err != nil {
			return "", 0, fmt.Errorf("attachstore: 设置权限: %w", err)
		}
		if err := os.Rename(tmpName, path); err != nil {
			return "", 0, fmt.Errorf("attachstore: 落盘 %s: %w", path, err)
		}
		if err := atomicfile.SyncDir(filepath.Dir(path)); err != nil && !errors.Is(err, atomicfile.ErrDirSync) {
			return "", 0, err
		}
	}
	if err := s.commitEntry(id, key, name, mediaType, size); err != nil {
		return "", 0, err
	}
	return id, size, nil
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

// FileLeafName 把一个用户给的显示名消毒成**可以安全落盘的文件名**。
//
// 模型拿到的路径里会带这个名字，而它直接来自浏览器（`File.name`）——可能是
// 一条完整路径、可能含 `../`、可能含控制字符。所以：
//   - 只取最后一段（两种分隔符都要切：POSIX 上 `\` 是普通字符，`filepath.Base`
//     会把 Windows 客户端的完整路径原样留下来）；
//   - 去掉控制字符，Windows 不接受的那些字符换成 `_`；
//   - 掐掉结尾的 `.` 与空格（Windows 会静默丢弃，导致路径与实际文件对不上）；
//   - 避开 Windows 设备名（`con` / `nul` / `com1`…），加下划线前缀；
//   - 截到 255 字节（**按 UTF-8 边界截**，别把一个汉字劈成两半）。
//
// 空名 / `.` / `..` 一律回落 `attachment`。
func FileLeafName(value string) string {
	if value == "" {
		return "attachment"
	}
	leaf := value
	if i := strings.LastIndexAny(leaf, "/\\"); i >= 0 {
		leaf = leaf[i+1:]
	}
	var b strings.Builder
	for _, r := range leaf {
		switch {
		case r < 0x20 || r == 0x7f:
			// 控制字符直接丢掉（不是换成 `_`：它们本来就不可见，留个占位更怪）。
		case strings.ContainsRune(`<>:"|?*`, r):
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	clean := strings.TrimRight(b.String(), ". ")
	// 255 字节上限（ext4 的 NAME_MAX），按 UTF-8 边界截断。
	if len(clean) > 255 {
		cut := 255
		for cut > 0 && !utf8.RuneStart(clean[cut]) {
			cut--
		}
		clean = strings.TrimRight(clean[:cut], ". ")
	}
	switch strings.ToLower(clean) {
	case "", ".", "..":
		return "attachment"
	}
	// Windows 设备名：`CON` / `PRN` / `AUX` / `NUL` / `COM1-9` / `LPT1-9`，
	// 扩展名不影响（`con.txt` 也是设备名）。
	stem := clean
	if i := strings.IndexByte(stem, '.'); i >= 0 {
		stem = stem[:i]
	}
	if winDeviceName.MatchString(strings.ToLower(stem)) {
		return "_" + clean
	}
	return clean
}

// winDeviceName 匹配 Windows 保留设备名。
var winDeviceName = regexp.MustCompile(`^(con|prn|aux|nul|com[1-9]|lpt[1-9])$`)

// ReadablePath 返回一份附件的**人类可读落盘路径**：`files/<sha前2位>/<sha>/<原文件名>`。
//
// 为什么不能直接把 blob 路径给模型：blob 的文件名是裸 sha256（`blobs/ab/abcd…`），
// 模型拿到之后无法判断这是什么文件，也无法在 `Read` 之外做任何有意义的事（比如
// `file` 命令、按扩展名选工具）。dsh 的做法是同一个 digest 下挂一层真名
// （`file-objects/<sha>` + `files/<sha>/<name>` 硬链接），这里照抄这个形状。
//
// 它是**只读别名**：字节仍在 blob 里，这里只是硬链接。硬链接不额外占空间，且
// 删掉别名不影响 blob（反之亦然）。
func (s *Store) ReadablePath(id, name string) (string, error) {
	dir, err := s.readableDir(id)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, FileLeafName(name)), nil
}

// EnsureReadable 确保可读别名存在，返回它的路径。
//
// 幂等：已经存在就直接返回（内容寻址，同一个 digest 的内容一定相同，不需要校验）。
// 别名建不出来时返回错误——调用方（发送消息那条路）要据此决定「这次还是内联吧」，
// 而不是给模型一个读不到的路径。
func (s *Store) EnsureReadable(id, name string) (string, error) {
	blob, err := s.objectPath(id)
	if err != nil {
		return "", err
	}
	alias, err := s.ReadablePath(id, name)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(alias); err == nil {
		return alias, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("attachstore: 检查别名 %s: %w", alias, err)
	}
	// blob 不在说明这份字节没存过：不能凭空造一个指向不存在文件的别名。
	if _, err := os.Stat(blob); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("attachstore: 检查 %s: %w", blob, err)
	}
	if err := os.MkdirAll(filepath.Dir(alias), 0o700); err != nil {
		return "", fmt.Errorf("attachstore: 建目录 %s: %w", filepath.Dir(alias), err)
	}
	// 硬链接而不是复制：字节只有一份，别名只是个名字。跨文件系统时 link 会失败
	// （同 root 下不会），那时退回复制——正确性优先于省空间。
	if err := os.Link(blob, alias); err != nil {
		if copyErr := copyFile(blob, alias); copyErr != nil {
			return "", fmt.Errorf("attachstore: 建别名 %s: %w", alias, err)
		}
	}
	return alias, nil
}

// copyFile 在 link 不可用时复制一份（见 EnsureReadable）。
func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return atomicfile.Write(dst, data, atomicfile.Options{Perm: 0o600})
}

// hexOf 校验并取出内容地址里的 hex 部分。
func (s *Store) hexOf(id string) (string, error) {
	hexPart, ok := strings.CutPrefix(id, "sha256:")
	if !ok || len(hexPart) != 64 {
		return "", fmt.Errorf("attachstore: 非法的附件 id %q", id)
	}
	for _, c := range hexPart {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return "", fmt.Errorf("attachstore: 非法的附件 id %q", id)
		}
	}
	return hexPart, nil
}

// Root 返回附件目录的根（装配层要用它拼 `--add-dir`）。
func (s *Store) Root() string {
	return s.root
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

// Adopt 把一份已经上传落盘的字节登记到某个草稿键，并更新显示名与类型。
//
// 字节在这之前必须已由 `PutStream` 或 `Put` 落盘（上传路由做的）。上传可能早于
// 草稿键，也可能先传完再改名字，所以登记与上传拆成两步：`Adopt` 只动索引。
// 索引里没有这份字节就报 ErrNotFound（ID 是内容地址，谁都可以算出来，但**没存过**
// 的字节不能被「登记」出一条索引条目——那会造出「索引有、磁盘无」的坏记录）。
func (s *Store) Adopt(id, key, name, mediaType string) (Meta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.hexOf(id); err != nil {
		return Meta{}, err
	}
	idx, err := s.loadLocked()
	if err != nil {
		return Meta{}, err
	}
	entry, ok := idx.Entries[id]
	if !ok {
		return Meta{}, ErrNotFound
	}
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
	if entry.Created == 0 {
		entry.Created = entry.At
	}
	idx.Entries[id] = entry
	if err := s.saveLocked(idx); err != nil {
		return Meta{}, err
	}
	return metaOf(id, entry), nil
}

// Meta 是一份附件在界面上的样子。
type Meta struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Size      int64  `json:"size"`
	// Created / At 是 unix ms：`Created` 第一次落盘的时间（列表按它倒序），
	// `At` 最后一次被引用的时间。老索引里 `Created` 可能为 0，读取时回落 `At`。
	Created int64 `json:"created"`
	At      int64 `json:"at"`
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
		out = append(out, metaOf(id, entry))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// metaOf 把索引条目转成界面用的 Meta；`Created` 缺失时回落 `At`（老索引）。
func metaOf(id string, entry indexEntry) Meta {
	created := entry.Created
	if created == 0 {
		created = entry.At
	}
	return Meta{
		ID:        id,
		Name:      entry.Name,
		MediaType: entry.MediaType,
		Size:      entry.Size,
		Created:   created,
		At:        entry.At,
	}
}

// Page 是一页附件列表。
type Page struct {
	Items []Meta `json:"items"`
	// Total 是过滤后的总条数（不是这一页的条数），分页控件按它算页数。
	Total int `json:"total"`
	// Offset / Limit 回显请求用的那一组，前端据此判断「是不是最后一页」。
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
	// TotalBytes / TotalCount 是**全部**附件的占用（不受过滤影响），
	// 让设置页能显示「这个目录一共多大」——不自动清理之后，这是唯一的占用提示。
	TotalBytes int64 `json:"total_bytes"`
	TotalCount int   `json:"total_count"`
}

// ListAll 返回全部附件的分页视图（设置 → 附件用）。
//
// 与 `List(key)` 的区别：那个按草稿键过滤，这个列全部字节。排序是
// **Created 倒序**（最新传的在前），`Created` 相同（同一毫秒内批量上传）时按 id
// 兜底，保证翻页不会因为排序不稳定而漏掉或重复某一条。
//
// `query` 非空时按文件名做大小写不敏感的包含匹配——附件多了之后不给人搜索框，
// 找一个三个月前的 `manifest` 只能一页页翻。
func (s *Store) ListAll(offset, limit int, query string) (Page, error) {
	if limit <= 0 {
		limit = 50
	}
	// 上限防止一次请求把几万条全塞进 JSON（NAS 上的附件目录迟早会到这个量级）。
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	s.mu.Lock()
	idx, err := s.loadLocked()
	if err != nil {
		s.mu.Unlock()
		return Page{}, err
	}
	all := make([]Meta, 0, len(idx.Entries))
	var totalBytes int64
	for id, entry := range idx.Entries {
		totalBytes += entry.Size
		all = append(all, metaOf(id, entry))
	}
	totalCount := len(all)
	s.mu.Unlock()

	needle := strings.ToLower(strings.TrimSpace(query))
	if needle != "" {
		filtered := all[:0]
		for _, m := range all {
			if strings.Contains(strings.ToLower(m.Name), needle) {
				filtered = append(filtered, m)
			}
		}
		all = filtered
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].Created != all[j].Created {
			return all[i].Created > all[j].Created
		}
		return all[i].ID < all[j].ID
	})
	total := len(all)
	// 越界的 offset 回空页而不是报错：用户可能在别的标签页删了几条，页码就跳过了。
	if offset >= total {
		offset = 0
	}
	end := offset + limit
	if end > total {
		end = total
	}
	items := all[offset:end]
	return Page{
		Items:      items,
		Total:      total,
		Offset:     offset,
		Limit:      limit,
		TotalBytes: totalBytes,
		TotalCount: totalCount,
	}, nil
}

// Delete 直接删掉一批附件的字节，不管还有谁引用着。
//
// **这是设置页的「删除」，语义与 `Unref` 完全不同**：`Unref` 是「这条草稿不要了」，
// 别的草稿还引用就留着；`Delete` 是「这份字节我不要了」，删完所有引用它的草稿都
// 取不回来（前端下一次 `GET /api/attachments` 会 404，草稿清单里那条被剔掉）。
//
// 这是用户主动动作，不需要额外确认机制（界面上有二次确认）；返回真正删掉的条数，
// 让界面能如实报「删了 3 份」（其中不存在的 id 不计入）。
func (s *Store) Delete(ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	var removed []string
	err := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		idx, err := s.loadLocked()
		if err != nil {
			return err
		}
		for _, id := range ids {
			if _, ok := idx.Entries[id]; !ok {
				continue
			}
			delete(idx.Entries, id)
			removed = append(removed, id)
		}
		if len(removed) == 0 {
			return nil
		}
		return s.saveLocked(idx)
	}()
	if err != nil {
		return 0, err
	}
	// 删字节在锁外（见 DropKey 的说明：os.Remove 是 I/O，不能持锁做）。
	s.removeObjects(removed)
	return len(removed), nil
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
// **`files/` 里的可读别名也要一起删**。踩过：只删 blob 时，别名文件还在（硬链接数
// 从 2 变 1），而索引条目已经没了——于是它既不在设置页里、也不在 `DeleteOrphans`
// 的判据里，成了永久占空间又谁都清不掉的孤儿。
//
// 别名可能不止一个名字（同一份字节被不同文件名引用过，比如 `manifest` 与
// `a.txt` 内容相同），所以按 `<root>/files/<前2位>/<sha>/` 整个目录删。
//
// 删失败只忽略：索引里已经没有它们了——留下的是几个没人引用的孤儿文件，
// 比「因为删不掉而让整个接口报错」轻得多（用户已经点过删除了）。
func (s *Store) removeObjects(ids []string) {
	for _, id := range ids {
		if path, err := s.objectPath(id); err == nil {
			_ = os.Remove(path)
		}
		// 可读别名整个目录删（见上面的说明）。
		if dir, err := s.readableDir(id); err == nil {
			_ = os.RemoveAll(dir)
		}
	}
}

// readableDir 返回一份字节的可读别名目录：`<root>/files/<前2位>/<sha>`。
func (s *Store) readableDir(id string) (string, error) {
	hexPart, err := s.hexOf(id)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.root, "files", hexPart[:2], hexPart), nil
}

// Sweep 清掉「没有任何引用、且最后一次被引用已经超过 ttl」的字节，返回清掉的份数。
//
// **生产路径不再调用它**（ttl 传 0 时它直接返回 0）：附件不再自动过期，清理交给
// 用户在「设置 → 附件」里做。保留它是为了 `sweepOrphanObjects` 那条「索引坏了、
// 磁盘上留下孤儿 blob」的兜底逻辑仍有测试覆盖，也留着以后想加回定时清理的可能。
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

// DeleteOrphans 删掉**没有任何草稿引用**的字节，返回删掉的份数与字节数。
//
// 这就是设置页的「清理草稿附件」：`Refs` 空表示「没有任何输入框草稿挂着它」。
// 这些字节的来历有三种，删掉都不会让活着的草稿出问题：
//
//  1. **发出去之后释放了引用**——正常情况下发送时 `Unref` 会把它删掉，但释放请求
//     失败（断线、后端重启）时字节会留下，而引用已经不在了；
//  2. **上传成功、草稿却被丢掉**——用户在等上传的几毫秒里切走了对话，或清了浏览器
//     数据（清单在 localStorage，服务端不知道）；
//  3. **索引损坏后重建**——历史引用关系丢了，字节还在。
//
// **不能删的**：`Refs` 非空的一律不动。那条引用可能来自一条真实存在的草稿——
// 用户粘了图、还没发，关掉标签页明天回来还想发。删了就是「我的图没了」。
//
// 这个判据只依赖索引，不读磁盘、不猜内容，所以不会误伤。
func (s *Store) DeleteOrphans() (count int, bytes int64, err error) {
	var orphans []string
	err = func() error {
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
			delete(idx.Entries, id)
			orphans = append(orphans, id)
			bytes += entry.Size
		}
		if len(orphans) == 0 {
			return nil
		}
		return s.saveLocked(idx)
	}()
	if err != nil {
		return 0, 0, err
	}
	// 删字节在锁外（见 DropKey 的说明：os.Remove 是 I/O，不能持锁做）。
	s.removeObjects(orphans)
	return len(orphans), bytes, nil
}

// OrphanStats 返回「没有草稿引用」的字节数与份数（给界面显示「可清理多少」）。
func (s *Store) OrphanStats() (count int, bytes int64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, err := s.loadLocked()
	if err != nil {
		return 0, 0, err
	}
	for _, entry := range idx.Entries {
		if len(entry.Refs) > 0 {
			continue
		}
		count++
		bytes += entry.Size
	}
	return count, bytes, nil
}

// SentRefPrefix 是「这份字节已经被发进某条消息」的引用键前缀。
//
// 为什么需要它：附件有两种寿命，必须分开记账。
//
//   - **草稿附件**（`Refs` 里是会话 id / `ws:<目录>`）：刷新输入框时要用，用户删掉
//     或发出去之后就不再需要——前端 `Unref` 会把它清掉，最后一个引用消失时删字节。
//   - **发出去的附件**（`Refs` 里是 `sent:<id>`）：文本类附件在消息正文里只留了一条
//     路径（对齐 dsh 的 `fileHandleText`），**那条路径必须一直有效**，否则历史对话
//     里模型 Read 报 ENOENT，而界面上什么都看不出来。
//
// 两者共用同一份字节（内容寻址），所以引用是并存的：前端 `Unref` 只摘掉草稿键，
// `sent:` 这条还在 → 字节留下。这比「发出去时把草稿键改名」简单，也不怕前端重复发。
//
// **`DeleteOrphans` 不能碰带 `sent:` 的条目**（它判的是 `len(Refs)==0`，天然安全），
// 而设置页的显式删除（`Delete`）仍然可以删——那是用户主动说「这份我不要了」。
const SentRefPrefix = "sent:"

// SentRef 返回一份字节「已发进某条消息」的引用键。
func SentRef(sessionID string) string {
	if sessionID == "" {
		return SentRefPrefix + "unknown"
	}
	return SentRefPrefix + sessionID
}

// Pin 给一份字节登记一个永久引用（`sent:` 系列），并确保可读别名存在，返回别名路径。
//
// 幂等：同一份字节被同一条会话发两次，`Refs` 是集合，不会重复。
// `EnsureReadable` 失败时**仍然登记引用**（字节要留住），只是返回空路径让调用方
// 退回内联——那比丢掉字节好。
//
// `data` 可为 nil：那表示字节已经由上传通道落盘（`PutStream` / `Put`），这里只登记
// 引用并建别名，**不重写字节**。给 nil 时若索引里没有这份 id 会报 ErrNotFound。
func (s *Store) Pin(id, name, mediaType, sessionID string, data []byte) (string, error) {
	if id == "" {
		return "", errors.New("attachstore: 空的附件 id")
	}
	if len(data) > 0 {
		if _, err := s.Put(SentRef(sessionID), name, mediaType, data); err != nil {
			return "", err
		}
	} else {
		if _, err := s.Adopt(id, SentRef(sessionID), name, mediaType); err != nil {
			return "", err
		}
	}
	path, err := s.EnsureReadable(id, name)
	if err != nil {
		return "", err
	}
	return path, nil
}

// HasSentRef 报告一份字节有没有「已发出」的引用（设置页据此区分两类）。
func HasSentRef(entry indexEntry) bool {
	for key := range entry.Refs {
		if strings.HasPrefix(key, SentRefPrefix) {
			return true
		}
	}
	return false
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
