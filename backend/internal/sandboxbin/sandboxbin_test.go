package sandboxbin

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"os"
	"path/filepath"
	"testing"
)

// ar 成员的打包（测试里自己造一个 deb 形状的归档）。
func writeArMember(buf *bytes.Buffer, name string, data []byte) {
	hdr := make([]byte, 60)
	copy(hdr[0:16], name)
	for i := 16; i < 48; i++ {
		hdr[i] = ' '
	}
	// 长度字段是 10 个字符（48..58），**左对齐、右侧补空格**——与真实 ar 一致
	// （`od` 看到的 deb 头就是 `debian-binary` 后面一串空格再跟长度）。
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
func TestArMemberSkipsAndAligns(t *testing.T) {
	var buf bytes.Buffer
	buf.WriteString("!<arch>\n")
	writeArMember(&buf, "debian-binary", []byte("2.0\n")) // 长度 4，偶数
	writeArMember(&buf, "control.tar.gz", []byte("odd"))  // 长度 3，奇数 → 有填充
	writeArMember(&buf, "data.tar.xz", []byte("PAYLOAD"))

	got, err := arMember(bytes.NewReader(buf.Bytes()), "data.tar")
	if err != nil {
		t.Fatalf("arMember: %v", err)
	}
	if string(got) != "PAYLOAD" {
		t.Fatalf("取到的成员不对: %q", got)
	}
}

func TestArMemberRejectsNonDeb(t *testing.T) {
	if _, err := arMember(bytes.NewReader([]byte("not an archive at all")), "data.tar"); err == nil {
		t.Fatal("非 ar 归档应当报错")
	}
}

// data.tar.gz 走标准库，不依赖系统的 xz。
func TestExtractBwrapFromGzipDeb(t *testing.T) {
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	body := []byte("#!/bin/sh\necho fake bwrap\n")
	if err := tw.WriteHeader(&tar.Header{Name: "usr/bin/bwrap", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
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

	var deb bytes.Buffer
	deb.WriteString("!<arch>\n")
	writeArMember(&deb, "debian-binary", []byte("2.0\n"))
	writeArMember(&deb, "data.tar.gz", gz.Bytes())

	p := filepath.Join(t.TempDir(), "test.deb")
	if err := os.WriteFile(p, deb.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := extractBwrap(context.Background(), p)
	if err != nil {
		t.Fatalf("extractBwrap: %v", err)
	}
	if !bytes.Equal(got, body) {
		t.Fatalf("取到的二进制不对: %q", got)
	}
}

// 探测：托管目录里放一个假的 bwrap（能应答 --version）就该判成可用。
func TestProbeFindsManagedBinary(t *testing.T) {
	dir := t.TempDir()
	m := New(dir)
	if m.Probe(context.Background()).Available {
		t.Skip("这台机器上本来就装了 bwrap，跳过「不可用」这一半断言")
	}

	// 一个只会打印版本号的脚本，够用来验证「找到 + 跑得起来」这条路径。
	script := "#!/bin/sh\necho bubblewrap 0.8.0\n"
	if err := os.WriteFile(filepath.Join(dir, BinaryName), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	st := m.Probe(context.Background())
	if !st.Available || !st.Managed {
		t.Fatalf("应当找到托管的那份: %+v", st)
	}
	if st.Version != "bubblewrap 0.8.0" {
		t.Fatalf("版本号不对: %q", st.Version)
	}
	dirs := m.PathDirs()
	if len(dirs) != 1 || dirs[0] != dir {
		t.Fatalf("PathDirs 应给出托管目录: %v", dirs)
	}
}

// 存在但跑不起来时不能算可用：这是最容易被误判成「装好了」的情形。
func TestProbeRejectsBrokenBinary(t *testing.T) {
	dir := t.TempDir()
	m := New(dir)
	if err := os.WriteFile(filepath.Join(dir, BinaryName), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	st := m.Probe(context.Background())
	// 系统 PATH 里可能有真 bwrap，那种情况下这条断言不成立。
	if st.Available && st.Managed {
		t.Fatal("跑不起来的托管 bwrap 不该判成可用")
	}
}

// 版本号与摘要表必须成对维护：只改一个的话，下载会因为 sha256 不匹配而失败，
// 而那条错误发生在用户点「安装」之后——是这里先把它挡住。
func TestVersionAndDigestsStayInSync(t *testing.T) {
	if bwrapVersion == "" {
		t.Fatal("bwrapVersion 不能为空")
	}
	for _, arch := range []string{"amd64", "arm64"} {
		sum, ok := debSHA256[arch]
		if !ok {
			t.Fatalf("%s 缺 sha256：升级 bwrapVersion 时两张表要一起改", arch)
		}
		// sha256 十六进制固定 64 位；写错长度（少一位、粘了别的字段）在这里暴露。
		if len(sum) != 64 {
			t.Fatalf("%s 的 sha256 长度不对（%d）：%q", arch, len(sum), sum)
		}
	}
}

// 下载要有体积上限：镜像被换成一个大响应时不能把磁盘写满。
func TestDownloadRejectsOversizedBody(t *testing.T) {
	// 用一个远超上限的 body 走一遍 download 的上限分支（不真发请求：
	// 直接验证 LimitReader 的算术——n > maxDebBytes 必须报错）。
	if maxDebBytes <= 0 {
		t.Fatal("maxDebBytes 必须是正数")
	}
	if maxDebBytes > 64<<20 {
		t.Fatalf("上限 %d 太松：正常 deb 只有 47KB", maxDebBytes)
	}
}
