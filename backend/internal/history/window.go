package history

import "encoding/json"

// 回放窗口：`Transcript.Lines` 只装最近几轮，更早的按需再要（见 `ScanOptions`）。
//
// ## 为什么不是「按字节截断」
//
// 旧实现只按 `maxTranscriptBytes` / `maxTranscriptLines` 截断，于是一份 4.7 MB 的
// 转录**整份**下发（16 MB 的预算根本没碰到）——首屏要等它全部传完才能画。按轮切
// 才对得上用户的阅读单位：他看的是「最近几轮」，不是「最近 16 MB」。
//
// ## 为什么必须**整轮**保留
//
// 切点落在一轮中间时，界面上会只剩半轮的思考与工具卡片、用户那句话被切走
// （`lib/turns.windowStart` 在前端也守着同一条）。分页在服务端切，所以这条规矩
// 也得在服务端守。
//
// ## 与 `seq` 的关系
//
// `firstSeq` 是这一页第一行在**整份回放序列**里的序号。窗口从中间开始时它不为 0，
// 前端用 `TurnOutline.Seq - FirstSeq` 换算成窗口内位置。

// ScanOptions 控制一次回放的窗口。
//
// 零值等于「整份下发」，与分页引入前的行为完全一致——单测与子代理转录都走零值。
type ScanOptions struct {
	// Before 是**物理行号上限（不含）**：只收这一行之前的行。0 表示从文件头开始。
	//
	// 用物理行号而不是回放序号当游标：后端要能在流式扫描里就地判定，而回放序号
	// 只有扫完才知道。前端把它当作不透明游标（取上一页的 `FirstRow`）。
	Before int
	// PageTurns 是一页最多装几轮。0 表示不限。
	//
	// **一轮都不切**：超出时按轮边界丢最前面那几轮，并把 `MoreBefore` 置真。
	PageTurns int
}

// window 累积一次回放的窗口内容。
type window struct {
	lines []json.RawMessage
	rows  []int
	// seqs 与 lines 逐项对应：每行在整份回放序列里的序号。
	//
	// 不能假设窗口里相邻行的序号连续——被回放过滤掉的行（`api-request-route` /
	// `queue-operation` / `isMeta` 等）同样消耗 `seqOf()` 却不进窗口。裁剪后
	// `firstSeq` 必须取新首行的真实序号，而不是「旧值 + 丢掉的条数」（会偏小）。
	seqs []int

	// opts 是本次扫描的窗口参数（零值 = 整份）。
	opts ScanOptions

	// firstSeq 是 lines[0] 在整份回放序列里的序号。
	firstSeq int
	// nextSeq 是**下一条**被收入的行会拿到的回放序号。
	//
	// **它只为整份序列编号，与窗口无关**：即使一条行因为 `before` 或按轮裁剪被丢掉，
	// 序号也已经计过了。这样 `TurnOutline.Seq` 在每一页上都是同一个数。
	nextSeq int

	// turnStarts 是**已收进窗口**的每一轮在 lines 里的起点下标。
	//
	// 只记收进来的轮（被 `before` 挡掉的轮不记）：它只服务于「按轮裁剪」。
	turnStarts []int

	// droppedByLimit 表示撞到了硬上限（`maxTranscriptLines` / `maxTranscriptBytes`）。
	//
	// **只有它**对应 `Transcript.Truncated`：那才是「更早的永远拿不到」。
	// 按 `PageTurns` 裁掉的轮不算——它们还能用 `before` 再要回来。
	droppedByLimit bool
	// moreBefore 表示窗口前面**有被丢弃的可回放行**（只由 `dropFront` 置真）。
	//
	// **不能拿 `rows[0] > 0` 判**：物理行号里还包含被回放过滤掉的行
	// （`api-request-route` / `queue-operation` / `isMeta` 的注入行之类）。一份只有
	// 一轮的转录，开头常有两三条这种行，于是 `rows[0]` 是 2——按它判就会给首屏
	// 一个「加载更早的消息」按钮，而前面根本没有可回放的内容，点了只会回一份空白
	// （实测：19 行文件里前 3 行都是记账行，单轮对话也显示「加载更早」）。
	//
	// 反过来，「窗口首行之前确实还有内容」这件事**只有一条途径**：已经收进窗口的
	// 行被 `trimTurns` / `trimLimit` 从前面丢掉了。`Before` 游标挡掉的是**后面**
	// 的行（它是上界），与被过滤的行一样，都不构成「还有更早的」。
	moreBefore bool
	// bytes 是窗口当前占用的字节数（含被外置后的行）。
	bytes int
}

func newWindow(opts ScanOptions) *window {
	return &window{opts: opts}
}

// gated 判断这一行该不该收（`before` 游标之外的整段不要）。
func (w *window) gated(row int) bool {
	return w.opts.Before > 0 && row >= w.opts.Before
}

// seqOf 返回这一行的回放序号；无论收不收都要调用，保证序号连续。
func (w *window) seqOf() int {
	s := w.nextSeq
	w.nextSeq++
	return s
}

// beginTurn 在一条轮首行上登记窗口内的轮起点（只对收进来的轮）。
func (w *window) beginTurn() {
	w.turnStarts = append(w.turnStarts, len(w.lines))
}

// push 收一行进窗口，随后裁剪。
//
// `seq` 必须由调用方把 `seqOf()` 的结果传进来，**不能在这里拿 `nextSeq-1` 反推**：
// 被过滤掉的行（`api-request-route`、`queue-operation` 之类）也消耗了序号，中间它们
// 一出现，`nextSeq-1` 就不再是这一行的号。实测一条转录开头正好有 3 条这种行，
// 反推出来的 `FirstSeq` 比真实值小了 3，前端拿它换算「跳到第 N 轮」会整体偏移。
func (w *window) push(line []byte, row, seq int) {
	if len(w.lines) == 0 {
		// 窗口的第一行决定 `FirstSeq`：它是前端换算位置的基准。
		w.firstSeq = seq
	}
	copied := append(json.RawMessage(nil), line...)
	w.lines = append(w.lines, copied)
	w.rows = append(w.rows, row)
	w.seqs = append(w.seqs, seq)
	w.bytes += len(copied)
	w.trimTurns()
	w.trimLimit()
}

// trimTurns 丢掉超出 `PageTurns` 的那几轮。
//
// **必须整轮丢**：从 `turnStarts[0]` 之前切，而不是按条数切。剩下的边界是
// 「`turnStarts[excess]` 那一轮的开头」，它前面若有零散行（被吸收的插话 attachment
// 之类），一并丢掉——那些行本来就属于上一轮的尾巴。
//
// 一条轮首都没收到（比如整页都是某轮的尾巴）时不动：那种情况下没有安全的切点，
// 宁可让这一页大一点，也不要把内容切碎。
//
// **这里不设 `Truncated`**：按 `PageTurns` 裁掉的是「这一页不要的前几轮」，它们
// 还能用 `before` 再要回来（`MoreBefore` 已经如实说了）。`Truncated` 的含义是
// 「这份转录本身超出了回放能装下的量，更早的那部分**永远拿不到**」——两件不同的事。
// 混用的话，19 轮的对话第一页会同时说「还能加载更早」和「更早的消息已被省略」。
func (w *window) trimTurns() {
	if w.opts.PageTurns <= 0 || len(w.turnStarts) <= w.opts.PageTurns {
		return
	}
	excess := len(w.turnStarts) - w.opts.PageTurns
	cut := w.turnStarts[excess]
	if cut <= 0 {
		return
	}
	w.dropFront(cut)
	w.turnStarts = w.turnStarts[excess:]
}

// trimLimit 守住绝对上限（行数与字节数），与分页引入前的行为一致。
//
// 这两条是**兜底**：正常对话轮数远达不到 `PageTurns`，但一份被反复压缩、单行几十
// MB 的转录仍可能撑爆内存，那时必须截断并如实说「更早的消息已省略」。
func (w *window) trimLimit() {
	if !(len(w.lines) > maxTranscriptLines || w.bytes > maxTranscriptBytes) {
		return
	}
	for (len(w.lines) > maxTranscriptLines || (w.bytes > maxTranscriptBytes && len(w.lines) > 1)) && len(w.lines) > 1 {
		w.dropFront(1)
		w.droppedByLimit = true
	}
}

// dropFront 丢掉窗口最前面的 n 行，并同步所有计数。
func (w *window) dropFront(n int) {
	if n <= 0 || n > len(w.lines) {
		return
	}
	// 丢掉的都是**已经收进窗口的可回放行**，所以前面确实还有内容——这正是
	// `moreBefore` 唯一的真来源（见字段注释）。
	w.moreBefore = true
	for i := 0; i < n; i++ {
		w.bytes -= len(w.lines[i])
	}
	// 新首行的真实序号：窗口里的行可能隔着被过滤掉的行，序号有空洞，不能用
	// `firstSeq += n`（会让 `TurnOutline.Seq - FirstSeq` 整体偏移）。
	newFirst := w.firstSeq + n
	if n < len(w.seqs) {
		newFirst = w.seqs[n]
	} else if len(w.seqs) > 0 {
		newFirst = w.seqs[len(w.seqs)-1] + 1
	}
	w.lines = w.lines[n:]
	w.rows = w.rows[n:]
	w.seqs = w.seqs[n:]
	for i := range w.turnStarts {
		w.turnStarts[i] -= n
	}
	w.firstSeq = newFirst
}

// result 把窗口装进 `Transcript`。
func (w *window) result(out *Transcript) {
	out.Lines = w.lines
	out.Rows = w.rows
	out.FirstSeq = w.firstSeq
	// `MoreBefore` 的判据是「窗口前面有没有被丢掉的**可回放**行」，不是
	// 「这一页首行的物理行号 > 0」、也不是「有没有带 before」：
	//
	//   - 按物理行号判会把文件开头那几条记账行（`api-request-route` /
	//     `queue-operation`，回放时被过滤）当成「更早的内容」，单轮对话也长出
	//     「加载更早」按钮，点了只能拿到空页。
	//   - 按请求参数判：用户一路翻到文件头再翻一次，`Before` 仍是上一页的游标，
	//     结果已经从第 0 行开始——那时再报「还有更早的」会让前端一直显示一个
	//     点了没反应的按钮（每次都回同一页，永远到不了头）。
	//
	// 唯一可靠的信号是 `dropFront`：只有窗口真的丢了东西，前面才有东西可要。
	out.MoreBefore = w.moreBefore
	if len(w.lines) > 0 {
		out.FirstRow = w.rows[0]
	}
	if w.droppedByLimit {
		out.Truncated = true
	}
}
