package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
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
// git 看不见的路径（仓库内被 `.gitignore` 忽略的文件、仓库外文件、非仓库目录）
// 由文件工具执行前的内容捕获兜底（turn_capture.go）；每个列出文件的轮初 / 轮末
// 内容源一起保存，供逐文件 diff（turn_diff.go）。
//
// 基线（以及第一次来问时算好的结果、内容源）随每条会话落盘到
// `<DataDir>/turn-changes/<会话 id>.json`（blob 在 `blobs/<会话 id>/`）：以前只在
// 内存里，进程重启或会话进程被空闲回收之后就没有了，界面退回工具推导——模型用
// Bash / 子代理改的文件全部消失（用户截图报过：一轮改了 20 个文件，重启后卡片
// 只剩 2 个 Write 新建的）。落盘之后刷新页面、多设备、重启、重开历史对话都能
// 拿到同一份答案；读不到 / 版本不认识时仍退回工具推导（`available:false`）。

// turnGitTimeout 是捕获/对比基线的 git 调用上限：轮末卡片不能无限等。
const turnGitTimeout = 8 * time.Second

// turnGitDirName 是轮末改动基线在数据目录下的子目录名。
//
// 独立子目录而不是塞进 conversations.json：基线是轮初仓库工作区的完整脏文件
// 清单（每仓库最多 2000 条，带每条的大小/mtime），放进对话记录会让每次
// touch / 用量写入都把整份 conversations.json 连带重写一遍。
const turnGitDirName = "turn-changes"

// turnGitFileVersion 是落盘格式的版本；认不出的版本按「没有基线」处理。
const turnGitFileVersion = 2

type turnGitEntry struct {
	cwd   string
	bases []gitctl.TurnSnapshot

	// computeMu 串行化结果计算（git 子进程可能跑好几秒）。**不要拿 entry.mu 串行化
	// 它**：entry.mu 保护的是短临界区状态，而捕获回调跑在会话读循环上——计算期间
	// 持有 entry.mu 会让下一帧的捕获卡在读循环里，连审批回包都跟着停住。
	computeMu sync.Mutex

	// budget 是本轮文件工具改前捕获的 blob 预算（基线副本与轮末内容源各有自己的预算）。
	budget turnBudget

	mu   sync.Mutex
	done bool
	// ended 表示这一轮已经结束（会话回到 ready）。只有结束后才允许计算并冻结结果：
	// 同一条会话在「刚发出 prompt、session.state=busy 还没到」的窗口里也可能收到
	// 查询（前端把新轮误判成已结束），要是在那时把轮初的空结果算出来并落盘，整轮
	// 结束后的卡片拿着它会把本轮改动全部丢掉（闪现后消失）。
	ended     bool
	result    gitctl.TurnResult
	sources   []turnFileSource
	baseFiles map[string]turnContentRef
	captures  map[string]turnContentRef
}

// turnGitFile 是一条会话落盘的「最近一轮基线 + 内容捕获 + 已算好的结果」。
//
// 基线在每轮 prompt 写进 stdin 之前写盘；轮末第一次有人来问时把算出的结果、
// 每个文件的内容源一起写回——重启后直接沿用那份结果与 diff（与内存缓存「第一次
// 来问时」同一口径，不会因为之后手动改了磁盘而把这一轮的答案改掉）。只有基线、
// 还没算过结果的条目（轮末没人开着界面就重启了）按基线现算一次。
type turnGitFile struct {
	Version   int                       `json:"version"`
	Cwd       string                    `json:"cwd"`
	Bases     []gitctl.TurnSnapshot     `json:"bases"`
	BaseFiles map[string]turnContentRef `json:"base_files,omitempty"`
	Captures  map[string]turnContentRef `json:"captures,omitempty"`
	Done      bool                      `json:"done,omitempty"`
	Result    *gitctl.TurnResult        `json:"result,omitempty"`
	Sources   []turnFileSource          `json:"sources,omitempty"`
}

// turnGitValidID 判定会话 id 能不能直接当文件名用。
//
// 与 history 的会话 id 白名单一致（字母数字与 `-`/`_`）：id 来自会话 UUID /
// `/clear` 后 CLI 给的新 id，但拼进路径前仍要挡一道，不能带路径分隔符。
func turnGitValidID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// turnGitPath 返回一条会话的落盘路径；没有数据目录或 id 不安全时返回空串
// （持久化关闭，行为退回只放内存）。
func (s *Server) turnGitPath(id string) string {
	dir := s.d.Cfg.DataDir
	if dir == "" || !turnGitValidID(id) {
		return ""
	}
	return filepath.Join(dir, turnGitDirName, id+".json")
}

// persistTurnGit 把一条会话当前的基线（及内容捕获 / 已算好的结果）落盘。
//
// 只在内存表里还是这一份条目（或内存表里没有它，即刚从磁盘恢复来算的）时才写：
// 并发的旧一轮计算晚回来时不能把用户刚发起的下一轮的基线盖回旧一轮。
// 没有基线也没有捕获（不是仓库 / git 不可用）时删掉旧文件：新一轮不能沿用上一轮
// 的结果。durable 为 false 时只做原子替换、不 fsync（捕获回调在读循环上，详见
// captureTurnPath）；基线 / 轮末结果必须 durable。
func (s *Server) persistTurnGit(id string, entry *turnGitEntry, durable bool) {
	path := s.turnGitPath(id)
	if path == "" {
		return
	}
	if entry != nil {
		s.turnGitMu.Lock()
		cur := s.turnGit[id]
		s.turnGitMu.Unlock()
		if cur != nil && cur != entry {
			return
		}
	}
	if entry == nil {
		s.removeTurnGitFile(id, path)
		return
	}
	payload := turnGitFile{Version: turnGitFileVersion, Cwd: entry.cwd, Bases: entry.bases}
	entry.mu.Lock()
	if entry.done {
		res := entry.result
		payload.Done = true
		payload.Result = &res
	}
	if len(entry.sources) > 0 {
		payload.Sources = append([]turnFileSource(nil), entry.sources...)
	}
	if len(entry.baseFiles) > 0 {
		payload.BaseFiles = make(map[string]turnContentRef, len(entry.baseFiles))
		for k, v := range entry.baseFiles {
			payload.BaseFiles[k] = v
		}
	}
	if len(entry.captures) > 0 {
		payload.Captures = make(map[string]turnContentRef, len(entry.captures))
		for k, v := range entry.captures {
			payload.Captures[k] = v
		}
	}
	entry.mu.Unlock()
	if len(payload.Bases) == 0 && len(payload.Captures) == 0 && !payload.Done {
		s.removeTurnGitFile(id, path)
		return
	}
	if err := atomicfile.WriteJSON(path, payload, atomicfile.Options{
		MkdirPerm:  0o700,
		Perm:       0o600,
		Prefix:     ".turn-changes-",
		BestEffort: !durable,
	}); err != nil {
		// 落盘失败只降级成「重启后退回工具推导」，不影响这一轮正在看的卡片。
		s.log.Printf("写入轮末 git 基线 %s 失败: %v", id, err)
	}
}

func (s *Server) removeTurnGitFile(id, path string) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		s.log.Printf("清理轮末 git 基线 %s 失败: %v", id, err)
	}
}

// loadTurnGit 从磁盘恢复一条会话的基线/结果/内容源（进程重启或会话进程回收之后
// 内存表是空的）。读不到 / 解析失败 / 版本不认识一律按「没有基线」处理。
func (s *Server) loadTurnGit(id string) *turnGitEntry {
	path := s.turnGitPath(id)
	if path == "" {
		return nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var payload turnGitFile
	if err := json.Unmarshal(b, &payload); err != nil {
		return nil
	}
	if payload.Version != turnGitFileVersion || payload.Cwd == "" {
		return nil
	}
	if len(payload.Bases) == 0 && len(payload.Captures) == 0 {
		return nil
	}
	entry := &turnGitEntry{
		cwd:       payload.Cwd,
		bases:     payload.Bases,
		baseFiles: payload.BaseFiles,
		captures:  payload.Captures,
		// 从磁盘恢复出来的条目已经没有活跃的会话在跑这一轮（进程重启 / 会话回收），
		// 允许按基线现算。
		ended:  true,
		budget: turnBudget{left: turnCaptureMaxTotalBytes},
	}
	if payload.Done && payload.Result != nil {
		entry.done = true
		entry.result = *payload.Result
		entry.sources = payload.Sources
	}
	return entry
}

// lookupTurnGit 取一条会话的轮末 git 条目：先看内存，没有再读磁盘。
//
// 磁盘上的条目**不塞回内存表**：它只在这次请求里用，内存表仍只跟本进程拍过基线
// 的会话走（会话关闭时回收）。打开多少条历史对话都不会把它撑大；算出的结果
// 直接写回磁盘，下次再问从磁盘读到 done 的那份。
func (s *Server) lookupTurnGit(id string) *turnGitEntry {
	s.turnGitMu.Lock()
	entry := s.turnGit[id]
	s.turnGitMu.Unlock()
	if entry != nil {
		return entry
	}
	return s.loadTurnGit(id)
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
	bases := s.turnRepoBases(cwd)
	entry := &turnGitEntry{
		cwd:       cwd,
		bases:     bases,
		baseFiles: make(map[string]turnContentRef),
		captures:  make(map[string]turnContentRef),
		// 新的一轮刚开始：会话回到 ready（NoteSessionState）之前不准算结果。
		ended:  false,
		budget: turnBudget{left: turnCaptureMaxTotalBytes},
	}
	// 每会话只保留最近一轮：上一轮的 blob 目录先清掉（状态文件随后被新基线覆盖）。
	s.removeTurnBlobs(id)
	// 基线里已经脏 / 未跟踪的文件：轮初内容不在 HEAD 里，先各存一份副本，供轮末
	// diff 的「改前」侧使用。用独立预算：脏工作区再多也不能吃掉本轮捕获 / 对比的额度。
	baseBudget := &turnBudget{left: turnBaseMaxTotalBytes}
	for _, b := range bases {
		for _, e := range b.Entries {
			abs := canonicalTurnPath(filepath.Join(b.Root, filepath.FromSlash(e.Path)))
			if _, dup := entry.baseFiles[abs]; dup {
				continue
			}
			entry.baseFiles[abs] = s.captureTurnContent(id, abs, baseBudget)
		}
	}
	s.turnGitMu.Lock()
	if s.turnGit == nil {
		s.turnGit = make(map[string]*turnGitEntry)
	}
	s.turnGit[id] = entry
	s.turnGitMu.Unlock()
	// 随即落盘：进程重启 / 会话进程被回收之后，轮末改动卡还能按这份基线算
	// 「这一轮改了哪些文件」。以前只在内存里，重启后卡片退回工具推导、只剩
	// Write/Edit 看得见的那几个文件。
	s.persistTurnGit(id, entry, true)
}

// noteTurnEnded 标记这条会话当前这一轮是否已经结束（会话回到 ready 为结束，
// busy / starting 为进行中）。
//
// 只改内存里的当前条目：磁盘条目在加载时本来就按「已结束」处理（见 loadTurnGit）。
func (s *Server) noteTurnEnded(id string, ended bool) {
	if id == "" {
		return
	}
	s.turnGitMu.Lock()
	entry := s.turnGit[id]
	s.turnGitMu.Unlock()
	if entry == nil {
		return
	}
	entry.mu.Lock()
	entry.ended = ended
	entry.mu.Unlock()
}

// turnGitResult 取（并缓存）这条会话最近一轮的 git 改动。
//
// 缓存的是「第一次来问时」的结果：同一轮多开几个设备/重连各问一次只跑一遍 git，
// 而且不会因为之后手动改了磁盘而把这一轮的答案改掉。算完立即写回落盘文件，
// 进程重启后直接沿用这份结果。
func (s *Server) turnGitResult(id string, entry *turnGitEntry) (*gitctl.TurnResult, bool) {
	if entry == nil {
		return nil, false
	}
	entry.mu.Lock()
	if entry.done {
		res := entry.result
		entry.mu.Unlock()
		return &res, true
	}
	if !entry.ended {
		entry.mu.Unlock()
		return nil, false
	}
	entry.mu.Unlock()

	entry.computeMu.Lock()
	defer entry.computeMu.Unlock()
	entry.mu.Lock()
	if entry.done {
		res := entry.result
		entry.mu.Unlock()
		return &res, true
	}
	if !entry.ended {
		entry.mu.Unlock()
		return nil, false
	}
	entry.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), turnGitTimeout)
	results := make([]gitctl.TurnResult, 0, len(entry.bases))
	for _, base := range entry.bases {
		res, err := gitctl.TurnChangesSince(ctx, base, entry.cwd)
		if err != nil {
			continue
		}
		results = append(results, res)
	}
	// 捕获与基线副本在算 git 期间可能还有新条目（比如最后一个工具刚回包）：到这里
	// 再取一次快照；之后不再接受新的捕获（下面置 done）。
	entry.mu.Lock()
	captures := cloneTurnRefs(entry.captures)
	baseFiles := cloneTurnRefs(entry.baseFiles)
	entry.mu.Unlock()
	if len(results) == 0 && len(captures) == 0 {
		cancel()
		return nil, false
	}
	merged := mergeTurnResults(entry.cwd, results)
	// 轮末内容源（改前 blob 读取 / 改后磁盘快照）用独立预算，不挤占改前捕获的额度。
	sourceBudget := &turnBudget{left: turnSourceMaxTotalBytes}
	// 捕获兜底：文件工具改过、git 没覆盖的路径（仓库内被忽略的文件、仓库外、
	// 非仓库目录），用「改前 / 改后」两份内容对比计入。
	s.addCapturedFiles(id, &merged, captures, sourceBudget)
	// 为每个列出的文件保存内容源（轮初 / 轮末），并据内容判定 binary / oversized。
	sources := s.buildTurnSources(ctx, id, entry.bases, baseFiles, captures, &merged, sourceBudget)
	cancel()

	entry.mu.Lock()
	entry.result = merged
	entry.sources = sources
	entry.done = true
	res := entry.result
	entry.mu.Unlock()
	s.persistTurnGit(id, entry, true)
	return &res, true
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
	sortTurnFiles(out.Files)
	recomputeTurnTotals(&out)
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
	entry := s.lookupTurnGit(id)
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
	res, ok := s.turnGitResult(id, entry)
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

// evictTurnGit 在会话进程关闭（空闲回收 / 崩溃）时只清内存表，不动落盘文件：
// 重开这条对话 / 重启服务之后轮末改动卡还要用它；内存表也不因历史会话越攒越大
// （下次请求按需从磁盘读回来）。
func (s *Server) evictTurnGit(id string) {
	if id == "" {
		return
	}
	s.turnGitMu.Lock()
	delete(s.turnGit, id)
	s.turnGitMu.Unlock()
}

// dropTurnGit 删掉一条会话的轮末 git 基线/结果/内容 blob（内存 + 落盘）。
//
// 只在对话被删除 / 清理残骸时调用；会话进程关闭走 evictTurnGit
// （落盘文件要留着，否则重启或空闲回收后卡片又退回工具推导）。
func (s *Server) dropTurnGit(id string) {
	if id == "" {
		return
	}
	s.turnGitMu.Lock()
	delete(s.turnGit, id)
	s.turnGitMu.Unlock()
	if path := s.turnGitPath(id); path != "" {
		s.removeTurnGitFile(id, path)
	}
	s.removeTurnBlobs(id)
}

// moveTurnGit 在 `/clear` 换 id 时把基线/结果/内容 blob 一起搬过去（内存 + 落盘）。
func (s *Server) moveTurnGit(from, to string) {
	if from == "" || to == "" || from == to {
		return
	}
	s.turnGitMu.Lock()
	entry, ok := s.turnGit[from]
	_, taken := s.turnGit[to]
	moved := false
	if ok {
		delete(s.turnGit, from)
		if !taken {
			s.turnGit[to] = entry
			moved = true
		}
	}
	s.turnGitMu.Unlock()

	fromPath, toPath := s.turnGitPath(from), s.turnGitPath(to)
	if fromPath == "" || toPath == "" {
		return
	}
	if taken {
		// 目标 id 已经有自己的一份：与内存分支同一口径，不覆盖目标、丢掉来源。
		s.removeTurnGitFile(from, fromPath)
		s.removeTurnBlobs(from)
		return
	}
	// 内存里没有来源（已回收 / 重启之后）时，落盘也按「目标已有就不覆盖」同一口径；
	// 内存刚搬过去的那一份则是新的，直接覆盖可能残留的目标文件。
	if !moved {
		if _, err := os.Stat(toPath); err == nil {
			s.removeTurnGitFile(from, fromPath)
			s.removeTurnBlobs(from)
			return
		}
	}
	if err := os.Rename(fromPath, toPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		s.log.Printf("迁移轮末 git 基线 %s → %s 失败: %v", from, to, err)
	}
	s.moveTurnBlobs(from, to)
}
