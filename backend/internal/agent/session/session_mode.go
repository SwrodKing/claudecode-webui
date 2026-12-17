// 权限档位折算：本项目档位 ⇄ CLI 认识的取值。
package session

import (
	"errors"
	"fmt"
	"strings"

	"ccweb/backend/internal/agent/protocol"
)

// 本项目的两个新增档位名（与 manager 的 ModeWorkspaceEdit / ModeReadOnly 同名）。
//
// 它们不是 claude 的权限模式，而是「沙箱 + 某个原生模式」的组合，由宿主拼出来。
// 这里再列一遍是为了让 session 层能独立折算——它是最贴近 CLI 的一层，**任何**
// 发往 CLI 的 mode 都必须经过 ClaudePermissionMode，漏一条路径就会得到一个
// `Cannot set permission mode: must be one of …`（用户截图复现过）。
const (
	modeWorkspaceEdit = "workspaceEdit"
	modeReadOnly      = "readOnly"
)

// ClaudePermissionMode 把本项目档位折算成 CLI 认识的值。
//
// 启动时（manager.createWith）与运行中切换（SetPermissionMode）两条路径都要走它：
// 前一版只在启动时折算，于是下拉里一选「仅查看」就报错——界面上的档位与 CLI 的
// 取值是两层东西，中间必须有一处统一翻译。
func ClaudePermissionMode(mode string) string {
	switch mode {
	case modeWorkspaceEdit:
		return "acceptEdits"
	case modeReadOnly:
		return "dontAsk"
	}
	return mode
}

// noteRequestedMode 记下界面要求的档位（折算前的原值）。空串表示「不记得」。
func (s *Session) noteRequestedMode(mode string) {
	s.modeMu.Lock()
	s.requestedMode = mode
	s.modeMu.Unlock()
}

// NoteLaunchMode 记下**进程启动时**用的那一档（折算前，即项目的组合档）。
//
// 由 manager 在 create 时按本次启动参数调用一次。
//
// 为什么需要它：`resolveReportedMode` 只在 `requestedMode` 非空时才折回组合档，
// 而 `requestedMode` 以前只在 `SetPermissionMode` 里赋值——也就是「用户在这次会话
// 里手动切过」才有。但**进程按记录启动**是更常见的一档：对话记着「仅查看」，
// 进程以 `--permission-mode dontAsk` + `denyWrite` 起来，CLI 之后每个回合的
// `system/init` 都报 `dontAsk`。`want` 是空串 → 原样返回 `dontAsk` → 网关
// `noteReportedPermissionMode` 把**原生值**写进 conversations.json → 下一次重开
// 按 `dontAsk` 起，`sandboxFor("dontAsk")` 返回 nil：**denyWrite 与
// autoAllowBash 整个消失，工作区变成可写**，而界面下拉仍显示「仅查看」。
//
// 这正是坑库 sandbox.md「组合档不能被原生值覆盖」要挡的那一类，原来的判据只挡了
// 「记录已经是组合档」，挡不住「记录还是空的」这个启动窗口。
func (s *Session) NoteLaunchMode(mode string) {
	s.noteRequestedMode(strings.TrimSpace(mode))
}

// resolveReportedMode 把 CLI 报回来的原生模式折回界面上的档位。
//
// 只在「报回来的值正好是上一次请求的折算结果」时才折回：那说明这就是宿主自己
// 发起的切换，界面该继续显示它选的那一档。其它来源（模型 ExitPlanMode、远端切换）
// 报的是真事实，原样返回。
func (s *Session) resolveReportedMode(reported string) string {
	s.modeMu.RLock()
	want := s.requestedMode
	s.modeMu.RUnlock()
	if want != "" && ClaudePermissionMode(want) == reported && want != reported {
		return want
	}
	return reported
}

// SetPermissionMode 切换权限模式。
//
// claude 支持**会话进行中**切换（控制协议 set_permission_mode）：实测 2.1.325
// 在接受请求后立刻回 success，并发一条 system/status 带上新的 permissionMode；
// 已经发出、正在跑的那一轮不受影响，之后的工具判定与下一次请求按新模式走。
//
// 回包必须等：取值非法时 CLI 只在回包里说明原因（"must be one of ..."），
// 丢掉回包就等于让界面永远显示「切成功了」。
//
// **本项目的组合档位在这里折算**：`workspaceEdit` / `readOnly` 是宿主拼出来的，
// CLI 一个都不认识（它只接受 acceptEdits / auto / bypassPermissions / default /
// dontAsk / plan）。折算后仍然是组合语义——沙箱配置在进程启动时已经定死，
// 切换只改「Write/Edit 这类工具按哪一档判」，这正是两档在运行期唯一可变的那一半。
func (s *Session) SetPermissionMode(mode string) error {
	if mode == "" {
		return errors.New("session: mode 为空")
	}
	// 串行化切换请求：并发切换不能让旧请求的成败清掉新请求的意图。
	s.modeReqMu.Lock()
	defer s.modeReqMu.Unlock()

	wantMode := mode
	// 记下**界面上的那一档**（折算前）：CLI 回包后跟的 system/status 带的是折算后的
	// 原生值（`dontAsk`），不是 `readOnly`。不记这一份的话，界面上那两档会在切完之后
	// 被改写成原生名——用户看到下拉从「仅查看」变成「不询问」。
	prevReq := s.requestedModeValue()
	s.noteRequestedMode(wantMode)
	mode = ClaudePermissionMode(wantMode)
	id := s.nextControlID("permmode")
	resp, err := s.request(protocol.SetPermissionMode(id, mode), id, ModeTimeout)
	if err != nil {
		// 没切成就把意图撤掉：留着它的话，之后 CLI 自己报一个恰好等于折算值的模式
		// （模型 ExitPlanMode 之类）会被误折成这个从没生效过的档位。
		s.noteRequestedMode(prevReq)
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		s.noteRequestedMode(prevReq)
		reason := resp.errText
		if reason == "" {
			reason = "claude 没有说明原因"
		}
		return fmt.Errorf("session: 切换权限模式失败: %s", reason)
	}
	return nil
}

func (s *Session) requestedModeValue() string {
	s.modeMu.RLock()
	defer s.modeMu.RUnlock()
	return s.requestedMode
}

// nextControlID 生成一次性的控制请求 id。
func (s *Session) nextControlID(prefix string) string {
	return fmt.Sprintf("ccweb-%s-%d", prefix, s.seq.Add(1))
}
