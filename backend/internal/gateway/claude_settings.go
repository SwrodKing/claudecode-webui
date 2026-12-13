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

// applyUserAttribution 把「提交 / PR 署名」同步进 claude 的用户级 settings.json。
//
// **为什么也写这个文件**：与 applyUserRetention 同一条理由——`--settings` 只作用于
// 我们起的进程。面板上写着「不加署名」，用户在终端里跑 `claude` 提交时却照样带
// `Co-Authored-By`，那就是屏幕和事实说的不一样。改完两条路一起变。
//
// **写对象形态、不写 `attribution: false`**：标量形式要到 2.1.281 才被接受，更早的
// CLI 会把**整份** settings.json 当成坏文件跳过——连带同文件里的 `cleanupPeriodDays`
// 一起失效，转录就会被按 CLI 默认的 30 天清掉。对象形态所有版本都读得懂。
//
// **开 = 删掉这个键**，不写 `true`：写 true 同样只有较新版本认；缺省就是 CLI 自己的
// 默认署名，等价且更安全。删键也把「用户原来自己配过一份自定义署名」还原成 CLI 默认，
// 与本面板的语义一致（这一项只有开/关两档，没有自定义文案）。
//
// **只动这一个键**（与 applyUserRetention 同一套约束）：整份文件按
// `map[string]json.RawMessage` 读进来、改完整体写回，别的键原样保留。文件坏了就
// 直接返回错误、**不覆盖**——覆盖等于替用户删掉整份配置。
//
// 返回 error 只给日志用：写不进去时面板上的值已经落进我们自己的 settings.json，
// 会话照常按 `--settings` 跑，只是终端里裸跑的那个还带署名。
func applyUserAttribution(claudeHome string, enabled bool) error {
	path := claudeSettingsPath(claudeHome)
	if path == "" {
		return nil
	}

	top := map[string]json.RawMessage{}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(b) > 0 {
			if err := json.Unmarshal(b, &top); err != nil {
				return fmt.Errorf("gateway: 解析 %s: %w", path, err)
			}
		}
	case errors.Is(err, os.ErrNotExist):
		// 文件还不存在：要「开」就没什么可写（缺省就是默认署名），直接返回。
		if enabled {
			return nil
		}
		// 要「关」则建一个只含这一项的 settings.json。
	default:
		return fmt.Errorf("gateway: 读取 %s: %w", path, err)
	}

	if enabled {
		if _, ok := top["attribution"]; !ok {
			return nil
		}
		delete(top, "attribution")
	} else {
		raw, err := json.Marshal(attributionOff)
		if err != nil {
			return fmt.Errorf("gateway: 序列化署名设置: %w", err)
		}
		top["attribution"] = raw
	}

	return atomicfile.WriteJSON(path, top, atomicfile.Options{MkdirPerm: 0o700, KeepPerm: true})
}

// attributionOff 是「关掉署名」的规范形态：三个子键全部显式给空 / 假。
//
// 与 process 里那份 attributionPayload 是同一个形状、同一条约束（不能写成标量
// false）。两处各写一份是因为网关不 import process（那是启动参数的包）；
// 形状很短，且各自的单测都钉住了键名，漂移会在测试里暴露。
var attributionOff = struct {
	Commit     string `json:"commit"`
	PR         string `json:"pr"`
	SessionURL bool   `json:"sessionUrl"`
}{Commit: "", PR: "", SessionURL: false}
