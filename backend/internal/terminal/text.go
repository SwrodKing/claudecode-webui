package terminal

import (
	"strings"
	"unicode/utf8"
)

// plainOutput 把 PTY 原始字节流投影成模型可读的纯文本行缓冲。
//
// 不追求完整终端仿真（DSH 的侧栏后端用 headless xterm）：这里只做流式 ANSI
// 清洗、CR/LF 规范化与有界行缓冲，供 terminal_send 增量与 terminal_read 分页使用。
type plainOutput struct {
	utf8  utf8Stream
	san   textSanitizer
	lines *textBuffer
}

func newPlainOutput(maxLines, maxBytes int) *plainOutput {
	return &plainOutput{
		san:   textSanitizer{state: ansiGround},
		lines: newTextBuffer(maxLines, maxBytes),
	}
}

func (p *plainOutput) append(data []byte) {
	if len(data) == 0 {
		return
	}
	text := p.utf8.write(data)
	if text == "" {
		return
	}
	p.san.feed(text, p.lines)
}

func (p *plainOutput) mark() int { return p.lines.mark() }

func (p *plainOutput) since(mark int) (string, bool) { return p.lines.since(mark) }

func (p *plainOutput) page(offset, count, maxBytes int) TextPage {
	return p.lines.page(offset, count, maxBytes)
}

// utf8Stream 是跨 PTY 读取块的 UTF-8 解码器：保留不完整序列，下一块补齐。
type utf8Stream struct {
	pending []byte
}

func (u *utf8Stream) write(data []byte) string {
	buf := data
	if len(u.pending) > 0 {
		buf = append(append([]byte(nil), u.pending...), data...)
		u.pending = nil
	}
	n := 0
	for n < len(buf) {
		if !utf8.FullRune(buf[n:]) {
			break
		}
		_, size := utf8.DecodeRune(buf[n:])
		n += size
	}
	out := string(buf[:n])
	if n < len(buf) {
		u.pending = append([]byte(nil), buf[n:]...)
	}
	return out
}

type textSanitizer struct {
	state  ansiState
	skipLF bool
}

func (s *textSanitizer) feed(text string, buf *textBuffer) {
	var seg strings.Builder
	flush := func() {
		if seg.Len() > 0 {
			buf.appendString(seg.String())
			seg.Reset()
		}
	}
	newline := func() {
		flush()
		buf.newline()
	}
	for _, r := range text {
		switch s.state {
		case ansiGround:
			switch {
			case r == 0x1b:
				s.state = ansiEsc
			case r == '\n':
				if s.skipLF {
					s.skipLF = false
				} else {
					newline()
				}
			case r == '\r':
				newline()
				s.skipLF = true
			case r == '\t':
				if s.skipLF {
					s.skipLF = false
					newline()
				}
				seg.WriteRune('\t')
			case r == 0x07 || r < 0x20 || r == 0x7f:
				// BEL 与其他控制字符不进模型文本。
			default:
				if s.skipLF {
					s.skipLF = false
					newline()
				}
				seg.WriteRune(r)
			}
		case ansiEsc:
			switch {
			case r == '[':
				s.state = ansiCSI
			case r == ']':
				s.state = ansiOSC
			case r == 'P' || r == 'X' || r == '^' || r == '_':
				s.state = ansiString
			case r >= 0x20 && r <= 0x2f:
				s.state = ansiEscIntermediate
			case r == 0x1b:
				s.state = ansiEsc
			default:
				s.state = ansiGround
			}
		case ansiEscIntermediate:
			switch {
			case r == 0x1b:
				s.state = ansiEsc
			case r >= 0x30 && r <= 0x7e:
				s.state = ansiGround
			}
		case ansiCSI:
			switch {
			case r == 0x1b:
				s.state = ansiEsc
			case r == 0x18 || r == 0x1a:
				s.state = ansiGround
			case r >= 0x40 && r <= 0x7e:
				s.state = ansiGround
			}
		case ansiOSC:
			switch r {
			case 0x07:
				s.state = ansiGround
			case 0x1b:
				s.state = ansiOSCEsc
			}
		case ansiOSCEsc:
			switch r {
			case '\\', 0x07:
				s.state = ansiGround
			case 0x1b:
				s.state = ansiOSCEsc
			default:
				s.state = ansiOSC
			}
		case ansiString:
			if r == 0x1b {
				s.state = ansiStringEsc
			}
		case ansiStringEsc:
			switch r {
			case '\\':
				s.state = ansiGround
			case 0x1b:
				s.state = ansiStringEsc
			default:
				s.state = ansiString
			}
		}
	}
	flush()
}

// textBuffer 保留最近的有界逻辑行；行号相对缓冲区起点递增，mark 用绝对行号标记
// 一次发送开始的位置。
type textBuffer struct {
	lines    []string
	base     int
	size     int
	maxLines int
	maxBytes int
	dropped  bool
}

func newTextBuffer(maxLines, maxBytes int) *textBuffer {
	if maxLines <= 0 {
		maxLines = 10000
	}
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	return &textBuffer{maxLines: maxLines, maxBytes: maxBytes}
}

func (b *textBuffer) appendString(s string) {
	if s == "" {
		return
	}
	if len(b.lines) == 0 {
		b.lines = append(b.lines, "")
	}
	b.lines[len(b.lines)-1] += s
	b.size += len(s)
	b.trim()
}

func (b *textBuffer) newline() {
	if len(b.lines) == 0 {
		b.lines = append(b.lines, "")
	}
	b.lines = append(b.lines, "")
	b.trim()
}

func (b *textBuffer) trim() {
	for len(b.lines) > 1 && (len(b.lines) > b.maxLines || b.size > b.maxBytes) {
		b.size -= len(b.lines[0])
		b.lines = b.lines[1:]
		b.base++
		b.dropped = true
	}
	if len(b.lines) == 1 && len(b.lines[0]) > b.maxBytes {
		tail := tailBytesInString(b.lines[0], b.maxBytes)
		b.size -= len(b.lines[0]) - len(tail)
		b.lines[0] = tail
		b.dropped = true
	}
}

func tailBytesInString(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := len(s) - maxBytes
	for cut < len(s) && !utf8.RuneStart(s[cut]) {
		cut++
	}
	return s[cut:]
}

func (b *textBuffer) mark() int {
	if len(b.lines) == 0 {
		return b.base
	}
	return b.base + len(b.lines) - 1
}

func (b *textBuffer) since(mark int) (string, bool) {
	if len(b.lines) == 0 {
		return "", b.dropped
	}
	start := 0
	truncated := false
	if mark < b.base {
		truncated = true
	} else if mark > b.base {
		start = mark - b.base
	}
	if start >= len(b.lines) {
		return "", truncated || b.dropped
	}
	return strings.Join(b.lines[start:], "\n"), truncated
}

// page 按最新相对偏移返回一页；maxBytes 保留所选页最新的字节（必要时裁掉行首）。
func (b *textBuffer) page(offset, count, maxBytes int) TextPage {
	if offset < 0 {
		offset = 0
	}
	if count <= 0 {
		count = 500
	}
	if maxBytes <= 0 {
		maxBytes = 256 << 10
	}
	total := len(b.lines)
	end := total - offset
	if end < 0 {
		end = 0
	}
	begin := end - count
	if begin < 0 {
		begin = 0
	}
	selected := b.lines[begin:end]
	first := len(selected)
	bytes := 0
	for first > 0 {
		line := selected[first-1]
		add := len(line)
		if first < len(selected) {
			add++
		}
		if bytes+add > maxBytes {
			break
		}
		bytes += add
		first--
	}
	truncated := b.dropped || first > 0
	kept := append([]string(nil), selected[first:]...)
	if len(kept) == 0 && len(selected) > 0 {
		kept = []string{tailBytesInString(selected[len(selected)-1], maxBytes)}
		truncated = true
	}
	return TextPage{
		Text:       strings.Join(kept, "\n"),
		TotalLines: total,
		LineBegin:  offset,
		LineEnd:    offset + len(kept),
		Truncated:  truncated,
	}
}

// TextPage 是 terminal_read 返回的一页渲染文本。
type TextPage struct {
	Text       string `json:"text"`
	TotalLines int    `json:"total_lines"`
	LineBegin  int    `json:"line_begin"`
	LineEnd    int    `json:"line_end"`
	Truncated  bool   `json:"truncated"`
}
