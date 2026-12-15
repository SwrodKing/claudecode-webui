// Package atomicfile 用「同目录临时文件 + rename」原子替换一个文件。
//
// 为什么要独立成包：这个项目里有十来份配置/状态文件（settings.json、
// workspaces.json、conversations.json、schedules.json、.claude.json、.mcp.json、
// 技能 SKILL.md、claudebin 的 state.json…），每一份原来都各自手写了一遍
// tmp+rename。问题是**每一份的细节都不一样**，而且差异没有注释，读代码的人
// 判断不出那是刻意的取舍还是漏了：
//
//   - 只有 authz 的会话表做了「目录 fsync」，其余 6 处没有。它自己的注释解释了
//     为什么（掉电后回到旧文件 = 所有设备都要重新登录），而同样的道理对
//     conversations.json / workspaces.json 同样成立，那几处却没做。
//   - mcp 的 writeJSONFile 是唯一不 fsync 文件的，而它恰好是被 claude 子进程
//     随时读的那一份。rename 保证的是「不会读到半截」，fsync 保证的是「崩溃后
//     新内容还在」，这是两件不同的事。
//   - schedule 用 0755 建目录、skills 写 0644 且不 fsync，都与
//     backend/AGENTS.md 第 2 节「写盘必须 tmp + rename 原子替换，权限 0600」
//     的约定不一致，但没有任何注释说明是例外。
//
// 收成一处之后，「哪些文件必须抗掉电」变成一个能在这一个文件里回答的问题：
// **默认全部 fsync**，只有「丢了重算一次就好」的缓存才显式声明 BestEffort。
package atomicfile

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ErrDirSync 表示「文件已经替换成功，但目录项没落到盘上」。
//
// rename 保证的是「不会读到半截」，目录 fsync 保证的是「掉电后新内容还在」——
// 这是两件不同的事。把它们混成一个 error，调用方只能报「保存失败」，而磁盘上
// 的内容其实已经是新的（内存缓存也是）。用这个哨兵区分开，调用方可以按
// 「已写入、但可能不抗掉电」处置（例如提示重试一次，或只记一条日志）。
var ErrDirSync = errors.New("atomicfile: 文件已写入，但目录同步失败（可能不抗掉电）")

// DefaultPerm 是「调用方没指定权限」时的落点。
//
// 取 0600 而不是 0644：本包的绝大多数调用方写的是应用自己的持久化文件
// （backend/AGENTS.md 第 2 节：权限 0600），而它们里面常常带着密钥。
// 需要 0644 的那几处（技能 SKILL.md、项目级 .mcp.json）是用户内容 / 仓库文件，
// 显式传 Perm 即可——把宽松的那一档留给显式声明，比反过来安全。
const DefaultPerm os.FileMode = 0o600

// Options 是一次原子写的全部参数。
//
// 刻意不提供「默认值」以外的开关：能少一个可选项就少一种调用点之间的差异，
// 而这个包存在的理由正是消灭差异。
type Options struct {
	// Perm 是目标文件的权限。文件已存在且 KeepPerm 为真时以已有权限为准；
	// 为 0 时用 DefaultPerm。
	Perm os.FileMode

	// KeepPerm 为真时沿用目标文件**当前**的权限（不存在才用 Perm）。
	//
	// 用于「别人也在读、权限由外部决定」的文件：项目级 .mcp.json 是仓库文件，
	// 用户可能特意 chmod 过；用一个硬编码值覆盖它等于替用户做决定。
	KeepPerm bool

	// MkdirPerm 非 0 时先 MkdirAll 父目录。为 0 表示「父目录应当已经存在」，
	// 不存在就报错——这类调用方（skills）已经在更早的步骤里建过目录，
	// 悄悄补建会把「路径算错了」藏起来。
	MkdirPerm os.FileMode

	// Prefix 是临时文件的名字前缀，出问题时能从残留文件看出是谁写的。
	// 为空时用 ".atomicfile-*"。
	Prefix string

	// BestEffort 为真时跳过 fsync（文件与目录都不 fsync）。
	//
	// **只给可再生的缓存用**（例如插件目录缓存：丢了下次重读一遍 CLI 就好）。
	// 其余持久化文件一律老老实实落盘——省掉的那一次 fsync 在 NAS 上是毫秒级，
	// 换来的却是「掉电之后配置回到上一个版本」，而那种故障极难复现。
	BestEffort bool
}

// Write 把 data 原子写入 path。
func Write(path string, data []byte, opts Options) error {
	if err := prepare(path, opts); err != nil {
		return err
	}
	mode, err := targetMode(path, opts)
	if err != nil {
		return err
	}

	dir := filepath.Dir(path)
	prefix := opts.Prefix
	if prefix == "" {
		prefix = ".atomicfile-"
	}
	tmp, err := os.CreateTemp(dir, prefix+"*")
	if err != nil {
		return fmt.Errorf("atomicfile: 建临时文件 %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	// rename 成功后这里是 no-op；失败路径上负责把半截文件清掉。
	defer func() { _ = os.Remove(tmpName) }()

	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("atomicfile: 设置权限 %s: %w", tmpName, err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("atomicfile: 写入 %s: %w", tmpName, err)
	}
	if !opts.BestEffort {
		// 必须在 Close 之前 Sync：Close 之后再 Sync 是 EBADF。
		if err := tmp.Sync(); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("atomicfile: 落盘 %s: %w", tmpName, err)
		}
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("atomicfile: 关闭 %s: %w", tmpName, err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("atomicfile: 替换 %s: %w", path, err)
	}
	if opts.BestEffort {
		return nil
	}
	if err := syncDir(dir); err != nil {
		// **文件其实已经替换成功了**，这里失败的只是「目录项有没有落到盘上」。
		// 两种情况对调用方的意义完全不同：返回一个普通 error，调用方会当成
		// 「这次没写成功」报给用户，而磁盘上的内容已经是新的（内存缓存也是新的）。
		// 用 ErrDirSync 标出来，调用方可以按「已写入、但可能不抗掉电」处置。
		return fmt.Errorf("%w: %v", ErrDirSync, err)
	}
	return nil
}

// WriteJSON 把 v 序列化成缩进 JSON（结尾带换行）后原子写入 path。
//
// 末尾那个 '\n' 是刻意的：这几个文件用户会用编辑器、git diff、`cat` 去看，
// 没有换行的 JSON 在终端里会和 shell 提示符粘在一行；.mcp.json 还常常进仓库，
// 缺换行会让每次 diff 都多一条 "\ No newline at end of file"。
func WriteJSON(path string, v any, opts Options) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return fmt.Errorf("atomicfile: 序列化 %s: %w", path, err)
	}
	b = append(b, '\n')
	return Write(path, b, opts)
}

// prepare 按需创建父目录。
func prepare(path string, opts Options) error {
	if opts.MkdirPerm == 0 {
		return nil
	}
	dir := filepath.Dir(path)
	// 目录不存在才建；已存在时 MkdirAll 是 no-op。
	if err := os.MkdirAll(dir, opts.MkdirPerm); err != nil {
		return fmt.Errorf("atomicfile: 创建目录 %s: %w", dir, err)
	}
	return nil
}

// targetMode 决定这次写入落什么权限。
func targetMode(path string, opts Options) (os.FileMode, error) {
	if opts.KeepPerm {
		if fi, err := os.Stat(path); err == nil {
			return fi.Mode().Perm(), nil
		} else if !errors.Is(err, os.ErrNotExist) {
			// 不是「文件还不存在」而是别的（权限、路径中间有一层是文件），
			// 这时候硬写下去只会得到一个更难懂的错误。
			return 0, fmt.Errorf("atomicfile: 读取 %s 现有权限: %w", path, err)
		}
	}
	if opts.Perm == 0 {
		return DefaultPerm, nil
	}
	return opts.Perm, nil
}

// SyncDir 把目录项落盘。
//
// 给「不经 Write、但自己完成 rename」的调用方（attachstore 的流式上传：摘要要到
// 写完临时文件才知道，所以最终路径到那时才定）。语义与 Write 末尾那一步一致。
func SyncDir(dir string) error {
	return syncDir(dir)
}

// syncDir 把目录项也落盘。
//
// rename 只保证「指向新 inode」，目录项本身还在页缓存里：掉电后可能回到旧文件，
// 甚至找不到文件。写完之后 fsync 一下父目录，这次替换才算真的完成。
//
// 「这个文件系统不支持目录 fsync」（NFS / 部分 SMB 回 EINVAL）不算失败，
// 见 unsupportedSync：把数据目录指到网络盘的用户不该因此一条设置都存不下来。
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("atomicfile: 打开目录 %s: %w", dir, err)
	}
	syncErr := d.Sync()
	closeErr := d.Close()
	if syncErr != nil && !unsupportedSync(syncErr) {
		return fmt.Errorf("atomicfile: 落盘目录 %s: %w", dir, syncErr)
	}
	if closeErr != nil {
		return fmt.Errorf("atomicfile: 关闭目录 %s: %w", dir, closeErr)
	}
	return nil
}
