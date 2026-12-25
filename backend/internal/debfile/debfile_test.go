package debfile

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// writeArMember 按真实 ar 的格式写一个成员头（名字 16、长度 10 左对齐补空格、魔术 "`\n"）。
func writeArMember(buf *bytes.Buffer, name string, data []byte) {
	hdr := make([]byte, 60)
	copy(hdr[0:16], name)
	for i := 16; i < 48; i++ {
		hdr[i] = ' '
	}
	copy(hdr[48:58], padRight(len(data), 10))
	copy(hdr[58:60], "`\n")
	buf.Write(hdr)
	buf.Write(data)
	if len(data)%2 == 1 {
		buf.WriteByte('\n')
	}
}

func padRight(n, w int) string {
	s := ""
	for v := n; v > 0; v /= 10 {
		s = string(rune('0'+v%10)) + s
	}
	if s == "" {
		s = "0"
	}
	for len(s) < w {
		s += " "
	}
	return s
}

// ar 解析要能跳过前面的成员、按名字取到 data.tar.*，并且正确处理奇数长度的对齐。
func TestMemberSkipsAndAligns(t *testing.T) {
	var buf bytes.Buffer
	buf.WriteString(ArMagic)
	writeArMember(&buf, "debian-binary", []byte("2.0\n")) // 长度 4，偶数
	writeArMember(&buf, "control.tar.gz", []byte("odd"))  // 长度 3，奇数 → 有填充
	writeArMember(&buf, "data.tar.xz", []byte("PAYLOAD"))

	got, err := Member(bytes.NewReader(buf.Bytes()), "data.tar")
	if err != nil {
		t.Fatalf("Member: %v", err)
	}
	if string(got) != "PAYLOAD" {
		t.Fatalf("取到的成员不对: %q", got)
	}
}

func TestMemberRejectsNonDeb(t *testing.T) {
	if _, err := Member(bytes.NewReader([]byte("not an archive at all")), "data.tar"); err == nil {
		t.Fatal("非 ar 归档应当报错")
	}
}

// 成员缺席时要报「没有这个成员」，而不是把整个归档当数据返回。
func TestMemberReportsMissing(t *testing.T) {
	var buf bytes.Buffer
	buf.WriteString(ArMagic)
	writeArMember(&buf, "debian-binary", []byte("2.0\n"))
	if _, err := Member(bytes.NewReader(buf.Bytes()), "data.tar"); err == nil {
		t.Fatal("成员缺席应当报错")
	}
}

// data.tar.gz 走标准库，不依赖系统的 xz。
func TestTarReaderGzip(t *testing.T) {
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	body := []byte("hello")
	if err := tw.WriteHeader(&tar.Header{Name: "./usr/lib/x86_64-linux-gnu/libatomic.so.1.2.0", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(body); err != nil {
		t.Fatal(err)
	}
	tw.Close()

	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write(tarBuf.Bytes())
	zw.Close()

	tr, err := TarReader(context.Background(), gz.Bytes())
	if err != nil {
		t.Fatalf("TarReader: %v", err)
	}
	defer tr.Close()
	tf := tar.NewReader(tr)
	h, err := tf.Next()
	if err != nil {
		t.Fatalf("读 tar: %v", err)
	}
	if filepath.Base(h.Name) != "libatomic.so.1.2.0" {
		t.Fatalf("成员名不对: %q", h.Name)
	}
	got, _ := io.ReadAll(tf)
	if !bytes.Equal(got, body) {
		t.Fatalf("内容不对: %q", got)
	}
}

// 未压缩的 data.tar 也要能读（ar 里没有压缩后缀的那种）。
func TestTarReaderPlain(t *testing.T) {
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	body := []byte("x")
	if err := tw.WriteHeader(&tar.Header{Name: "./usr/bin/bwrap", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	tw.Write(body)
	tw.Close()

	tr, err := TarReader(context.Background(), tarBuf.Bytes())
	if err != nil {
		t.Fatalf("TarReader: %v", err)
	}
	defer tr.Close()
	if _, err := io.ReadAll(tr); err != nil {
		t.Fatalf("读流: %v", err)
	}
	_ = os.Getpid
}
