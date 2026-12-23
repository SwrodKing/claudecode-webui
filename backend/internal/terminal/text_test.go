package terminal

import (
	"strings"
	"testing"
)

func TestPlainOutputStripsANSIAndNormalizesLines(t *testing.T) {
	p := newPlainOutput(100, 4096)
	p.append([]byte("hello \x1b[31mred\x1b[0m\r\nnext\x1b]0;title\x07 line\n"))
	p.append([]byte("tail\x1b"))
	p.append([]byte("[1m done\n"))
	got, _ := p.since(0)
	want := "hello red\nnext line\ntail done\n"
	if got != want {
		t.Fatalf("plain output = %q, want %q", got, want)
	}
}

func TestPlainOutputHandlesSplitUTF8AndCRLF(t *testing.T) {
	p := newPlainOutput(100, 4096)
	// “你” 的 UTF-8 被拆到两个 PTY 块里。
	p.append([]byte{0xe4, 0xbd})
	p.append([]byte{0xa0, '\r'})
	p.append([]byte{'\n', 'o', 'k'})
	got, _ := p.since(0)
	if got != "你\nok" {
		t.Fatalf("got %q", got)
	}
}

func TestTextBufferMarkSinceAndPaging(t *testing.T) {
	b := newTextBuffer(100, 4096)
	b.appendString("first")
	b.newline()
	b.appendString("second")
	mark := b.mark()
	b.newline()
	b.appendString("third")
	got, truncated := b.since(mark)
	if truncated || got != "second\nthird" {
		t.Fatalf("since = %q truncated=%v", got, truncated)
	}
	page := b.page(0, 2, 4096)
	if page.Text != "second\nthird" || page.TotalLines != 3 || page.LineBegin != 0 || page.LineEnd != 2 {
		t.Fatalf("page = %+v", page)
	}
	older := b.page(2, 10, 4096)
	if older.Text != "first" || older.LineEnd != 3 {
		t.Fatalf("older page = %+v", older)
	}
	// 字节上限只保留最新的一行（或行尾）。
	cut := b.page(0, 10, len("third"))
	if cut.Text != "third" || !cut.Truncated {
		t.Fatalf("cut page = %+v", cut)
	}
}

func TestTextBufferDropsOldLinesAndReportsTruncation(t *testing.T) {
	b := newTextBuffer(2, 4096)
	b.appendString("a")
	b.newline()
	b.appendString("b")
	b.newline()
	b.appendString("c")
	// 保留最近 2 行："b" 与 "c"；最后有新行时会多一个空行。
	if b.base != 1 || len(b.lines) != 2 {
		t.Fatalf("base=%d lines=%q", b.base, b.lines)
	}
	if got, trunc := b.since(0); !trunc || !strings.Contains(got, "c") {
		t.Fatalf("since = %q trunc=%v", got, trunc)
	}
	if page := b.page(0, 10, 4096); !page.Truncated {
		t.Fatalf("page should report dropped history: %+v", page)
	}
}
