package runtimebin

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 哈希表必须覆盖本平台，否则装到一半才失败（而那时已经下了 30MB）。
//
// 这条守的是「升级版本忘了改表」：node 与 uv 的版本常量改了、表没改，
// 表现会是下载完才发现摘要对不上，报一个看起来像「镜像坏包」的错。
func TestChecksumTablesCoverPlatform(t *testing.T) {
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}
	id := platformID()
	if nodeSHA256[id] == "" {
		t.Fatalf("node 摘要表缺少本平台 %s", id)
	}
	// uv 的 amd64 摘要钉死；arm64 现取（见 resolveUVWheel 的注释），允许为空。
	if id == "linux/amd64" && uvWheelSHA256[id] == "" {
		t.Fatalf("uv 摘要表缺少 amd64（这是唯一钉死的那个）")
	}
	for k := range nodeSHA256 {
		if len(nodeSHA256[k]) != 64 {
			t.Fatalf("node 摘要长度不对（%s）：%d", k, len(nodeSHA256[k]))
		}
	}
	for k, v := range uvWheelSHA256 {
		if v != "" && len(v) != 64 {
			t.Fatalf("uv 摘要长度不对（%s）：%d", k, len(v))
		}
	}
}

// node 归档地址必须钉在阿里镜像上并带上钉死的版本。
//
// 守的是「有人顺手改回官方 CDN」：nodejs.org 在这台机器上直连超时，
// 而症状是「装到 30% 卡住」，看起来像网络问题而不是配置问题。
func TestNodeURLAliyunPinned(t *testing.T) {
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}
	u, err := nodeURL()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(u, "https://mirrors.aliyun.com/nodejs-release/") {
		t.Fatalf("node 归档必须来自阿里镜像，得到 %s", u)
	}
	if !strings.Contains(u, "v"+NodeVersion) || !strings.Contains(u, "node-v"+NodeVersion+"-linux-") {
		t.Fatalf("node URL 没带钉死的版本 %s: %s", NodeVersion, u)
	}
}

// 空目录的状态必须自洽：什么都没装、不该报错、Supported 与平台一致。
func TestStatusWhenEmpty(t *testing.T) {
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st := m.Status()
	if st.Node.Installed || st.Python.Installed || st.Python.VenvInstalled {
		t.Fatalf("空目录不该报任何一项已安装：%+v", st)
	}
	if st.Node.Version != NodeVersion || st.Python.PyVersion != PythonVersion || st.Python.UVVersion != UVVersion {
		t.Fatalf("版本应为钉死的值：%+v", st)
	}
	if st.Running || st.Install.Node.Error != "" || st.Install.Python.Error != "" || st.Install.Libs.Error != "" {
		t.Fatalf("空闲状态不该有 running/error：%+v", st)
	}
	if st.Supported != Supported() {
		t.Fatalf("Supported 应与平台判定一致")
	}
}

// PathDirs 只在装了的时候给目录，且**venv 优先于裸解释器**：
// 模型 `python3` 必须解析到有库的那个，否则「能跑但 import 失败」。
func TestPathDirsOrder(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := m.PathDirs(); len(got) != 0 {
		t.Fatalf("什么都没装时不该给目录，得到 %v", got)
	}

	// 造出 node 与 venv 的骨架。
	if err := os.MkdirAll(filepath.Join(m.nodeRuntimeDir(), "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{m.NodeBin(), m.NpmBin()} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(m.VenvDir(), "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(m.VenvDir(), ".ready"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	got := m.PathDirs()
	if len(got) != 2 {
		t.Fatalf("应给出 node 与 venv 两个目录，得到 %v", got)
	}
	if !strings.Contains(got[0], "node") {
		t.Fatalf("第一个应是 node 的 bin，得到 %v", got)
	}
	if !strings.HasSuffix(got[1], filepath.Join("office-venv", "bin")) {
		t.Fatalf("第二个应是 venv 的 bin，得到 %v", got)
	}
}

// 校验必须真的挡住内容不对的文件（镜像返回 HTML 错误页是常见情形）。
func TestFetchVerifiedRejectsBadChecksum(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<html>Not Found</html>"))
	}))
	defer srv.Close()

	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), "a.tar.gz")
	err = m.fetchVerified(context.Background(), srv.URL, dst, strings.Repeat("0", 64))
	if err == nil {
		t.Fatal("摘要不符应报错")
	}
	if !strings.Contains(err.Error(), "摘要") && !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("错误信息应说清是摘要问题: %v", err)
	}
	// 失败时不应留下半成品文件。
	if _, statErr := os.Stat(dst); statErr == nil {
		t.Fatal("校验失败后不该留下文件")
	}
}

// 404 要报 HTTP 状态，不要糊成「摘要不符」。
func TestFetchVerifiedReportsHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	err = m.fetchVerified(context.Background(), srv.URL, filepath.Join(t.TempDir(), "x"), strings.Repeat("a", 64))
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("应报 HTTP 404，得到 %v", err)
	}
}

// 归档里带 `..` 的路径必须拒绝（zip-slip）。
func TestExtractTarRejectsTraversal(t *testing.T) {
	// 手工造一个含 `../evil` 的 tar.gz。
	dir := t.TempDir()
	archive := filepath.Join(dir, "bad.tar.gz")
	f, err := os.Create(archive)
	if err != nil {
		t.Fatal(err)
	}
	gz := newGzipWriter(f)
	tw := newTarWriter(gz)
	writeTarFile(tw, "../evil.txt", "x")
	_ = tw.Close()
	_ = gz.Close()
	_ = f.Close()

	dst := filepath.Join(dir, "out")
	err = extractTarGZ(archive, dst, false)
	if err == nil {
		t.Fatal("含 ../ 的归档必须拒绝")
	}
	if _, statErr := os.Stat(filepath.Join(dir, "evil.txt")); statErr == nil {
		t.Fatal("越界文件被写出来了")
	}
}

// 升级后残留的旧版本目录要能列出来并清掉，且不误删解释器与 venv。
func TestStaleAndPrune(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	mkdir := func(p string) {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mkdir(filepath.Join(dir, "node", "20.0.0"))
	mkdir(filepath.Join(dir, "node", NodeVersion))
	mkdir(filepath.Join(dir, "python", "uv", "0.9.0"))
	mkdir(filepath.Join(dir, "python", "uv", UVVersion))
	// 这两个不是「版本目录」，不该被当成旧版本清掉。
	mkdir(filepath.Join(dir, "python", "cpython-3.12.16-linux-x86_64-gnu"))
	mkdir(filepath.Join(dir, "python", "office-venv"))

	stale := m.StaleVersions()
	if len(stale) != 2 || stale[0] != "0.9.0" || stale[1] != "20.0.0" {
		t.Fatalf("旧版本应是 0.9.0 与 20.0.0，得到 %v", stale)
	}
	if _, err := m.PruneStale(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "node", NodeVersion)); err != nil {
		t.Fatal("当前 node 版本被误删")
	}
	if _, err := os.Stat(filepath.Join(dir, "python", "office-venv")); err != nil {
		t.Fatal("venv 被误删")
	}
	if _, err := os.Stat(filepath.Join(dir, "python", "cpython-3.12.16-linux-x86_64-gnu")); err != nil {
		t.Fatal("解释器目录被误删")
	}
}

// 没有托管运行时时，状态里的路径仍要指向托管位置（界面据此告诉用户会装到哪）。
func TestPathsPointIntoRoot(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	for name, p := range map[string]string{
		"node":   m.NodeBin(),
		"npm":    m.NpmBin(),
		"uv":     m.UVBin(),
		"venv":   m.VenvPython(),
		"python": m.PyBin(),
	} {
		if !strings.HasPrefix(p, dir) {
			t.Fatalf("%s 的路径不在运行时根下: %s", name, p)
		}
	}
}

// 测试用的小工具：手工造 tar.gz（不引第三方依赖）。
func newGzipWriter(w interface{ Write([]byte) (int, error) }) *gzip.Writer { return gzip.NewWriter(w) }
func newTarWriter(w interface{ Write([]byte) (int, error) }) *tar.Writer   { return tar.NewWriter(w) }

func writeTarFile(tw *tar.Writer, name, body string) {
	_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte(body))
}

// setEnv 必须覆盖同名键而不是追加一份（追加时后者未必生效，取决于子进程怎么读）。
func TestSetEnvOverrides(t *testing.T) {
	in := []string{"A=1", "UV_PYTHON_DOWNLOADS=never", "B=2"}
	out := setEnv(in, "UV_PYTHON_DOWNLOADS=manual")
	count := 0
	for _, kv := range out {
		if strings.HasPrefix(kv, "UV_PYTHON_DOWNLOADS=") {
			count++
			if kv != "UV_PYTHON_DOWNLOADS=manual" {
				t.Fatalf("值没被覆盖: %s", kv)
			}
		}
	}
	if count != 1 {
		t.Fatalf("同名键应只留一个，得到 %d 个：%v", count, out)
	}
	if len(out) != len(in) {
		t.Fatalf("覆盖不该改变条数：%d → %d", len(in), len(out))
	}
}

// PyPI 索引里的相对地址必须按 URL 语义解析。
//
// 踩过的坑：阿里云给的 href 是 `../../packages/98/42/...whl`（相对索引页），
// 直接拼 host 会 404。这类错看起来像「镜像上没有这个包」。
func TestResolveRelative(t *testing.T) {
	index := "https://mirrors.aliyun.com/pypi/simple/uv/"
	got, err := resolveRelative(index, "../../packages/98/42/abc/uv-0.13.13-py3-none-manylinux1_x86_64.whl")
	if err != nil {
		t.Fatal(err)
	}
	want := "https://mirrors.aliyun.com/pypi/packages/98/42/abc/uv-0.13.13-py3-none-manylinux1_x86_64.whl"
	if got != want {
		t.Fatalf("解析结果不对：\n got %s\nwant %s", got, want)
	}
	// 绝对地址原样保留。
	abs, err := resolveRelative(index, "https://cdn.example.com/uv.whl")
	if err != nil || abs != "https://cdn.example.com/uv.whl" {
		t.Fatalf("绝对地址应原样返回: %v %s", err, abs)
	}
}

// simple 索引地址要跟着源走，且带尾部斜杠（少一个斜杠相对地址就解析错）。
func TestPyPISimpleURL(t *testing.T) {
	if got := pypiSimpleURL("uv"); got != "https://mirrors.aliyun.com/pypi/simple/uv/" {
		t.Fatalf("pypi 索引地址必须是阿里，得到: %s", got)
	}
}

// Needed 是「该装而没装」的判定，界面据此挂常驻横幅。
//
// 三种情形的答案：
//   - 平台不支持 → false（不是「没装」，是「装不了」，横幅上说这个只会误导）；
//   - 什么都没装 → true；
//   - 三样齐全 → false。
func TestStatusNeeded(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := m.Status().Needed; got != Supported() {
		t.Fatalf("空目录的 Needed 应为 Supported()=%v，得到 %v", Supported(), got)
	}
	if !Supported() {
		return
	}

	// 造出「齐全」的骨架。
	mk := func(p string) {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mk(filepath.Join(m.nodeRuntimeDir(), "bin"))
	for _, p := range []string{m.NodeBin(), m.NpmBin()} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mk(filepath.Join(m.PyRuntimeDir(), "bin"))
	if err := os.WriteFile(m.PyBin(), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	mk(filepath.Join(m.VenvDir(), "bin"))
	if err := os.WriteFile(filepath.Join(m.VenvDir(), ".ready"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if st := m.Status(); st.Needed {
		t.Fatalf("三样齐全时 Needed 应为 false：%+v", st)
	}

	// 只缺 venv 里的库：仍然是「没装好」，因为生成文档做不了。
	_ = os.Remove(filepath.Join(m.VenvDir(), ".ready"))
	if !m.Status().Needed {
		t.Fatal("只缺 Python 库时 Needed 应为 true（生成文档做不了）")
	}
}

// 三个步骤各自独立：状态按步骤给、删除只碰自己那一步。
//
// 守的是「一起装」那两个具体代价：
//   - 库装失败时 node 也被清掉（用户只是点了「安装库」）；
//   - 删库时把解释器一起删了（venv 指向它，留个死环境）。
func TestStepsAreIndependent(t *testing.T) {
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	mk := func(p string) {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// 造出「三样齐全」的骨架（与 TestStatusNeeded 同一套）。
	mk(filepath.Join(m.nodeRuntimeDir(), "bin"))
	for _, p := range []string{m.NodeBin(), m.NpmBin()} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mk(filepath.Join(m.PyRuntimeDir(), "bin"))
	if err := os.WriteFile(m.PyBin(), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	mk(filepath.Join(m.VenvDir(), "bin"))
	if err := os.WriteFile(filepath.Join(m.VenvDir(), ".ready"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 摘要按步骤各报各的；都没在跑。
	st := m.Status()
	if st.Install.Node.Phase != PhaseDone || st.Install.Python.Phase != PhaseDone || st.Install.Libs.Phase != PhaseDone {
		t.Fatalf("三样齐全时三步都应为 done：%+v", st.Install)
	}
	if st.Running {
		t.Fatal("没有任务时 Running 应为 false")
	}

	// 删库：解释器与 node 都不许动。
	if err := m.Remove(TargetLibs); err != nil {
		t.Fatal(err)
	}
	st = m.Status()
	if !st.Node.Installed || !st.Python.Installed {
		t.Fatalf("删库不该动 node 与解释器：%+v", st)
	}
	if st.Python.VenvInstalled {
		t.Fatal("删库之后 VenvInstalled 应为 false")
	}
	if st.Install.Libs.Phase == PhaseDone {
		t.Fatal("删掉之后 libs 那一步不该还说 done")
	}

	// 删 node：venv 与解释器不许动。
	if err := m.Remove(TargetNode); err != nil {
		t.Fatal(err)
	}
	st = m.Status()
	if st.Node.Installed {
		t.Fatal("删 node 之后 NodeInstalled 应为 false")
	}
	if !st.Python.Installed {
		t.Fatal("删 node 不该动 Python 解释器")
	}
}

// 未知目标要报 ErrBadTarget，而不是静默成功（那会让界面以为装上了）。
func TestInstallBadTarget(t *testing.T) {
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := m.StartInstall("sdk"); !errors.Is(err, ErrBadTarget) {
		t.Fatalf("未知目标应为 ErrBadTarget，得到 %v", err)
	}
	if err := m.Remove("sdk"); !errors.Is(err, ErrBadTarget) {
		t.Fatalf("未知目标删除应为 ErrBadTarget，得到 %v", err)
	}
}

// 装库要先有解释器：venv 建在它上面。没有就明确报「没这步的前置」，
// 而不是让 uv 抛一句看不懂的错（那是界面上最容易变成「装完了但没装上」的一类）。
func TestInstallLibsNeedsPython(t *testing.T) {
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := m.StartInstall(TargetLibs); !errors.Is(err, ErrNotReady) {
		t.Fatalf("没有解释器时装库应为 ErrNotReady，得到 %v", err)
	}
}

// 升级 ccweb 改了钉死的版本之后，磁盘上只剩旧托管版本。
//
// 界面不能把它说成「未安装」——用户明明装过，只是版本旧了。状态里要带出旧版本号，
// 让前端改说「需要更新」；也没装当前版本时 Needed 仍为 true（能力确实不可用）。
func TestStatusReportsOutdatedManagedVersions(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	mk := func(p string) {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(p string) {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// 旧的托管 node（带 bin/node + bin/npm 才算装过）。
	oldNode := filepath.Join(dir, "node", "26.14.0", "bin")
	mk(oldNode)
	write(filepath.Join(oldNode, "node"))
	write(filepath.Join(oldNode, "npm"))
	// 半截残骸不算旧版本。
	mk(filepath.Join(dir, "node", "20.0.0", "bin"))
	// 旧的托管解释器（有 bin/python3 才算）。
	oldPy := filepath.Join(dir, "python", "cpython-3.13.9-linux-x86_64-gnu", "bin")
	mk(oldPy)
	write(filepath.Join(oldPy, "python3"))
	// 无关目录不算。
	mk(filepath.Join(dir, "python", "office-venv"))

	st := m.Status()
	if st.Node.OutdatedVersion != "26.14.0" {
		t.Fatalf("Node.OutdatedVersion 应为 26.14.0，得到 %q", st.Node.OutdatedVersion)
	}
	if st.Python.OutdatedVersion != "3.13.9" {
		t.Fatalf("Python.OutdatedVersion 应为 3.13.9，得到 %q", st.Python.OutdatedVersion)
	}
	if !st.Needed {
		t.Fatal("当前版本没装的时候 Needed 仍应为 true")
	}

	// 当前版本装上（三样齐全）之后，不再是「旧版本」状态。
	mk(filepath.Join(m.nodeRuntimeDir(), "bin"))
	write(m.NodeBin())
	write(m.NpmBin())
	mk(filepath.Join(m.PyRuntimeDir(), "bin"))
	write(m.PyBin())
	mk(filepath.Join(m.VenvDir(), "bin"))
	if err := os.WriteFile(filepath.Join(m.VenvDir(), ".ready"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	st = m.Status()
	if st.Node.OutdatedVersion != "" || st.Python.OutdatedVersion != "" {
		t.Fatalf("当前版本就位后不该再报旧版本：%+v", st)
	}
}
