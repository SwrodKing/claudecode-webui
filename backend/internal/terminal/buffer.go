package terminal

// outputBuffer 是服务端为终端保留的有界原始输出缓冲。
//
// 断线重连需要把「上次看到的画面」接回来，而 PTY 的输出是带 ANSI 控制序列的
// 字节流：从任意字节位置截断可能落在 CSI/OSC 序列中间，重放给 xterm 会得到
// 错位的画面。这里按 PTY 每次读到的块存，并记录每块开始时解析器是否处在
// ground 状态；淘汰旧内容时只从 ground 块边界切，保证重放起点是合法序列边界。
type outputBuffer struct {
	chunks []outputChunk
	size   int
	max    int
	state  ansiState
}

type outputChunk struct {
	data []byte
	// safe 表示这一块开始时 ANSI 解析器处于 ground：从这里开始重放不会
	// 撞进上一条被丢弃的转义序列。
	safe bool
}

func newOutputBuffer(max int) *outputBuffer {
	if max <= 0 {
		max = defaultScrollbackBytes
	}
	return &outputBuffer{max: max}
}

func (b *outputBuffer) append(data []byte) {
	if len(data) == 0 {
		return
	}
	safe := b.state == ansiGround
	b.state.feed(data)
	cp := make([]byte, len(data))
	copy(cp, data)
	b.chunks = append(b.chunks, outputChunk{data: cp, safe: safe})
	b.size += len(cp)
	b.trim()
}

// trim 丢掉最旧的部分，使剩余字节数不超过 max；尽量从 safe 块边界切。
func (b *outputBuffer) trim() {
	if b.size <= b.max || len(b.chunks) <= 1 {
		return
	}
	// 从尾部往前累加，找到最早的、不超过上限的合法起点。
	sum := 0
	best := -1
	for i := len(b.chunks) - 1; i >= 0; i-- {
		sum += len(b.chunks[i].data)
		if sum > b.max {
			break
		}
		if i == 0 || b.chunks[i].safe {
			best = i
		}
	}
	if best > 0 {
		b.dropFront(best)
		return
	}
	// 没有落在上限内的安全边界：只有超过两倍上限（说明是一段异常的、
	// 长期不闭合的控制序列）才强制丢块，避免内存无界增长。
	if b.size > 2*b.max {
		for i := 1; i < len(b.chunks); i++ {
			if b.chunks[i].safe {
				b.dropFront(i)
				return
			}
		}
		b.dropFront(1)
	}
}

func (b *outputBuffer) dropFront(n int) {
	if n <= 0 || n > len(b.chunks) {
		return
	}
	for _, c := range b.chunks[:n] {
		b.size -= len(c.data)
	}
	b.chunks = append([]outputChunk(nil), b.chunks[n:]...)
}

func (b *outputBuffer) snapshot() []byte {
	if b.size == 0 {
		return nil
	}
	out := make([]byte, 0, b.size)
	for _, c := range b.chunks {
		out = append(out, c.data...)
	}
	return out
}

func (b *outputBuffer) len() int { return b.size }

// ansiState 是只用于判断「块边界是否 safe」的最小 ANSI 解析状态机。
// 不负责渲染，只跟踪是否位于 ESC/CSI/OSC/DCS 等序列内部。
type ansiState uint8

const (
	ansiGround ansiState = iota
	ansiEsc
	ansiEscIntermediate
	ansiCSI
	ansiOSC
	ansiOSCEsc
	ansiString
	ansiStringEsc
)

func (s *ansiState) feed(data []byte) {
	for _, c := range data {
		switch *s {
		case ansiGround:
			if c == 0x1b {
				*s = ansiEsc
			}
		case ansiEsc:
			switch {
			case c == '[':
				*s = ansiCSI
			case c == ']':
				*s = ansiOSC
			case c == 'P', c == 'X', c == '^', c == '_':
				*s = ansiString
			case c >= 0x20 && c <= 0x2f:
				*s = ansiEscIntermediate
			case c == 0x1b:
				*s = ansiEsc
			default:
				*s = ansiGround
			}
		case ansiEscIntermediate:
			switch {
			case c == 0x1b:
				*s = ansiEsc
			case c >= 0x30 && c <= 0x7e:
				*s = ansiGround
			}
		case ansiCSI:
			switch {
			case c == 0x1b:
				*s = ansiEsc
			case c == 0x18 || c == 0x1a:
				*s = ansiGround
			case c >= 0x40 && c <= 0x7e:
				*s = ansiGround
			}
		case ansiOSC:
			switch c {
			case 0x07:
				*s = ansiGround
			case 0x1b:
				*s = ansiOSCEsc
			}
		case ansiOSCEsc:
			switch c {
			case '\\':
				*s = ansiGround
			case 0x07:
				*s = ansiGround
			case 0x1b:
				*s = ansiOSCEsc
			default:
				*s = ansiOSC
			}
		case ansiString:
			if c == 0x1b {
				*s = ansiStringEsc
			}
		case ansiStringEsc:
			switch c {
			case '\\':
				*s = ansiGround
			case 0x1b:
				*s = ansiStringEsc
			default:
				*s = ansiString
			}
		}
	}
}
