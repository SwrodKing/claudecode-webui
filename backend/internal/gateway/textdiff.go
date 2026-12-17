package gateway

import "strings"

// 轮末改动卡的「轮初 ↔ 轮末」行级对比。
//
// 自己实现 Myers 差分而不引第三方依赖（go.mod 零依赖是刻意的）：输入是两份完整
// 文本（轮初 / 轮末内容），输出与 DSH 的 `WorkspaceDiffHunk` 同构的 hunk 列表，
// 前端按 hunk 渲染成 unified diff。
//
// 病态输入（超大文件、大量无关行）按步数上限降级成「整份替换」（`Coarse`）——
// 卡片点开是一次同步 HTTP 请求，不能为了一个差异把网关拖住。

// turnDiffHunk 是 unified diff 的一个 hunk（3 行上下文）。
type turnDiffHunk struct {
	OldStart int      `json:"oldStart"`
	OldLines int      `json:"oldLines"`
	NewStart int      `json:"newStart"`
	NewLines int      `json:"newLines"`
	Lines    []string `json:"lines"`
}

// turnTextDiff 是两份文本的对比结果。
type turnTextDiff struct {
	Hunks   []turnDiffHunk `json:"hunks"`
	Added   int            `json:"added"`
	Deleted int            `json:"deleted"`
	// Coarse 为真表示差分超过步数上限、退化成整份删除 + 整份新增。
	Coarse bool `json:"coarse"`
}

const (
	turnDiffContextLines = 3
	// turnDiffMaxSteps 是 Myers 差分的总步数上限（约 400 万次比较）：普通源码文件
	// 远低于它，两份几乎完全不同的超大文件会在这里降级成 coarse，而不是跑很久。
	turnDiffMaxSteps = 4_000_000
)

// lineEdit 是编辑脚本里的一步。
type lineEdit struct {
	kind byte // ' ' 相同 / '-' 删除 / '+' 新增
	text string
}

// turnDiffLines 把文本切成行。
//
// 与 DSH 的 `compareText` 同口径：缺末尾换行的最后一行按一整行算；空文本是 0 行
// （不是 1 行空行）。
func turnDiffLines(text string) []string {
	if text == "" {
		return nil
	}
	if !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	return strings.Split(text[:len(text)-1], "\n")
}

// diffTurnText 对比两份文本（缺一侧时传空串，是否存在由调用方另报）。
func diffTurnText(before, after string) turnTextDiff {
	a := turnDiffLines(before)
	b := turnDiffLines(after)
	ops, ok := turnLineEdits(a, b)
	coarse := false
	if !ok {
		coarse = true
		ops = make([]lineEdit, 0, len(a)+len(b))
		for _, line := range a {
			ops = append(ops, lineEdit{kind: '-', text: line})
		}
		for _, line := range b {
			ops = append(ops, lineEdit{kind: '+', text: line})
		}
	}
	hunks := buildTurnHunks(ops)
	if hunks == nil {
		hunks = []turnDiffHunk{}
	}
	added, deleted := 0, 0
	for _, op := range ops {
		switch op.kind {
		case '+':
			added++
		case '-':
			deleted++
		}
	}
	return turnTextDiff{Hunks: hunks, Added: added, Deleted: deleted, Coarse: coarse}
}

// turnLineEdits 用 Myers 算法算最短编辑脚本；步数超限返回 ok=false。
func turnLineEdits(a, b []string) ([]lineEdit, bool) {
	n, m := len(a), len(b)
	if n == 0 && m == 0 {
		return nil, true
	}
	max := n + m
	offset := max
	v := make([]int, 2*max+2)
	v[offset+1] = 0
	trace := make([][]int, 0, max+1)
	steps := 0
	for d := 0; d <= max; d++ {
		snap := make([]int, len(v))
		copy(snap, v)
		trace = append(trace, snap)
		for k := -d; k <= d; k += 2 {
			steps++
			if steps > turnDiffMaxSteps {
				return nil, false
			}
			var x int
			if k == -d || (k != d && v[offset+k-1] < v[offset+k+1]) {
				x = v[offset+k+1]
			} else {
				x = v[offset+k-1] + 1
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
				steps++
				if steps > turnDiffMaxSteps {
					return nil, false
				}
			}
			v[offset+k] = x
			if x >= n && y >= m {
				return turnBacktrack(trace, a, b, d), true
			}
		}
	}
	return nil, false
}

// turnBacktrack 从 trace 回溯出编辑脚本（按正向顺序返回）。
func turnBacktrack(trace [][]int, a, b []string, d int) []lineEdit {
	offset := len(a) + len(b)
	x, y := len(a), len(b)
	rev := make([]lineEdit, 0, len(a)+len(b))
	for cur := d; cur > 0; cur-- {
		v := trace[cur]
		k := x - y
		var prevK int
		if k == -cur || (k != cur && v[offset+k-1] < v[offset+k+1]) {
			prevK = k + 1
		} else {
			prevK = k - 1
		}
		prevX := v[offset+prevK]
		prevY := prevX - prevK
		for x > prevX && y > prevY {
			x--
			y--
			rev = append(rev, lineEdit{kind: ' ', text: a[x]})
		}
		if x == prevX {
			y--
			rev = append(rev, lineEdit{kind: '+', text: b[y]})
		} else {
			x--
			rev = append(rev, lineEdit{kind: '-', text: a[x]})
		}
	}
	for x > 0 && y > 0 {
		x--
		y--
		rev = append(rev, lineEdit{kind: ' ', text: a[x]})
	}
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

// buildTurnHunks 把编辑脚本切成带上下文的 hunk（相隔 6 行以内的改动并进同一个）。
func buildTurnHunks(ops []lineEdit) []turnDiffHunk {
	if len(ops) == 0 {
		return nil
	}
	// 预计算每个操作之前旧/新两侧的行号（1-based）。
	oldAt := make([]int, len(ops)+1)
	newAt := make([]int, len(ops)+1)
	oldLine, newLine := 1, 1
	for i, op := range ops {
		oldAt[i] = oldLine
		newAt[i] = newLine
		switch op.kind {
		case ' ':
			oldLine++
			newLine++
		case '-':
			oldLine++
		case '+':
			newLine++
		}
	}
	oldAt[len(ops)] = oldLine
	newAt[len(ops)] = newLine

	var hunks []turnDiffHunk
	i := 0
	for i < len(ops) {
		if ops[i].kind == ' ' {
			i++
			continue
		}
		start := i
		for start > 0 && i-start < turnDiffContextLines && ops[start-1].kind == ' ' {
			start--
		}
		end := i
		for {
			for end < len(ops) && ops[end].kind != ' ' {
				end++
			}
			// 向后看一段相同行：6 行以内又有改动就并进同一个 hunk。
			j := end
			for j < len(ops) && ops[j].kind == ' ' {
				j++
			}
			if j < len(ops) && j-end <= 2*turnDiffContextLines {
				end = j
				continue
			}
			trail := end
			for trail < len(ops) && trail-end < turnDiffContextLines && ops[trail].kind == ' ' {
				trail++
			}
			end = trail
			break
		}
		oldCount, newCount := 0, 0
		lines := make([]string, 0, end-start)
		for k := start; k < end; k++ {
			op := ops[k]
			switch op.kind {
			case ' ':
				oldCount++
				newCount++
			case '-':
				oldCount++
			case '+':
				newCount++
			}
			lines = append(lines, string(op.kind)+op.text)
		}
		hunks = append(hunks, turnDiffHunk{
			OldStart: oldAt[start],
			OldLines: oldCount,
			NewStart: newAt[start],
			NewLines: newCount,
			Lines:    lines,
		})
		i = end
	}
	return hunks
}
