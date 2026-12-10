package officefonts

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// arArchive 拼一个最小 ar 归档（够 arMember 用）。
func arArchive(members ...struct {
	name string
	data []byte
}) []byte {
	var b bytes.Buffer
	b.WriteString("!<arch>\n")
	for _, m := range members {
		hdr := make([]byte, 60)
		copy(hdr[0:16], fmt.Sprintf("%-16s", m.name))
		copy(hdr[16:28], "0           ")
		copy(hdr[28:34], "0     ")
		copy(hdr[34:40], "0     ")
		copy(hdr[40:48], "100644  ")
		copy(hdr[48:58], fmt.Sprintf("%-10d", len(m.data)))
		copy(hdr[58:60], "`\n")
		b.Write(hdr)
		b.Write(m.data)
		if len(m.data)%2 == 1 {
			b.WriteByte('\n')
		}
	}
	return b.Bytes()
}

// gzipTar 打一个只含单个文件的 tar.gz。
func gzipTar(name string, data []byte) []byte {
	var raw bytes.Buffer
	tw := tar.NewWriter(&raw)
	_ = tw.WriteHeader(&tar.Header{Name: name, Size: int64(len(data)), Mode: 0o644, Typeflag: tar.TypeReg})
	_, _ = tw.Write(data)
	_ = tw.Close()
	var out bytes.Buffer
	zw := gzip.NewWriter(&out)
	_, _ = zw.Write(raw.Bytes())
	_ = zw.Close()
	return out.Bytes()
}

// arMember 要能按前缀命中 `data.tar.xz` 这种带后缀的成员。
func TestArMemberMatchesPrefix(t *testing.T) {
	deb := arArchive(
		struct {
			name string
			data []byte
		}{"debian-binary", []byte("2.0\n")},
		struct {
			name string
			data []byte
		}{"control.tar.xz", []byte("xx")},
		struct {
			name string
			data []byte
		}{"data.tar.gz", []byte("PAYLOAD")},
	)
	got, err := arMember(deb, "data.tar")
	if err != nil {
		t.Fatalf("arMember: %v", err)
	}
	if string(got) != "PAYLOAD" {
		t.Fatalf("取到的成员 = %q", got)
	}
}

// 不是 ar 归档时要明确报错，而不是读到垃圾。
func TestArMemberRejectsNonAr(t *testing.T) {
	if _, err := arMember([]byte("not an archive"), "data.tar"); err == nil {
		t.Fatal("非 ar 数据应当报错")
	}
}

// gzip 的 data.tar 要能解开（xz 那条走系统命令，单测里不覆盖）。
func TestMaybeDecompressGzip(t *testing.T) {
	raw := []byte("hello fonts")
	tgz := gzipTar("usr/share/fonts/x.ttf", raw)
	out, err := maybeDecompress(tgz)
	if err != nil {
		t.Fatalf("maybeDecompress: %v", err)
	}
	tr := tar.NewReader(bytes.NewReader(out))
	hdr, err := tr.Next()
	if err != nil {
		t.Fatalf("tar: %v", err)
	}
	if hdr.Name != "usr/share/fonts/x.ttf" {
		t.Fatalf("tar 成员 = %q", hdr.Name)
	}
}

// extractFonts 要能在缺文件时给出「包版本换了？」这句话，而不是空指针或零长度文件。
func TestExtractFontsRejectsMissingMember(t *testing.T) {
	deb := arArchive(struct {
		name string
		data []byte
	}{"data.tar.gz", gzipTar("usr/share/fonts/other.ttf", []byte("x"))})
	dir := t.TempDir()
	err := extractFonts(context.Background(), deb, dir)
	if err == nil || !strings.Contains(err.Error(), "软件包里没有") {
		t.Fatalf("应报「软件包里没有」，得到 %v", err)
	}
}

// Installed 只认四份文件都在：缺一份 Bold 时 LibreOffice 会静默合成伪粗体，
// 那种「看起来能跑」的半成品最容易被放过。
func TestInstalledRequiresAllFiles(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if m.Installed() {
		t.Fatal("空目录不该算已安装")
	}
	if err := os.MkdirAll(m.FontDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	for i, f := range Files {
		if i == len(Files)-1 {
			break // 故意漏最后一份
		}
		if err := os.WriteFile(filepath.Join(m.FontDir(), f.Name), []byte("font"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if m.Installed() {
		t.Fatal("缺一份就不该算已安装")
	}
	for _, f := range Files {
		if err := os.WriteFile(filepath.Join(m.FontDir(), f.Name), []byte("font"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if !m.Installed() {
		t.Fatal("四份都在时应算已安装")
	}
	// FontDirs 只给当前版本目录，且未安装时为空。
	dirs := m.FontDirs()
	if len(dirs) != 1 || dirs[0] != m.FontDir() {
		t.Fatalf("FontDirs = %v", dirs)
	}
}

// 摘要表与版本必须成对维护：只改一个的话下载会因校验失败而装不上。
func TestPackagePinsAreConsistent(t *testing.T) {
	if !strings.Contains(debURL, PackageVersion) {
		t.Fatalf("debURL 里的版本 %q 与 PackageVersion %q 不一致", debURL, PackageVersion)
	}
	sum, err := hex.DecodeString(debSHA256)
	if err != nil || len(sum) != sha256.Size {
		t.Fatalf("debSHA256 不是合法摘要: %q", debSHA256)
	}
}

// 抽取真的 TTC：face 下标必须对得上字族名。
//
// **这条用例需要一个真实 TTC**（260MB 的字体包不适合进仓库），所以走环境变量：
// `TTC_SC=fonts.ttc go test ./internal/officefonts/ -run TestExtractRealFace`。
// 没有就跳过——但 CI / 手工验证时一定要跑一次，因为 face 下标写错的表现是
// 「中文能显示，但字形是日文的」，肉眼看不出。
func TestExtractRealFace(t *testing.T) {
	path := os.Getenv("TTC_SC")
	if path == "" {
		t.Skip("设置 TTC_SC 指向 NotoSerifCJK-Regular.ttc 才能跑这条")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读 TTC: %v", err)
	}
	for _, idx := range []int{0, 2} {
		out, err := ExtractTTFace(b, idx)
		if err != nil {
			t.Fatalf("face %d: %v", idx, err)
		}
		name, err := sfntFamilyName(out)
		if err != nil {
			t.Fatalf("face %d 字族名: %v", idx, err)
		}
		want := "Noto Serif CJK JP"
		if idx == 2 {
			want = "Noto Serif CJK SC"
		}
		if name != want {
			t.Fatalf("face %d 是 %q，期望 %q", idx, name, want)
		}
	}
}
