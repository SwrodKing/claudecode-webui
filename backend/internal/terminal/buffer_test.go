package terminal

import "testing"

func TestOutputBufferTrimsOnlyAtSafeBoundary(t *testing.T) {
	b := newOutputBuffer(10)
	b.append([]byte("AAAAAAAA")) // chunk 1：ground 起点，safe
	b.append([]byte("\x1b["))    // chunk 2：ground 起点，结尾落在 CSI 中
	b.append([]byte("31mB"))     // chunk 3：起点在 CSI 中，safe=false
	// 总量 8+2+4=14>10；不能直接从字节 4 截断（会落在转义序列中间）。
	// 最早不超上限的安全起点是 chunk 2，得到完整的 "\x1b[31mB"。
	if got := string(b.snapshot()); got != "\x1b[31mB" {
		t.Fatalf("snapshot = %q，期望从安全块边界开始", got)
	}
}

func TestOutputBufferKeepsWhenWithinLimit(t *testing.T) {
	b := newOutputBuffer(64)
	b.append([]byte("hello "))
	b.append([]byte("world"))
	if got := string(b.snapshot()); got != "hello world" {
		t.Fatalf("snapshot = %q", got)
	}
}

func TestOutputBufferHandlesOSCAndDCSBoundaries(t *testing.T) {
	b := newOutputBuffer(12)
	b.append([]byte("12345678"))
	b.append([]byte("\x1b]0;title\x07Z")) // OSC 以 BEL 结束，整块起点 safe
	b.append([]byte("\x1bPdata\x1b\\Q"))  // DCS 以 ST 结束
	got := string(b.snapshot())
	if got == "" || got[0] != '\x1b' && got[0] != '1' {
		t.Fatalf("snapshot = %q", got)
	}
	// 重放起点不能以半截控制序列开头：若保留了转义，必须保留完整序列。
	if got == "]" || got == ";" || got == "\\Q" {
		t.Fatalf("snapshot 从转义序列中间开始: %q", got)
	}
}

func TestOutputBufferForcesBoundOnUnclosedEscape(t *testing.T) {
	b := newOutputBuffer(8)
	// 构造一段长期不闭合的 OSC，使 safe 边界不再出现。
	for i := 0; i < 10; i++ {
		b.append([]byte("abcdefgh"))
	}
	b.append([]byte("\x1b]"))
	for i := 0; i < 10; i++ {
		b.append([]byte("xxxxxxxx"))
	}
	// 强制丢弃只验证内存仍有界（不把 max 当无限缓冲）。
	if b.len() > 2*b.max+64 {
		t.Fatalf("长度未受约束: %d（max=%d）", b.len(), b.max)
	}
}
