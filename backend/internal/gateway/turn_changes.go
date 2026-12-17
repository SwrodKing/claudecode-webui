package gateway

import (
	"context"
	"net/http"
	"sort"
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
// 会话 cwd 不一定就是仓库：常见部署把会话开在工作区根，仓库在子目录里（Git 面板
// 也是按「工作区里的多个仓库」列的）。所以基线按仓库拍成一组——cwd 在仓库里时
// 只跟那一个，cwd 不在仓库里时像 Git 面板一样向下找工作区里的顶层仓库。
//
// 基线只放在内存里、跟着会话走：刷新页面/多设备仍能拿到（进程还在），进程重启
// 或历史对话则退回前端工具推导（`available:false`）。

// turnGitTimeout 是捕获/对比基线的 git 调用上限：轮末卡片不能无限等。
const turnGitTimeout = 8 * time.Second

type turnGitEntry struct {
	cwd   string
	bases []gitctl.TurnSnapshot

	mu     sync.Mutex
	done   bool
	result gitctl.TurnResult
}

// turnRepoBases 拍下会话 cwd 对应的一组仓库基线。
//
// 两种形态：
//   - cwd 落在仓库里（仓库根或子目录）：只跟 EnclosingRepo 那一个仓库；
//   - cwd 不在任何仓库里、而是装着仓库的工作区根：按 Git 面板同一口径从授权
//     工作区向下找顶层仓库，每个仓库各拍一份。以前这里只对 cwd 跑一次
//     ReadStatus，工作区根会话被当成「不是仓库」，整轮退回工具推导，Bash /
//     子代理改的文件又全漏掉。
//
// 嵌套仓库不在这里拍：外层仓库的 status 会对它报一条目录级条目，再拍一份会把
// 同一个改动报两遍；会话真开在嵌套仓库里时 EnclosingRepo 会直接命中它。
func (s *Server) turnRepoBases(cwd string) []gitctl.TurnSnapshot {
	if err := s.ensureCwdAuthorizedReal(cwd); err != nil {
		return nil
	}
	if err := s.gitRootAllowed(cwd); err != nil {
		return nil
	}
	var roots []string
	if root := gitctl.EnclosingRepo(cwd); root != "" {
		roots = append(roots, root)
	} else {
		scanRoot := cwd
		if s.d.Workspaces != nil {
			if root := s.d.Workspaces.Containing(cwd); root != "" {
				scanRoot = root
			}
		}
		repos, err := gitctl.FindRepos(scanRoot, 0)
		if err != nil {
			return nil
		}
		for _, r := range repos {
			if r.Nested {
				continue
			}
			if err := s.ensureCwdAuthorizedReal(r.Root); err != nil {
				continue
			}
			roots = append(roots, r.Root)
		}
	}
	if len(roots) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), turnGitTimeout)
	defer cancel()
	// 多个仓库并发拍，共享同一个超时；最多 4 个 git 进程同时跑。
	bases := make([]gitctl.TurnSnapshot, len(roots))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, root := range roots {
		wg.Add(1)
		go func(i int, root string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()
			snap, err := gitctl.CaptureTurnSnapshot(ctx, root)
			if err == nil && snap.IsRepo {
				bases[i] = snap
			}
		}(i, root)
	}
	wg.Wait()
	out := make([]gitctl.TurnSnapshot, 0, len(bases))
	for _, b := range bases {
		if b.IsRepo {
			out = append(out, b)
		}
	}
	return out
}

// NoteTurnStart 在一条用户消息即将写进 stdin 之前拍下仓库基线。
//
// 必须**同步**拍：写进 stdin 之后模型随时可能开始改文件，晚一步基线就包含
// 了本轮自己的改动。非仓库 / git 失败时存一份不可用基线，前端自动退回工具推导。
func (s *Server) NoteTurnStart(id, cwd string) {
	if id == "" || cwd == "" {
		return
	}
	entry := &turnGitEntry{cwd: cwd, bases: s.turnRepoBases(cwd)}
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
	if entry == nil || len(entry.bases) == 0 {
		return nil, false
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.done {
		return &entry.result, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), turnGitTimeout)
	defer cancel()
	results := make([]gitctl.TurnResult, 0, len(entry.bases))
	for _, base := range entry.bases {
		res, err := gitctl.TurnChangesSince(ctx, base, entry.cwd)
		if err != nil {
			continue
		}
		results = append(results, res)
	}
	if len(results) == 0 {
		return nil, false
	}
	entry.result = mergeTurnResults(entry.cwd, results)
	entry.done = true
	return &entry.result, true
}

// mergeTurnResults 把多个仓库的轮末改动合成前端要的一份 TurnResult。
//
// 路径已经由 TurnChangesSince 按会话 cwd 折好；这里只做去重（同一路径以先到的
// 仓库为准）、排序与汇总重算。Roots 只记成功算出结果的仓库——前端据此判断
// 「仓库内的工具推导是否已被 git 覆盖」，失败的仓库仍允许工具推导兜底。
func mergeTurnResults(cwd string, results []gitctl.TurnResult) gitctl.TurnResult {
	out := gitctl.TurnResult{Cwd: cwd, Files: []gitctl.TurnFile{}, Roots: []string{}}
	seen := make(map[string]bool)
	for _, r := range results {
		if r.Root != "" {
			out.Roots = append(out.Roots, r.Root)
		}
		for _, f := range r.Files {
			key := f.Path
			if key == "" {
				key = f.Display
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			out.Files = append(out.Files, f)
		}
	}
	sort.Slice(out.Files, func(i, j int) bool {
		if out.Files[i].Display != out.Files[j].Display {
			return out.Files[i].Display < out.Files[j].Display
		}
		return out.Files[i].Path < out.Files[j].Path
	})
	for _, f := range out.Files {
		out.Added += f.Added
		out.Removed += f.Removed
		if f.Created {
			out.Created++
		}
	}
	out.Total = len(out.Files)
	if len(out.Roots) == 1 {
		out.Root = out.Roots[0]
	}
	return out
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
		"roots":     res.Roots,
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
