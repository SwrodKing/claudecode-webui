// Package fsapi 提供「工作区内文件浏览与预览」的安全路径层。
//
// 所有路径都相对某个工作区根（会话 cwd）解释，并做两道校验：
//  1. 词法上拒绝绝对路径与 `..` 越界；
//  2. 解析符号链接后再确认真实路径仍在工作区内。
//
// 这一层刻意不碰 HTTP：网关负责鉴权与响应编码，这里只返回结构体与错误，
// 便于单测把路径穿越、符号链接逃逸、二进制/超大文件等边界固定下来。
package fsapi

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"ccweb/backend/internal/atomicfile"
)

// 预览与列举的默认上限。
const (
	// DefaultEntries 是单层目录最多返回的条目数。
	DefaultEntries = 2000
	// MaxPreviewBytes 是文本预览读取上限；超过后返回截断内容。
	MaxPreviewBytes = 1 << 20
	// MaxRawBytes 是原始文件（图片 / PDF）下载上限。
	MaxRawBytes = 16 << 20
)

var (
	// ErrOutside 表示路径逃出了工作区（含符号链接逃逸）。
	ErrOutside = errors.New("fs: 路径超出工作区")
	// ErrNotRegular 表示目标不是普通文件。
	ErrNotRegular = errors.New("fs: 不是普通文件")
	// ErrTooLarge 表示原始文件超过预览上限。
	ErrTooLarge = errors.New("fs: 文件过大")
)

// Entry 是文件树的一行。
type Entry struct {
	Name string `json:"name"`
	// Path 是相对工作区根的 POSIX 风格路径，根目录下为文件名。
	Path string `json:"path"`
	// Type 取 dir / file / other。other 包括无法跟随的符号链接与设备文件。
	Type string `json:"type"`
	Size int64  `json:"size,omitempty"`
}

// Listing 是一层目录的返回。
type Listing struct {
	Root      string  `json:"root"`
	Path      string  `json:"path"`
	Entries   []Entry `json:"entries"`
	Truncated bool    `json:"truncated"`
}

// File 是文本预览的返回。
type File struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Binary    bool   `json:"binary"`
	Truncated bool   `json:"truncated"`
	Content   string `json:"content"`
	// MtimeMs 是**毫秒**：右侧栏靠它判定「磁盘上的文件变了没有」，秒级精度会让
	// 同一秒内的两次写入看起来没变（编辑器保存后自动刷新会静默丢掉一次更新）。
	// 与 `/api/fs/stat` 的 `mtime_ms` 同名同单位；stat 里那个秒级 `mtime` 是
	// 既有工具卡片还在用的兼容字段。
	MtimeMs int64 `json:"mtime_ms"`
}

// Root 是一个已解析的工作区根。
//
// Dir 是用户传入的原始（绝对）路径，Real 是解析符号链接后的真实路径；
// 读取时用 Real 做包含判断，返回给前端的仍是相对路径。
type Root struct {
	Dir  string
	Real string
}

// OpenRoot 校验 cwd 是真实存在的目录并解析符号链接。
func OpenRoot(cwd string) (*Root, error) {
	abs, err := filepath.Abs(strings.TrimSpace(cwd))
	if err != nil {
		return nil, err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("fs: %s 不是目录", abs)
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, err
	}
	return &Root{Dir: filepath.Clean(abs), Real: filepath.Clean(real)}, nil
}

// Resolve 把相对路径解析成工作区内的真实绝对路径。
//
// rel 为空或 "." 表示根目录。返回的 relPath 统一为 POSIX 斜杠，便于前端拼接。
func (r *Root) Resolve(rel string) (abs, real, relPath string, err error) {
	clean, err := cleanRel(rel)
	if err != nil {
		return "", "", "", err
	}
	abs = filepath.Join(r.Dir, clean)
	real, err = filepath.EvalSymlinks(abs)
	if err != nil {
		return "", "", "", err
	}
	if !within(r.Real, real) {
		return "", "", "", ErrOutside
	}
	relPath = filepath.ToSlash(clean)
	if relPath == "." {
		relPath = ""
	}
	return abs, real, relPath, nil
}

// List 列出 rel 这一层目录的直接子项。
//
// 隐藏项（以 "." 开头）默认不显示；hidden=true 时按「显示隐藏文件」的含义**全部**列出，
// 包括 `.git`——工作区里明明有 `.git` 却看不见，用户会以为仓库没被认出来。
// 浏览本身是惰性的（每层只列直接子项、单层上限 DefaultEntries），不会一次翻出整个对象库。
// 排序为目录优先、名称不区分大小写。
func (r *Root) List(rel string, hidden bool, limit int) (Listing, error) {
	return r.listDir(rel, hidden, limit, nil)
}

// listDir 是 List 的内部形态：keep 非空时只保留它认可的条目。
//
// 过滤必须发生在**截断之前**：`@` 补全会给这一层传一个「按输入片段过滤」的 keep，
// 先按 2000 条截断再过滤的话，大目录里排在后面的文件永远补不出来（工作区模式的
// 模糊搜索能搜到同一个文件，两种视图就对不上了）。
func (r *Root) listDir(rel string, hidden bool, limit int, keep func(Entry) bool) (Listing, error) {
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return Listing{}, err
	}
	st, err := os.Stat(real)
	if err != nil {
		return Listing{}, err
	}
	if !st.IsDir() {
		return Listing{}, fmt.Errorf("fs: %s 不是目录", relPath)
	}
	if limit <= 0 || limit > DefaultEntries {
		limit = DefaultEntries
	}
	items, err := os.ReadDir(real)
	if err != nil {
		return Listing{}, err
	}
	out := Listing{Root: r.Dir, Path: relPath, Entries: make([]Entry, 0, len(items))}
	for _, item := range items {
		name := item.Name()
		if !hidden && strings.HasPrefix(name, ".") {
			continue
		}
		if len(out.Entries) >= limit {
			out.Truncated = true
			break
		}
		childRel := name
		if relPath != "" {
			childRel = relPath + "/" + name
		}
		// 解析符号链接，但只接受仍落在工作区内的目标；指向外部的链接标记 other，
		// 既不隐藏目录内容，也不会让点击预览绕过围栏。
		var entry Entry
		target, resolveErr := filepath.EvalSymlinks(filepath.Join(real, name))
		info, statErr := os.Stat(target)
		switch {
		case resolveErr != nil || !within(r.Real, target) || statErr != nil:
			entry = Entry{Name: name, Path: childRel, Type: "other"}
		case info.IsDir():
			entry = Entry{Name: name, Path: childRel, Type: "dir"}
		case info.Mode().IsRegular():
			entry = Entry{Name: name, Path: childRel, Type: "file", Size: info.Size()}
		default:
			entry = Entry{Name: name, Path: childRel, Type: "other"}
		}
		if keep != nil && !keep(entry) {
			continue
		}
		out.Entries = append(out.Entries, entry)
	}
	sort.SliceStable(out.Entries, func(i, j int) bool {
		a, b := out.Entries[i], out.Entries[j]
		if (a.Type == "dir") != (b.Type == "dir") {
			return a.Type == "dir"
		}
		an, bn := strings.ToLower(a.Name), strings.ToLower(b.Name)
		if an != bn {
			return an < bn
		}
		return a.Name < b.Name
	})
	return out, nil
}

// Read 读取文本预览。
//
// 超限文件返回前 MaxPreviewBytes 字节并标记 Truncated；含 NUL 或整体不是
// UTF-8 的内容标记 Binary 且不返回正文，避免把二进制塞进 JSON / DOM。
// 截断可能切在多字节字符中间，这里会回退到最后一个完整 rune。
func (r *Root) Read(rel string, maxBytes int) (File, error) {
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return File{}, err
	}
	out, err := ReadFile(real, maxBytes)
	if err != nil {
		return File{}, err
	}
	// 返回给前端的仍是工作区相对写法（`/api/fs/file` 的调用方按它认文件）。
	out.Path = relPath
	return out, nil
}

// ReadFile 读取**任意绝对路径**的文本预览，不做工作区围栏。
//
// 与 Root.Read 同一口径（1MiB 截断、二进制判定、不把二进制正文放进 JSON）；
// 唯一的区别就是**没有围栏**。它只给「工作区外只读预览」那组路由用
// （gateway 的 /api/fs/host-read）：调用方必须自己保证路径已经过那三条边界
// （绝对路径 / 普通文件 / 挂鉴权，见 gateway 的 resolveHostFile），
// 不要拿它当「读任意文件」的通用入口。
func ReadFile(abs string, maxBytes int) (File, error) {
	st, err := os.Stat(abs)
	if err != nil {
		return File{}, err
	}
	if !st.Mode().IsRegular() {
		return File{}, ErrNotRegular
	}
	if maxBytes <= 0 || maxBytes > MaxPreviewBytes {
		maxBytes = MaxPreviewBytes
	}
	f, err := os.Open(abs)
	if err != nil {
		return File{}, err
	}
	defer f.Close()

	buf := make([]byte, maxBytes+1)
	n, err := io.ReadFull(f, buf)
	switch {
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		n = min(n, len(buf))
	case err != nil:
		return File{}, err
	}
	raw := buf[:n]
	truncated := n > maxBytes
	if truncated {
		raw = raw[:maxBytes]
	}
	out := File{Path: abs, Size: st.Size(), Truncated: truncated, MtimeMs: mtimeMillis(st)}
	if looksBinary(raw) {
		out.Binary = true
		return out, nil
	}
	if truncated {
		raw = trimPartialRune(raw)
	}
	out.Content = string(raw)
	return out, nil
}

// WriteError 是写入被拒的类别，网关据此挑状态码。
type WriteError struct {
	Kind error
	Msg  string
}

func (e *WriteError) Error() string { return e.Msg }
func (e *WriteError) Unwrap() error { return e.Kind }

var (
	// ErrConflict 表示磁盘上的文件在读完到写回之间被改过（expectedMtimeMs 对不上）。
	ErrConflict = errors.New("fs: 文件已被改动")
	// ErrTooBig 表示写入内容超过上限。
	ErrTooBig = errors.New("fs: 内容过大")
	// ErrNotText 表示目标不是文本文件，不允许经这条写回。
	ErrNotText = errors.New("fs: 只允许写回文本文件")
	// ErrMtimeRequired 表示调用方没有给出正整数毫秒 mtime。
	ErrMtimeRequired = errors.New("fs: 缺少 expected_mtime_ms")
)

// MaxWriteBytes 是一次写回的上限。
//
// 与 MaxPreviewBytes 同为 1 MiB：预览只读 1 MiB，能编辑的就只有读到的这一段；
// 写回再大也只是把一个被截断的内容盖回去。
const MaxWriteBytes = MaxPreviewBytes

// Write 把 content 写回工作区内的一个已存在的普通文本文件。
//
// 边界：
//   - expectedMtimeMs 必须 > 0 且与磁盘现状相同（毫秒）；不同即 ErrConflict——
//     claude 或另一个标签页刚写过，这里再盖一次就把它覆盖掉了；
//   - 目标必须是已有的普通文本文件：不改后缀、不新建、不写二进制；
//   - 内容上限 MaxWriteBytes。
//
// 写是原子的：先写同目录下的临时文件、再 Rename 覆盖。直接截断原文件再写，
// 中途失败（磁盘满、进程被杀）会留下一个半截文件。权限位与属主沿用原文件：
// 共享目录里的组权限是靠 ACL/组位撑起来的，用 0600 的临时文件覆盖会让同组用户
// 从此读不到（ACL/xattr 无法随临时文件保留，是这一写法的已知限制）。
//
// **同毫秒冲突**：mtime 只给到毫秒；若新内容的 mtime 毫秒值不大于旧值（同一毫秒内
// 连写两次，或时钟回拨），就把临时文件的 mtime 推到旧值 + 1ms 再 Rename。这样
// 每个成功写入产生的新版本值都严格递增：并发的第二个请求拿着旧 expected 必然
// 对不上；而顺序的第二次保存拿着返回的新 mtime 能正常通过。不靠进程内「上次写过
// 的 mtime」映射，那既区分不了并发与顺序保存，又会在不同文件并发时产生 map 竞争。
func (r *Root) Write(rel string, content []byte, expectedMtimeMs int64) (File, error) {
	if expectedMtimeMs <= 0 {
		return File{}, &WriteError{Kind: ErrMtimeRequired, Msg: "缺少有效的 expected_mtime_ms"}
	}
	if len(content) > MaxWriteBytes {
		return File{}, &WriteError{Kind: ErrTooBig, Msg: "内容超过 1 MiB，无法写回"}
	}
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return File{}, err
	}
	// 同一目标串行化：检查 mtime 与 Rename 之间不是原子操作，两个并发请求会同时
	// 通过检查、各写一份，最后谁后 Rename 谁赢——冲突检测形同虚设。
	// 锁按**真实路径**取，进程内有效；外部进程（claude）的写入由下面 Rename 前的
	// 二次核对兜住。
	unlock := writeLock(real)
	defer unlock()

	st, err := os.Stat(real)
	if err != nil {
		return File{}, err
	}
	if !st.Mode().IsRegular() {
		return File{}, ErrNotRegular
	}
	oldMtime := mtimeMillis(st)
	if oldMtime != expectedMtimeMs {
		return File{}, &WriteError{Kind: ErrConflict, Msg: "文件已被改动，请先刷新"}
	}
	// 二进制守卫：先按当前内容判一次，再按待写内容判一次。前者挡「把编辑器指向
	// 一张 png」；后者挡「往文本文件里凑 NUL 字节」。两处都用同一个 looksBinary，
	// 读路径与写路径对「什么算文本」不会各说各话。
	//
	// 只嗅前 1 MiB：守卫只需要样本，一个几十 MB 的日志没必要整份读进内存。
	sample, err := readSample(real, MaxWriteBytes)
	if err != nil {
		return File{}, err
	}
	if looksBinary(sample) || looksBinary(content) {
		return File{}, &WriteError{Kind: ErrNotText, Msg: "只允许写回文本文件"}
	}
	// 落点是**符号链接解析后的真实路径**：Rename 到链接本身会把链接换成普通文件
	// （用户工作区里那个 `link -> shared/x.txt` 从此不再跟着共享目录走）。
	// 临时文件也必须建在真实路径的同目录——跨文件系统 Rename 会 EXDEV。
	dir := filepath.Dir(real)
	tmp, err := os.CreateTemp(dir, ".ccweb-write-*")
	if err != nil {
		return File{}, err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(content); err != nil {
		cleanup()
		return File{}, err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return File{}, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	// 沿用原文件的权限位：CreateTemp 建的是 0600，直接 Rename 过去会让共享目录里
	// 的同组用户从此读不到这个文件。
	if err := os.Chmod(tmpName, st.Mode().Perm()); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	preserveOwner(tmpName, st)
	// 保证新版本的毫秒 mtime 严格大于旧值：同一毫秒内的第二次写不能与第一次
	// 「看起来一样」，否则并发的第二个请求会凭相等通过冲突检测。
	writeTime := time.Now()
	if writeTime.UnixMilli() <= oldMtime {
		writeTime = time.UnixMilli(oldMtime + 1)
	}
	if err := os.Chtimes(tmpName, writeTime, writeTime); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	// 落盘前**再核一次**：进程内的并发已由 writeLock 串行化，但外部进程
	// （claude 自己、另一个编辑器）可能在「检查」与「Rename」之间改过文件。
	if cur, serr := os.Stat(real); serr != nil {
		_ = os.Remove(tmpName)
		return File{}, serr
	} else if mtimeMillis(cur) != expectedMtimeMs {
		_ = os.Remove(tmpName)
		return File{}, &WriteError{Kind: ErrConflict, Msg: "文件已被改动，请先刷新"}
	}
	if err := os.Rename(tmpName, real); err != nil {
		_ = os.Remove(tmpName)
		return File{}, err
	}
	// 目录项也落盘；文件已经替换成功，目录 fsync 失败不回「写失败」（与 atomicfile
	// 的 ErrDirSync 同一个取舍），但尽力做一次。
	_ = atomicfile.SyncDir(dir)
	after, err := os.Stat(real)
	if err != nil {
		return File{}, err
	}
	return File{Path: relPath, Size: after.Size(), MtimeMs: mtimeMillis(after)}, nil
}

// writeLocks 是按真实路径索引的写锁表。
//
// 为什么不用全局一把锁：不同文件的写互不影响，一把锁会把整个工作区的保存串成
// 一条队。为什么不在 Root 上挂 map：Root 每次请求都新建（见 openFsRoot），
// 锁必须活得更久才有意义。
var writeLocks sync.Map // map[string]*sync.Mutex

// writeLock 取得某个真实路径的写锁，返回解锁函数。
func writeLock(real string) func() {
	v, _ := writeLocks.LoadOrStore(real, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// readSample 读文件的前 n 个字节，供二进制嗅探用。
//
// 与 Read 的区别只在「不关心截断」：调用方已经另有大小判据（Write 的内容上限），
// 这里只借一个样本判「是不是文本」。
func readSample(real string, n int) ([]byte, error) {
	f, err := os.Open(real)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, n)
	got, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	return buf[:got], nil
}

// mtimeMillis 把文件修改时间换成毫秒。
func mtimeMillis(st os.FileInfo) int64 {
	return st.ModTime().UnixMilli()
}

// OpenRaw 打开一个受大小限制的普通文件，供 HTTP 层做 inline 预览。
// 调用方负责关闭返回的文件。
func (r *Root) OpenRaw(rel string) (*os.File, os.FileInfo, string, error) {
	_, real, relPath, err := r.Resolve(rel)
	if err != nil {
		return nil, nil, "", err
	}
	st, err := os.Stat(real)
	if err != nil {
		return nil, nil, "", err
	}
	if !st.Mode().IsRegular() {
		return nil, nil, "", ErrNotRegular
	}
	if st.Size() > MaxRawBytes {
		return nil, nil, "", ErrTooLarge
	}
	f, err := os.Open(real)
	if err != nil {
		return nil, nil, "", err
	}
	return f, st, relPath, nil
}

func cleanRel(rel string) (string, error) {
	// 不 TrimSpace：文件名可以以空格开头/结尾，去掉会打开另一个文件。
	if rel == "" {
		return ".", nil
	}
	// Windows 客户端可能传反斜杠；统一后再判断。
	rel = filepath.FromSlash(strings.ReplaceAll(rel, "\\", "/"))
	if filepath.IsAbs(rel) {
		return "", ErrOutside
	}
	clean := filepath.Clean(rel)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", ErrOutside
	}
	return clean, nil
}

// within 判断 abs 是否等于 root 或位于其下。两者都应已解析符号链接。
func within(root, abs string) bool {
	root = filepath.Clean(root)
	abs = filepath.Clean(abs)
	if abs == root {
		return true
	}
	return strings.HasPrefix(abs, root+string(filepath.Separator))
}

// looksBinary 以 NUL 字节为二进制信号；没有 NUL 时要求样本是合法 UTF-8。
// 文本预览只读前 1 MiB，不能要求整个文件都合法（截断本身就会切坏 rune）。
func looksBinary(raw []byte) bool {
	if len(raw) == 0 {
		return false
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return true
	}
	// 允许尾部存在被截断的一半字符：先按 UTF-8 校验，失败时最多回退 3 字节。
	if utf8.Valid(raw) {
		return false
	}
	for i := 1; i <= 3 && i < len(raw); i++ {
		if utf8.Valid(raw[:len(raw)-i]) {
			return false
		}
	}
	return true
}

func trimPartialRune(raw []byte) []byte {
	for i := 0; i < 3 && len(raw) > 0; i++ {
		if utf8.Valid(raw) {
			return raw
		}
		raw = raw[:len(raw)-1]
	}
	return raw
}
