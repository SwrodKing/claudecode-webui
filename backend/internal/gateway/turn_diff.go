package gateway

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"ccweb/backend/internal/gitctl"
)

// 轮末改动卡的「改前 / 改后」内容源与逐文件 diff 接口。
//
// 每条列出的文件在轮末算结果时保存两份内容引用（`turnFileSource`）：
//   - Before：轮初内容——基线里已经脏 / 未跟踪的文件用轮初拍下的副本（`baseFiles`）；
//     干净跟踪文件用 `base.Head` 里的 blob（`gitctl.ReadBlobAt`）；被忽略的文件与
//     仓库外文件用文件工具执行前拍下的捕获（`captures`）；新建文件是 absent。
//   - After：轮末磁盘上的当前内容（算结果那一刻拍下，之后手动再改磁盘不影响这份答案）。
//
// 保存内容而不是只存行数，是为了让卡片点开能看「这一轮改成了什么样」（对齐 DSH 的
// `workspaceChanges.diff`），而不是打开磁盘上可能早已被后续轮次改写过的当前文件。

// turnFileSource 是一个列出文件的轮初 / 轮末内容引用（与 Result.Files 按下标对齐）。
type turnFileSource struct {
	Path   string         `json:"path"`
	Before turnContentRef `json:"before"`
	After  turnContentRef `json:"after"`
}

func cloneTurnRefs(in map[string]turnContentRef) map[string]turnContentRef {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]turnContentRef, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// addCapturedFiles 把文件工具改过、git 侧没覆盖的路径并进结果。
//
// 覆盖范围：仓库内被 `.gitignore` 忽略的文件、仓库外文件、非仓库目录。已被 git
// 列出的路径不重复（以 git 的净增删为准）。改前改后内容相同（含都不存在）的跳过。
func (s *Server) addCapturedFiles(id string, merged *gitctl.TurnResult, captures map[string]turnContentRef, sourceBudget *turnBudget) {
	if len(captures) == 0 {
		return
	}
	cwd := merged.Cwd
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		cwdAbs = cwd
	}
	realCwd := canonicalTurnPath(cwd)
	seen := make(map[string]bool, len(merged.Files))
	for _, f := range merged.Files {
		seen[canonicalTurnPath(f.Path)] = true
	}
	for canonical, before := range captures {
		if seen[canonical] {
			continue
		}
		after := s.captureTurnContent(id, canonical, sourceBudget)
		if sameTurnContentRef(before, after) {
			continue
		}
		path, display := turnCapturePaths(cwd, cwdAbs, realCwd, canonical)
		file := gitctl.TurnFile{Path: path, Display: display, Created: before.Kind == turnRefAbsent}
		if isTextTurnRef(before) && isTextTurnRef(after) {
			beforeText, _, berr := s.readTurnRef(id, before)
			afterText, _, aerr := s.readTurnRef(id, after)
			if berr == nil && aerr == nil {
				d := diffTurnText(beforeText, afterText)
				file.Added, file.Removed = d.Added, d.Deleted
			}
		}
		merged.Files = append(merged.Files, file)
	}
	sortTurnFiles(merged.Files)
	recomputeTurnTotals(merged)
}

// buildTurnSources 为结果里的每个文件保存轮初 / 轮末内容引用，并据内容标记
// binary / oversized（标了之后增删行归零，卡片上不显示 +0 −0）。
func (s *Server) buildTurnSources(
	ctx context.Context,
	id string,
	bases []gitctl.TurnSnapshot,
	baseFiles, captures map[string]turnContentRef,
	merged *gitctl.TurnResult,
	sourceBudget *turnBudget,
) []turnFileSource {
	sources := make([]turnFileSource, len(merged.Files))
	for i := range merged.Files {
		f := &merged.Files[i]
		canonical := canonicalTurnPath(f.Path)
		before := s.turnBeforeRef(ctx, id, bases, baseFiles, captures, canonical, sourceBudget)
		after := s.captureTurnContent(id, canonical, sourceBudget)
		sources[i] = turnFileSource{Path: f.Path, Before: before, After: after}
		switch {
		case before.Kind == turnRefOversized || after.Kind == turnRefOversized:
			f.Oversized = true
			f.Binary = false
			f.Added, f.Removed = 0, 0
		case before.Kind == turnRefBinary || after.Kind == turnRefBinary:
			f.Binary = true
			f.Added, f.Removed = 0, 0
		}
	}
	recomputeTurnTotals(merged)
	return sources
}

// turnBeforeRef 解析一个文件在轮初的内容引用。
func (s *Server) turnBeforeRef(
	ctx context.Context,
	id string,
	bases []gitctl.TurnSnapshot,
	baseFiles, captures map[string]turnContentRef,
	canonical string,
	sourceBudget *turnBudget,
) turnContentRef {
	// 基线里已经脏 / 未跟踪的文件：轮初拍下的副本就是它们在本轮开始前的内容。
	if ref, ok := baseFiles[canonical]; ok {
		return ref
	}
	// 基线时干净跟踪的文件：轮初内容就是 base.Head 里的 blob（提交之后对象仍在）。
	if repo, rel, ok := turnRepoForPath(bases, canonical); ok && repo.Head != "" {
		blob, err := gitctl.ReadBlobAt(ctx, repo.Root, repo.Head, rel, turnDiffMaxFileBytes)
		if err == nil && blob.Exists {
			return s.turnBlobRef(id, blob, sourceBudget)
		}
	}
	// 仓库内被忽略的文件 / 仓库外文件 / 非仓库目录：用文件工具执行前的捕获。
	if ref, ok := captures[canonical]; ok {
		return ref
	}
	return turnContentRef{Kind: turnRefAbsent}
}

// turnRepoForPath 找出包含 canonical 路径的基线仓库（返回仓库快照与仓库相对路径）。
func turnRepoForPath(bases []gitctl.TurnSnapshot, canonical string) (gitctl.TurnSnapshot, string, bool) {
	for _, b := range bases {
		if !b.IsRepo || b.Root == "" {
			continue
		}
		realRoot := canonicalTurnPath(b.Root)
		rel, err := filepath.Rel(realRoot, canonical)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			continue
		}
		return b, rel, true
	}
	return gitctl.TurnSnapshot{}, "", false
}

// turnBlobRef 把 git 读出的 blob 转成内容引用（写进 blob 存储，供重启后 diff 使用）。
func (s *Server) turnBlobRef(id string, blob gitctl.TurnBlob, sourceBudget *turnBudget) turnContentRef {
	if !blob.Exists {
		return turnContentRef{Kind: turnRefAbsent}
	}
	if blob.Oversized {
		return turnContentRef{Kind: turnRefOversized}
	}
	if blob.Binary {
		return turnContentRef{Kind: turnRefBinary}
	}
	return s.storeTurnBlob(id, blob.Content, sourceBudget)
}

// turnCapturePaths 按会话 cwd 的写法折出绝对路径与显示路径（与 turnFilePaths 同口径）。
func turnCapturePaths(cwd, cwdAbs, realCwd, canonical string) (path, display string) {
	if rel, err := filepath.Rel(realCwd, canonical); err == nil &&
		rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return filepath.Join(cwdAbs, rel), filepath.ToSlash(rel)
	}
	return canonical, filepath.ToSlash(canonical)
}

func sortTurnFiles(files []gitctl.TurnFile) {
	sort.Slice(files, func(i, j int) bool {
		if files[i].Display != files[j].Display {
			return files[i].Display < files[j].Display
		}
		return files[i].Path < files[j].Path
	})
}

func recomputeTurnTotals(res *gitctl.TurnResult) {
	res.Total = len(res.Files)
	res.Added, res.Removed, res.Created = 0, 0, 0
	for _, f := range res.Files {
		if f.Created {
			res.Created++
		}
		if f.Binary || f.Oversized {
			continue
		}
		res.Added += f.Added
		res.Removed += f.Removed
	}
}

// handleSessionTurnDiff 返回某条会话最新一轮里第 index 个文件的轮初 ↔ 轮末对比。
//
// 响应与 DSH 的 `WorkspaceFileDiff` 同构：
//   - `{kind:"text", path, display, before, after, hunks, coarse}`
//   - `{kind:"binary"|"oversized"|"unavailable", path, display}`
func (s *Server) handleSessionTurnDiff(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "缺少 id", http.StatusBadRequest)
		return
	}
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	rawIndex := strings.TrimSpace(r.URL.Query().Get("index"))
	if rawPath == "" && rawIndex == "" {
		writeErr(w, "缺少 path", http.StatusBadRequest)
		return
	}
	entry := s.lookupTurnGit(id)
	if entry == nil {
		writeJSON(w, map[string]any{"kind": "unavailable", "path": rawPath})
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
	if _, ok := s.turnGitResult(id, entry); !ok {
		writeJSON(w, map[string]any{"kind": "unavailable", "path": rawPath})
		return
	}
	entry.mu.Lock()
	files := append([]gitctl.TurnFile(nil), entry.result.Files...)
	sources := append([]turnFileSource(nil), entry.sources...)
	entry.mu.Unlock()

	// 按**路径**定位，不用前端列表下标：前端的列表经过 mergeTurnChanges（合并仓库外
	// 的工具推导文件）与 omitGoneFiles（删掉 404 的已删文件）后，下标与后端
	// `entry.result.Files` 不再对应，按下标会打开错的文件的 diff。
	idx := -1
	if rawPath != "" {
		target := rawPath
		if !filepath.IsAbs(target) {
			target = filepath.Join(entry.cwd, target)
		}
		canonicalTarget := canonicalTurnPath(target)
		for i := range files {
			if files[i].Path == rawPath || canonicalTurnPath(files[i].Path) == canonicalTarget {
				idx = i
				break
			}
		}
		if idx < 0 {
			writeJSON(w, map[string]any{"kind": "unavailable", "path": rawPath, "display": rawPath})
			return
		}
	} else {
		parsed, err := strconv.Atoi(rawIndex)
		if err != nil || parsed < 0 {
			writeErr(w, "index 不合法", http.StatusBadRequest)
			return
		}
		idx = parsed
	}
	if idx >= len(files) || idx >= len(sources) || sources[idx].Path != files[idx].Path {
		writeJSON(w, map[string]any{"kind": "unavailable", "path": rawPath})
		return
	}
	file := files[idx]
	src := sources[idx]
	writeUnavailable := func() {
		writeJSON(w, map[string]any{"kind": "unavailable", "path": file.Path, "display": file.Display})
	}
	switch {
	case src.Before.Kind == turnRefOversized || src.After.Kind == turnRefOversized:
		writeJSON(w, map[string]any{"kind": "oversized", "path": file.Path, "display": file.Display})
		return
	case src.Before.Kind == turnRefBinary || src.After.Kind == turnRefBinary:
		writeJSON(w, map[string]any{"kind": "binary", "path": file.Path, "display": file.Display})
		return
	}
	if !isTextTurnRef(src.Before) || !isTextTurnRef(src.After) {
		writeUnavailable()
		return
	}
	beforeText, beforeExists, err := s.readTurnRef(id, src.Before)
	if err != nil {
		writeUnavailable()
		return
	}
	afterText, afterExists, err := s.readTurnRef(id, src.After)
	if err != nil {
		writeUnavailable()
		return
	}
	diff := diffTurnText(beforeText, afterText)
	writeJSON(w, map[string]any{
		"kind":    "text",
		"path":    file.Path,
		"display": file.Display,
		"before":  beforeExists,
		"after":   afterExists,
		"hunks":   diff.Hunks,
		"coarse":  diff.Coarse,
	})
}
