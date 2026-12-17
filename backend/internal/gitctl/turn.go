package gitctl

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// emptyTreeOID 是空树对象的固定 hash：首次提交之前拿它当「基线 HEAD」，
// 就能让 root commit 与普通的 `git diff <from> <to>` 走同一条解析路径。
const emptyTreeOID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

// fileStamp 是一次 stat 的结果，用来判断「基线里已经脏的文件」在本轮里有没有
// 被再次动过。单靠行数判断不了：改一行内容但行数不变，增删数是 0。
type fileStamp struct {
	Size int64
	Mod  int64
}

// TurnSnapshot 是一轮开始（或结束）时的仓库工作区快照，只供「本轮改了什么」
// 的差分使用。
//
// 与 Snapshot（Git 面板的展示快照）分开：这里额外记录每个条目对应文件的
// size/mtime，才能识别「本来就脏的文件这轮又被改了一次」。字段保持最小，
// 不往面板 API 的 JSON 里加东西。
type TurnSnapshot struct {
	IsRepo  bool
	Root    string
	Head    string
	Entries []StatusEntry
	stamps  map[string]fileStamp
}

// TurnFile 是「本轮改过的文件」里的一行。
type TurnFile struct {
	// Path 是绝对路径（工作区内的文件按会话 cwd 拼出来，保留 cwd 的写法）。
	Path string `json:"path"`
	// Display 是卡片上显示的写法：工作区内折成相对路径，工作区外保持绝对路径。
	Display string `json:"display"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
	Created bool   `json:"created,omitempty"`
}

// TurnResult 是一轮结束时的净改动汇总（与前端 lib/turnChanges.TurnChanges 同构）。
type TurnResult struct {
	Root string `json:"root"`
	// Roots 是本轮跟踪的全部仓库根。会话 cwd 不是仓库、其下挂着多个仓库时
	// （工作区根目录开会话），每个仓库各拍一份基线、结果合并到同一个 TurnResult；
	// Root 在只有一个仓库时等于它，多个仓库时为空串。
	Roots   []string   `json:"roots,omitempty"`
	Cwd     string     `json:"cwd"`
	Files   []TurnFile `json:"files"`
	Total   int        `json:"total"`
	Added   int        `json:"added"`
	Removed int        `json:"removed"`
	Created int        `json:"created"`
}

// CaptureTurnSnapshot 记录仓库当前状态（含未跟踪文件）。
//
// cwd 不在仓库里时返回 IsRepo=false（不是错误）——调用方据此退回工具调用推导。
func CaptureTurnSnapshot(ctx context.Context, cwd string) (TurnSnapshot, error) {
	st, err := ReadStatus(ctx, cwd)
	if err != nil {
		return TurnSnapshot{}, err
	}
	if !st.IsRepo {
		return TurnSnapshot{IsRepo: false}, nil
	}
	snap := TurnSnapshot{IsRepo: true, Root: st.Root, Head: st.Head, Entries: st.Entries}
	for _, e := range st.Entries {
		if snap.stamps == nil {
			snap.stamps = make(map[string]fileStamp)
		}
		info, err := os.Stat(filepath.Join(st.Root, filepath.FromSlash(e.Path)))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		snap.stamps[e.Path] = fileStamp{Size: info.Size(), Mod: info.ModTime().UnixNano()}
	}
	return snap, nil
}

// TurnChangesSince 计算「从 base 这一轮到当前磁盘」的净文件改动。
//
// 口径比工具入参推导宽得多：Bash / 格式化器 / 子代理 / MCP 改的文件都在 git 的
// 视野里。三段合并：
//  1. 本轮提交（HEAD 前进）：`git diff base.Head end.Head`；
//  2. 轮末仍未提交的跟踪文件：与 baseline 的 status 条目比较，只算「新出现的」
//     或「跟 baseline 不一样的」，行数取差值；
//  3. 轮末新出现的未跟踪文件：行数按文件内容数，标为新建。
//
// 本来就脏、这一轮没动过的文件会被第 2 步跳过（和 DSH 轮初/轮末净差异同一条口径）。
func TurnChangesSince(ctx context.Context, base TurnSnapshot, cwd string) (TurnResult, error) {
	res := TurnResult{Cwd: cwd, Files: []TurnFile{}}
	if !base.IsRepo || base.Root == "" {
		return res, errors.New("git: 基线不是仓库")
	}
	// 轮末快照按基线记录的仓库根去拍：cwd 可能只是装着仓库的工作区目录
	// （不在任何仓库里），只有仓库根才能读出 status；路径显示仍按 cwd 折相对。
	end, err := CaptureTurnSnapshot(ctx, base.Root)
	if err != nil {
		return TurnResult{}, err
	}
	if !end.IsRepo || end.Root != base.Root {
		return TurnResult{}, errors.New("git: 仓库在回合期间不可用或发生了移动")
	}
	res.Root = end.Root
	res.Roots = []string{end.Root}

	baseByPath := make(map[string]StatusEntry, len(base.Entries))
	for _, e := range base.Entries {
		baseByPath[e.Path] = e
	}

	type acc struct {
		added   int
		removed int
		created bool
	}
	out := make(map[string]*acc)
	add := func(path string, added, removed int, created bool) {
		if path == "" {
			return
		}
		cur := out[path]
		if cur == nil {
			cur = &acc{}
			out[path] = cur
		}
		cur.added += added
		cur.removed += removed
		if created {
			cur.created = true
		}
	}

	committed := make(map[string]bool)
	if base.Head != end.Head && end.Head != "" {
		from := base.Head
		if from == "" {
			from = emptyTreeOID
		}
		rawNum, err := run(ctx, end.Root, "diff", "--numstat", "-z", "--no-ext-diff",
			"--find-renames", "--end-of-options", from, end.Head)
		if err != nil {
			return TurnResult{}, err
		}
		counts := parseNumstat(rawNum)
		createdPaths := map[string]bool{}
		if rawNS, err := run(ctx, end.Root, "diff", "--name-status", "-z",
			"--find-renames", "--end-of-options", from, end.Head); err == nil {
			createdPaths = parseAddedPaths(rawNS)
		}
		for path, c := range counts {
			committed[path] = true
			_, baseHad := baseByPath[path]
			created := createdPaths[path] && !baseHad
			add(path, c.Additions, c.Deletions, created)
		}
	}

	for _, e := range end.Entries {
		path := e.Path
		if committed[path] {
			// 提交之后工作区又改了一次：把剩下的未提交增删叠上去。
			aw, rw := entryCounts(e, end)
			add(path, aw, rw, false)
			continue
		}
		b, hadBase := baseByPath[path]
		if hadBase {
			if sameStatusEntry(b, e, base, end) {
				continue
			}
			aw, rw := deltaCounts(b, e, base, end)
			add(path, aw, rw, false)
			continue
		}
		aw, rw := entryCounts(e, end)
		created := e.XY == "??" || strings.HasPrefix(e.XY, "A")
		add(path, aw, rw, created)
	}

	// 基线段里出现、轮末消失且没有进入提交的文件：内容被还原/撤销了，净差异为 0。
	// 不显式处理即可（out 只由 end 条目与提交 diff 填）。

	paths := make([]string, 0, len(out))
	for path := range out {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, rel := range paths {
		a := out[rel]
		path, display := turnFilePaths(end.Root, cwd, rel)
		res.Files = append(res.Files, TurnFile{
			Path:    path,
			Display: display,
			Added:   a.added,
			Removed: a.removed,
			Created: a.created,
		})
		res.Added += a.added
		res.Removed += a.removed
		if a.created {
			res.Created++
		}
	}
	res.Total = len(res.Files)
	return res, nil
}

// turnFilePaths 把仓库相对的路径换成「绝对路径 + 卡片显示路径」。
//
// cwd 可能是软链（工作区写成别名路径时）：git 报的 root 往往是真实路径，所以
// 比较前先把两边都解析成真实路径，再把结果拼回调用方传进来的 cwd 写法——
// 这样与工具调用里模型看到的路径是同一个字符串，前端合并时不会把同一个文件
// 算成两行。
func turnFilePaths(root, cwd, rel string) (path, display string) {
	target := filepath.Join(root, filepath.FromSlash(rel))
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return target, filepath.ToSlash(target)
	}
	realCwd, err := filepath.EvalSymlinks(cwdAbs)
	if err != nil {
		realCwd = cwdAbs
	}
	realTarget := target
	if realRoot, err := filepath.EvalSymlinks(root); err == nil {
		realTarget = filepath.Join(realRoot, filepath.FromSlash(rel))
	}
	if relToCwd, err := filepath.Rel(realCwd, realTarget); err == nil &&
		relToCwd != ".." && !strings.HasPrefix(relToCwd, ".."+string(os.PathSeparator)) {
		return filepath.Join(cwdAbs, relToCwd), filepath.ToSlash(relToCwd)
	}
	return target, filepath.ToSlash(target)
}

func totalCounts(e StatusEntry) LineCounts {
	var c LineCounts
	if e.Staged != nil {
		c.Additions += e.Staged.Additions
		c.Deletions += e.Staged.Deletions
		c.Binary = c.Binary || e.Staged.Binary
	}
	if e.Unstaged != nil {
		c.Additions += e.Unstaged.Additions
		c.Deletions += e.Unstaged.Deletions
		c.Binary = c.Binary || e.Unstaged.Binary
	}
	return c
}

func hasCounts(e StatusEntry) bool {
	return e.Staged != nil || e.Unstaged != nil
}

// entryCounts 取这条 status 条目的增删行数；未跟踪文件没有 numstat，自己数行。
func entryCounts(e StatusEntry, snap TurnSnapshot) (int, int) {
	if hasCounts(e) {
		c := totalCounts(e)
		return c.Additions, c.Deletions
	}
	if e.XY == "??" {
		return lineCountFile(filepath.Join(snap.Root, filepath.FromSlash(e.Path))), 0
	}
	return 0, 0
}

func sameStatusEntry(b, e StatusEntry, base, end TurnSnapshot) bool {
	if b.XY != e.XY {
		return false
	}
	bs, bok := base.stamps[b.Path]
	es, eok := end.stamps[e.Path]
	if bok != eok {
		return false
	}
	if bok && bs != es {
		return false
	}
	if b.XY == "??" {
		return true
	}
	return totalCounts(b) == totalCounts(e)
}

// deltaCounts 是「一个 baseline 里已经脏的文件，本轮又改了一遍」的增量。
func deltaCounts(b, e StatusEntry, base, end TurnSnapshot) (int, int) {
	if b.XY == "??" && e.XY == "??" {
		// 之前就未跟踪的文件被改了：没有旧行数可减，按当前整份内容报新增。
		return lineCountFile(filepath.Join(end.Root, filepath.FromSlash(e.Path))), 0
	}
	ba, br := entryCounts(b, base)
	ea, er := entryCounts(e, end)
	da, dr := ea-ba, er-br
	if da < 0 {
		da = 0
	}
	if dr < 0 {
		dr = 0
	}
	// 行数没变但内容变了（同长度替换）：行数报 0 也没关系，文件本身已经算进来了。
	return da, dr
}

// parseAddedPaths 从 `git diff --name-status -z` 的输出里取出新增（A）的路径。
func parseAddedPaths(raw string) map[string]bool {
	out := make(map[string]bool)
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		status := tokens[i]
		if status == "" {
			continue
		}
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			// rename/copy 后面跟两个路径（old、new），都不是新增。
			i += 2
			continue
		}
		if i+1 >= len(tokens) {
			break
		}
		path := tokens[i+1]
		i++
		if strings.HasPrefix(status, "A") {
			out[path] = true
		}
	}
	return out
}

// lineCountFile 数一个文本文件的行数（无结尾换行的最后一行也算一行）。
//
// 未跟踪文件没有 numstat 可读。二进制（含 NUL）或超大文件返回 0：卡片仍会列出
// 这个文件，只是不显示增删行——不能为了数行把一份几百 MB 的产物整个读进内存。
func lineCountFile(path string) int {
	const maxScan = 4 << 20
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()
	buf := make([]byte, 32*1024)
	lines := 0
	last := byte(0)
	any := false
	total := 0
	for {
		n, err := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			for _, b := range chunk {
				if b == 0 {
					return 0
				}
				if b == '\n' {
					lines++
				}
			}
			last = chunk[n-1]
			any = true
			total += n
			if total > maxScan {
				return 0
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return 0
		}
	}
	if any && last != '\n' {
		lines++
	}
	return lines
}
