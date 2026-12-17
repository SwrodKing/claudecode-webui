package gitctl

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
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

// turnStampFile 是 fileStamp 的落盘形态（大小 + mtime，纳秒）。
type turnStampFile struct {
	Size int64 `json:"size"`
	Mod  int64 `json:"mod"`
}

// turnSnapshotFile 是 TurnSnapshot 的落盘形态（网关把轮初基线写进数据目录，
// 进程重启 / 会话进程回收之后还能接着算轮末改动）。
//
// `stamps` 在 TurnSnapshot 里是未导出字段：默认的 JSON 编码会把它整块丢掉，
// 而 `worktreeSameAsBase` 正靠它区分「基线里本来就脏、本轮没动过的文件」和
// 「本轮又改了一遍的文件」。丢了 stamp 的基线在重启后会把上一轮留下的脏改动
// 误当成这一轮的编辑（或把同长度替换当成没动过），所以落盘形态必须带上它。
type turnSnapshotFile struct {
	IsRepo  bool                     `json:"is_repo"`
	Root    string                   `json:"root,omitempty"`
	Head    string                   `json:"head,omitempty"`
	Entries []StatusEntry            `json:"entries"`
	Stamps  map[string]turnStampFile `json:"stamps,omitempty"`
}

// MarshalJSON 按落盘形态编码 TurnSnapshot（含未导出的 stamps）。
func (t TurnSnapshot) MarshalJSON() ([]byte, error) {
	f := turnSnapshotFile{
		IsRepo:  t.IsRepo,
		Root:    t.Root,
		Head:    t.Head,
		Entries: t.Entries,
	}
	if len(t.stamps) > 0 {
		f.Stamps = make(map[string]turnStampFile, len(t.stamps))
		for p, s := range t.stamps {
			f.Stamps[p] = turnStampFile{Size: s.Size, Mod: s.Mod}
		}
	}
	return json.Marshal(f)
}

// UnmarshalJSON 从落盘形态恢复 TurnSnapshot（含未导出的 stamps）。
func (t *TurnSnapshot) UnmarshalJSON(data []byte) error {
	var f turnSnapshotFile
	if err := json.Unmarshal(data, &f); err != nil {
		return err
	}
	t.IsRepo = f.IsRepo
	t.Root = f.Root
	t.Head = f.Head
	t.Entries = f.Entries
	t.stamps = nil
	if len(f.Stamps) > 0 {
		t.stamps = make(map[string]fileStamp, len(f.Stamps))
		for p, s := range f.Stamps {
			t.stamps[p] = fileStamp{Size: s.Size, Mod: s.Mod}
		}
	}
	return nil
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
	// Binary / Oversized 来自内容探测（网关在轮末拍「改前/改后」内容时判定）：
	// 二进制或超过对比上限的文件没有可读文本差异，卡片上标出来而不是显示 +0 −0。
	Binary    bool `json:"binary,omitempty"`
	Oversized bool `json:"oversized,omitempty"`
}

// TurnBlob 是按提交号读取的一份文件内容。
type TurnBlob struct {
	// Exists 为 false 表示该提交下没有这个路径（新建 / 未跟踪 / 被忽略）。
	Exists bool
	// Oversized 表示内容超过调用方给的上限，Content 为空。
	Oversized bool
	// Binary 表示内容开头有 NUL 字节，Content 为空。
	Binary bool
	// Content 只在普通文本时非空。
	Content []byte
}

// ReadBlobAt 读取仓库在 rev 提交下 rel 路径的完整内容。
//
// 用于轮末改动卡的「轮初 ↔ 轮末」对比：基线干净的文件在轮初的内容就是 base.Head
// 里的那一份（提交之后对象仍在仓库里），不需要在轮初额外复制。
// 路径不存在、提交号为空都按「不存在」返回，不算错误；超过 maxBytes 返回 Oversized。
func ReadBlobAt(ctx context.Context, root, rev, rel string, maxBytes int64) (TurnBlob, error) {
	if root == "" || rev == "" || rel == "" {
		return TurnBlob{}, nil
	}
	spec := rev + ":" + filepath.ToSlash(rel)
	sizeRaw, err := run(ctx, root, "cat-file", "-s", spec)
	if err != nil {
		// 该提交里没有这个路径（未跟踪 / 被忽略 / 新建）不是失败：按不存在处理。
		return TurnBlob{}, nil
	}
	size, err := strconv.ParseInt(strings.TrimSpace(sizeRaw), 10, 64)
	if err != nil {
		return TurnBlob{}, nil
	}
	if maxBytes > 0 && size > maxBytes {
		return TurnBlob{Exists: true, Oversized: true}, nil
	}
	raw, err := run(ctx, root, "cat-file", "blob", spec)
	if err != nil {
		return TurnBlob{}, err
	}
	content := []byte(raw)
	probe := content
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	if bytes.IndexByte(probe, 0) >= 0 {
		return TurnBlob{Exists: true, Binary: true}, nil
	}
	return TurnBlob{Exists: true, Content: content}, nil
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
		binary  bool
	}
	out := make(map[string]*acc)
	add := func(path string, added, removed int, created, binary bool) {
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
		if binary {
			cur.binary = true
		}
	}
	entryBinary := func(e StatusEntry) bool { return totalCounts(e).Binary }

	var commitCounts map[string]*LineCounts
	createdPaths := map[string]bool{}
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
		commitCounts = parseNumstat(rawNum)
		if rawNS, err := run(ctx, end.Root, "diff", "--name-status", "-z",
			"--find-renames", "--end-of-options", from, end.Head); err == nil {
			createdPaths = parseAddedPaths(rawNS)
		}
	}

	endByPath := make(map[string]StatusEntry, len(end.Entries))
	for _, e := range end.Entries {
		endByPath[e.Path] = e
	}
	done := make(map[string]bool, len(end.Entries)+len(commitCounts))
	processPath := func(path string) {
		if done[path] {
			return
		}
		done[path] = true
		b, hadBase := baseByPath[path]
		e, hasEnd := endByPath[path]
		c, committed := commitCounts[path]

		switch {
		case committed && hadBase:
			// 基线里就有这个文件的脏改动（或未跟踪文件），而它在回合中又被提交了：
			// `git diff base.Head..end.Head` 报的是「相对旧 HEAD 的整份变化」，其中
			// 包含基线之前就存在的那部分。只提交上一轮的改动不算本轮编辑，必须把
			// 基线那份减掉，只留本轮相对基线的增量。
			aw, rw := c.Additions, c.Deletions
			bin := c.Binary || entryBinary(b)
			if hasEnd {
				ea, er := entryCounts(e, end)
				aw += ea
				rw += er
				bin = bin || entryBinary(e)
			}
			if b.XY == "??" {
				// 未跟踪文件没有基线行数：只做「只是提交、文件没动过」这一档的精确排除，
				// 改过的话沿用未跟踪文件的口径按整份内容计入。
				if worktreeSameAsBase(base, end, path) {
					return
				}
				add(path, aw, rw, false, bin)
				return
			}
			bc := totalCounts(b)
			da, dr := aw-bc.Additions, rw-bc.Deletions
			if da < 0 {
				da = 0
			}
			if dr < 0 {
				dr = 0
			}
			// 行数相抵（同长度替换）时 counts 差是 0；只有工作区内容确实变过才算
			// 本轮改动，否则「只提交了基线里的旧改动」会留下一条 +0 −0 的幽灵文件
			// （基线里 staged + unstaged 的同一文件只提交了 staged 那部分也会走到这里）。
			if da == 0 && dr == 0 && worktreeSameAsBase(base, end, path) {
				return
			}
			add(path, da, dr, false, bin)
		case committed:
			aw, rw := c.Additions, c.Deletions
			bin := c.Binary
			if hasEnd {
				// 提交之后工作区又改了一次：把剩下的未提交增删叠上去。
				ea, er := entryCounts(e, end)
				aw += ea
				rw += er
				bin = bin || entryBinary(e)
			}
			add(path, aw, rw, createdPaths[path] && !hadBase, bin)
		case hadBase && hasEnd:
			if sameStatusEntry(b, e, base, end) {
				return
			}
			aw, rw := deltaCounts(b, e, base, end)
			add(path, aw, rw, false, entryBinary(b) || entryBinary(e))
		case !hadBase && hasEnd:
			aw, rw := entryCounts(e, end)
			created := e.XY == "??" || strings.HasPrefix(e.XY, "A")
			add(path, aw, rw, created, entryBinary(e))
		}
	}
	for _, e := range end.Entries {
		processPath(e.Path)
	}
	for path := range commitCounts {
		processPath(path)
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
		if a.binary {
			a.added, a.removed = 0, 0
		}
		res.Files = append(res.Files, TurnFile{
			Path:    path,
			Display: display,
			Added:   a.added,
			Removed: a.removed,
			Created: a.created,
			Binary:  a.binary,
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

// worktreeSameAsBase 判断轮末工作区里这个文件的 stat 与基线是否完全一致。
//
// 基线快照已经记了脏文件的 size/mtime：提交（git add / commit）不改动工作区文件，
// 所以「基线里的脏改动被原样提交」时两边的 stamp 相同；本轮又写过它才会变化。
// 用来把「只是提交了上一轮的改动」与「同长度替换内容」区分开——后者行数差也是
// 0，但文件确实被本轮改过，仍要留在卡片里。
func worktreeSameAsBase(base, end TurnSnapshot, path string) bool {
	bs, bok := base.stamps[path]
	info, err := os.Stat(filepath.Join(end.Root, filepath.FromSlash(path)))
	if err != nil || !info.Mode().IsRegular() {
		// 两边都没有常规文件（例如基线里就是已删除状态）：状态没变。
		return !bok
	}
	if !bok {
		return false
	}
	return bs == fileStamp{Size: info.Size(), Mod: info.ModTime().UnixNano()}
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
