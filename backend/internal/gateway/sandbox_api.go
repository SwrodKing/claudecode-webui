package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"time"
)

// 命令沙箱依赖（bubblewrap）的两条路由。
//
// 开关本身是设置项（PUT /api/settings 的 sandbox_enabled），这里只回答两件事：
// 「这台机器上装没装、能不能跑」与「帮我装一个」。分开的理由是：装了没装属于
// 环境事实，与用户的选择是两码事——界面上「开关」与「依赖」必须能各说各话，
// 否则「沙箱开着但起不来」这种状态在界面上无处可表达。
//
// 两条都挂 s.authed：它们会 spawn 系统命令、往数据目录写可执行文件。

// handleSandboxStatus 返回 bwrap 的探测结果。
func (s *Server) handleSandboxStatus(w http.ResponseWriter, r *http.Request) {
	if s.d.Sandbox == nil {
		writeErr(w, "命令沙箱未启用", http.StatusServiceUnavailable)
		return
	}
	// 探测会 spawn 一次 `bwrap --version`，给它一个上限：正常的 bwrap 是毫秒级，
	// 卡住说明二进制有问题，不该让一次设置页打开挂在那里。
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	writeJSON(w, s.d.Sandbox.Probe(ctx))
}

// handleSandboxInstall 下载并安装托管 bwrap（同步完成，只有 47KB）。
//
// 与内置浏览器不同，这里**不做后台任务 + 轮询**：bwrap 是单个 47KB 的二进制，
// 下载 + 解包 + 自检实测 0.14 秒。为它摆一套进度状态机不划算，而同步返回还能让
// 界面一次拿到最终结论（装完立刻能不能用）。
func (s *Server) handleSandboxInstall(w http.ResponseWriter, r *http.Request) {
	if s.d.Sandbox == nil {
		writeErr(w, "命令沙箱未启用", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	st, err := s.d.Sandbox.Install(ctx)
	if err != nil {
		// 失败时把探测结果一起回：界面据此显示「为什么不可用」，而不是只有一句话。
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error":   err.Error(),
			"sandbox": st,
		})
		return
	}
	writeJSON(w, st)
}
