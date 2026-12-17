package gateway

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/gitctl"
)

// 轮末改动卡的 git 侧数据源。
//
// 卡片原来只从工具入参推导（前端的 lib/turnChanges），于是 Bash / 格式化器 /
// 子代理 / MCP 写出来的文件全都看不见，用户看到「已编辑 N 个文件」比 git 里
// 少一截。这里在每轮 prompt 发出前拍一份仓库快照，轮末前端按 session id 来问
// 「相对这份基线现在改了什么」——git 看得见的改动都算，包括途中提交掉的。
//
// 基线只放在内存里、跟着会话走：刷新页面/多设备仍能拿到（进程还在），进程重启
// 或历史对话则退回前端工具推导（`available:false`）。

// turnGitTimeout 是捕获/对比基线的 git 调用上限：轮末卡片不能无限等。
const turnGitTimeout = 8 * time.Second

type turnGitEntry struct {
	cwd  string
	base gitctl.TurnSnapshot

	mu     sync.Mutex
	done   bool
	result gitctl.TurnResult
}

// NoteTurnStart 在一条用户消息即将写进 stdin 之前拍下仓库基线。
//
// 必须**同步**拍：写进 stdin 之后模型随时可能开始改文件，晚一步基线就包含
// 了本轮自己的改动。非仓库 / git 失败时存一份不可用基线，前端自动退回工具推导。
func (s *Server) NoteTurnStart(id, cwd string) {
	if id == "" || cwd == "" {
		return
	}
	base := gitctl.TurnSnapshot{}
	if err := s.ensureCwdAuthorizedReal(cwd); err == nil && s.gitRootAllowed(cwd) == nil {
		ctx, cancel := context.WithTimeout(context.Background(), turnGitTimeout)
		snap, err := gitctl.CaptureTurnSnapshot(ctx, cwd)
		cancel()
		if err == nil {
			base = snap
		}
	}
	entry := &turnGitEntry{cwd: cwd, base: base}
	s.turnGitMu.Lock()
	if s.turnGit == nil {
		s.turnGit = make(map[string]*turnGitEntry)
	}
	s.turnGit[id] = entry
	s.turnGitMu.Unlock()
}

// turnGitResult 取（并缓存）这条会话最近一轮的 git 改动。
//
// 缓存的是「第一次来问时」的结果：同一轮多开几个设备/重连各问一次只跑一遍 git，
// 而且不会因为之后手动改了磁盘而把这一轮的答案改掉。
func (s *Server) turnGitResult(id string) (*gitctl.TurnResult, bool) {
	s.turnGitMu.Lock()
	entry := s.turnGit[id]
	s.turnGitMu.Unlock()
	if entry == nil || !entry.base.IsRepo {
		return nil, false
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.done {
		return &entry.result, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), turnGitTimeout)
	defer cancel()
	res, err := gitctl.TurnChangesSince(ctx, entry.base, entry.cwd)
	if err != nil {
		return nil, false
	}
	entry.result = res
	entry.done = true
	return &entry.result, true
}

// handleSessionTurnChanges 返回某条会话最新一轮的 git 改动。
//
// 返回 `{available:false}` 表示「没有可用基线 / 不是仓库 / git 失败」，前端
// 会退回只看工具调用（不是错误，不弹提示）。
func (s *Server) handleSessionTurnChanges(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "缺少 id", http.StatusBadRequest)
		return
	}
	s.turnGitMu.Lock()
	entry := s.turnGit[id]
	s.turnGitMu.Unlock()
	if entry == nil {
		writeJSON(w, map[string]any{"available": false})
		return
	}
	if err := s.ensureCwdAuthorizedReal(entry.cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	if err := s.gitRootAllowed(entry.cwd); err != nil {
		writeErr(w, "该目录属于一个更大的 Git 仓库，而它在授权工作区之外", http.StatusForbidden)
		return
	}
	res, ok := s.turnGitResult(id)
	if !ok {
		writeJSON(w, map[string]any{"available": false})
		return
	}
	writeJSON(w, map[string]any{
		"available": true,
		"root":      res.Root,
		"changes":   res,
	})
}

// dropTurnGit 删掉一条会话的轮末 git 基线/结果（会话关闭时调用，避免表无限增长）。
func (s *Server) dropTurnGit(id string) {
	if id == "" {
		return
	}
	s.turnGitMu.Lock()
	delete(s.turnGit, id)
	s.turnGitMu.Unlock()
}

// moveTurnGit 在 `/clear` 换 id 时把基线/结果一起搬过去。
func (s *Server) moveTurnGit(from, to string) {
	if from == "" || to == "" || from == to {
		return
	}
	s.turnGitMu.Lock()
	defer s.turnGitMu.Unlock()
	entry, ok := s.turnGit[from]
	if !ok {
		return
	}
	delete(s.turnGit, from)
	if _, taken := s.turnGit[to]; !taken {
		s.turnGit[to] = entry
	}
}
