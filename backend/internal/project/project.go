// Package project 负责工作目录（项目）的枚举与校验。
//
// 新建会话必须指定一个真实存在的目录作为 cwd；前端的选择列表来自这里。
package project

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Entry 是一个可选的项目目录。
type Entry struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	HasGit bool   `json:"has_git"`
}

// DefaultLimit 是枚举返回的最大条目数。
const DefaultLimit = 200

// List 列出 root 下的直接子目录（跳过隐藏目录），按名称排序。
func List(root string, limit int) ([]Entry, error) {
	if limit <= 0 {
		limit = DefaultLimit
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		abs := filepath.Join(root, e.Name())
		_, gitErr := os.Stat(filepath.Join(abs, ".git"))
		out = append(out, Entry{Name: e.Name(), Path: abs, HasGit: gitErr == nil})
		if len(out) >= limit {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Validate 校验一个目录可作为会话 cwd。
func Validate(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("project: 目录不能为空")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", err
	}
	if !st.IsDir() {
		return "", errors.New("project: 不是目录")
	}
	return abs, nil
}

// Dir 是目录选择器里的一行。
type Dir struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// BrowseResult 是目录选择器的一次浏览结果。
type BrowseResult struct {
	Path    string `json:"path"`
	Parent  string `json:"parent"`
	Entries []Dir  `json:"entries"`
}

// Browse 列出一个目录下的直接子目录，供「添加授权目录」的浏览弹窗使用。
// hidden 为 true 时连同以点开头的目录一起返回；不可读的条目跳过而不是整体失败，
// 因为 NAS 上常有 root 专属目录，用户仍然应该能进入其余目录。
func Browse(path string, hidden bool, limit int) (BrowseResult, error) {
	abs, err := Validate(path)
	if err != nil {
		return BrowseResult{}, err
	}
	if limit <= 0 {
		limit = DefaultLimit
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		return BrowseResult{}, err
	}
	out := BrowseResult{Path: abs, Parent: filepath.Dir(abs), Entries: make([]Dir, 0, len(entries))}
	for _, e := range entries {
		if len(out.Entries) >= limit {
			break
		}
		name := e.Name()
		if !hidden && strings.HasPrefix(name, ".") {
			continue
		}
		child := filepath.Join(abs, name)
		isDir := e.IsDir()
		if e.Type()&os.ModeSymlink != 0 {
			// 符号链接指向目录时也允许进入；Stat 失败则按普通文件跳过。
			if st, statErr := os.Stat(child); statErr == nil && st.IsDir() {
				isDir = true
			}
		}
		if !isDir {
			continue
		}
		out.Entries = append(out.Entries, Dir{Name: name, Path: child})
	}
	sort.Slice(out.Entries, func(i, j int) bool { return out.Entries[i].Name < out.Entries[j].Name })
	return out, nil
}

// ErrNotWritable 表示应用用户对目标目录没有写权限（飞牛 ACL 未授权 / 只读挂载）。
//
// 单独一个哨兵值：网关据此回 403 而不是 400，前端据此走「先请飞牛授权再重试」
// 那条补救路径。混进普通 400 里，界面只能把一句 errno 摆出来，用户没有下一步。
var ErrNotWritable = errors.New("project: 目标目录不可写")

// describeWriteFailure 把「写目录被拒」翻成能照着做的提示。
//
// 为什么必须翻：os.Mkdir / os.CreateTemp 抛的是 Go 的 *PathError，形如
// `mkdir /vol2/1000/Soul/Documents/论文: permission denied`——它只说不行，不说为什么
// 不行、下一步做什么。飞牛上这条错几乎总是「这个目录还没把本应用的应用用户写进
// trim_acl」，而补救动作（在飞牛里授权该目录）界面上本来就有入口，只是没人把它和
// 这句 errno 连起来。
//
// **只翻 EACCES/EPERM**：别的 errno（磁盘满、路径过长、名字非法）原样返回，别把
// 它们也说成权限问题——那会把人指向一个改不了的地方。
func describeWriteFailure(dir string, err error) error {
	if errors.Is(err, os.ErrPermission) {
		return fmt.Errorf("%w：应用用户对 %s 没有写权限——飞牛里这个目录还没授权给本应用（或它的祖先目录没有执行权限）。先在飞牛里把该目录加为授权目录，或换一个可写的目录",
			ErrNotWritable, dir)
	}
	return err
}

// CheckWritable 报告当前进程（与 claude 子进程是同一个应用用户）能否在 dir 里
// 创建并删除文件。返回 nil 表示能直接读写，否则返回带原因的错误。
//
// 为什么真的落一个文件而不是看 mode 位：飞牛用 trim_acl 把授权写进 ACL，目录的
// mode 位和实际权限常年对不上（/vol1/@appshare 这类祖先目录甚至是 000）。只有真写
// 一次才能同时覆盖 ACL、只读挂载与不可变标志——那正是 claude 在目录里读写文件时
// 会遇到的那套检查。探测文件以点开头，写完立刻删除。
func CheckWritable(dir string) error {
	abs, err := Validate(dir)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(abs, ".ccweb-probe-*")
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return describeWriteFailure(abs, err)
		}
		return fmt.Errorf("project: 目录不可写: %w", err)
	}
	name := f.Name()
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("project: 关闭探测文件: %w", err)
	}
	if err := os.Remove(name); err != nil {
		return fmt.Errorf("project: 清理探测文件: %w", err)
	}
	return nil
}

// Mkdir 在 parent 下新建一个子目录，返回子目录的绝对路径。
//
// 只接受单层目录名：远程传进来的字符串不能带分隔符，也不能是 . / ..，
// 否则「新建文件夹」就成了任意路径写入口。父目录必须已存在，同名冲突直接报错
// （静默复用会让用户以为建了另一个目录）。
func Mkdir(parent, name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("project: 目录名不能为空")
	}
	if name == "." || name == ".." || strings.ContainsAny(name, "/\\") || strings.ContainsRune(name, 0) {
		return "", errors.New("project: 目录名不能包含路径分隔符")
	}
	abs, err := Validate(parent)
	if err != nil {
		return "", err
	}
	child := filepath.Join(abs, name)
	if err := os.Mkdir(child, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", errors.New("project: 同名目录已存在")
		}
		// 报的是**父目录** abs 而不是 child：EACCES 说的是「这个目录里不允许新增
		// 目录项」，能不能写取决于父目录的权限，指向 child 会让人去查一个还不存在
		// 的路径。
		if errors.Is(err, os.ErrPermission) {
			return "", describeWriteFailure(abs, err)
		}
		return "", err
	}
	return child, nil
}
