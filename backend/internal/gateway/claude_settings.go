package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"ccweb/backend/internal/atomicfile"
	"ccweb/backend/internal/settings"
)

// claudeSettingsPath 返回 claude 用户级 settings.json 的路径。
//
// 它必须与 claude 子进程看到的 `$HOME/.claude/settings.json` 是同一份
// （`Cfg.ClaudeHome` 就是派给子进程的 HOME，见 config.Config）。
func claudeSettingsPath(claudeHome string) string {
	if claudeHome == "" {
		return ""
	}
	return filepath.Join(claudeHome, ".claude", "settings.json")
}

// applyUserRetention 把保留期同步进 claude 的用户级 settings.json。
//
// **为什么非写这个文件不可**：`--settings` 只作用于我们起的进程。用户自己开终端跑
// `claude` 时那个进程看不到它，会退回 CLI 默认的 30 天——而 sweep 是**全局**的
// （用跑它的进程自己那份保留期扫所有 project 目录），于是「面板设 180 + 终端裸跑」
// 会互相拆台：裸跑那次把 ccweb 的转录按 30 天删掉。把同一个值写进用户级 settings，
// 两种进程就都按同一个窗口算。
//
// **只动这一个键**（实测与既有的 askQuestionTimeout 同一套约束）：整个文件先按
// `map[string]json.RawMessage` 读进来，改完再整体写回，别的键（含我们不认识的新键）
// 原样保留。**不能反序列化进结构体再序列化**——那会把 claude 自己的字段丢掉。
//
// 文件不存在就建；已存在则沿用它的权限（用户可能特意 chmod 过）。
// 返回 error 只是给日志用：调用方不该让「写不进去」变成保存失败——面板上的值
// 已经落进我们自己的 settings.json，会话照常按 `--settings` 跑。
func applyUserRetention(claudeHome string, days int) error {
	path := claudeSettingsPath(claudeHome)
	if path == "" {
		return nil
	}
	if !settings.ValidCleanupPeriodDays(days) {
		// 0 / 越界在这里是编程错误：settings.Apply 已经挡住了，别把坏值写进用户的文件
		// ——CLI 读到 0 会拒绝启动，那是所有会话都起不来。
		return fmt.Errorf("gateway: 拒绝写入非法保留期 %d 天", days)
	}

	top := map[string]json.RawMessage{}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(b) > 0 {
			if err := json.Unmarshal(b, &top); err != nil {
				// 文件坏了：**不要覆盖**。用户可能手写了一半内容，覆盖等于替他删掉
				// 整份配置。把错误交回去，面板上的值仍然保存在我们自己的文件里。
				return fmt.Errorf("gateway: 解析 %s: %w", path, err)
			}
		}
	case errors.Is(err, os.ErrNotExist):
		// 首次：建一个只含这一项的 settings.json。
	default:
		return fmt.Errorf("gateway: 读取 %s: %w", path, err)
	}

	raw, err := json.Marshal(days)
	if err != nil {
		return fmt.Errorf("gateway: 序列化保留期: %w", err)
	}
	top["cleanupPeriodDays"] = raw

	// KeepPerm：这个文件是用户的（可能被 chmod 过，也可能由外部工具维护），
	// 我们不能用一个硬编码权限覆盖它。MkdirPerm 保证 `.claude/` 不存在时能建出来。
	return atomicfile.WriteJSON(path, top, atomicfile.Options{MkdirPerm: 0o700, KeepPerm: true})
}
