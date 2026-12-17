package officebin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// EnginePackage 必须只在真的能装的平台上返回包名：返回一个装不上的名字
// 会让界面显示「可下载」，点下去必然失败。
func TestEnginePackageMatchesPlatform(t *testing.T) {
	got := EnginePackage()
	if runtime.GOOS != "linux" {
		if got != "" {
			t.Fatalf("非 linux 平台不该有引擎包，得到 %q", got)
		}
		return
	}
	switch runtime.GOARCH {
	case "amd64":
		if !strings.HasSuffix(got, "linux-x64-glibc") {
			t.Fatalf("amd64 应拿到 x64 glibc 包，得到 %q", got)
		}
	case "arm64":
		if !strings.HasSuffix(got, "linux-arm64-glibc") {
			t.Fatalf("arm64 应拿到 arm64 glibc 包，得到 %q", got)
		}
	default:
		if got != "" {
			t.Fatalf("%s 没有预编译引擎，应返回空串，得到 %q", runtime.GOARCH, got)
		}
	}
}

// 没装时状态必须自洽：Installed 为 false、没有 Phase、不报错。
func TestStatusWhenNotInstalled(t *testing.T) {
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st := m.Status()
	if st.Installed {
		t.Fatal("空目录不该报已安装")
	}
	if st.KitVersion != KitVersion || st.EngineVersion != EngineVersion {
		t.Fatalf("版本应为固定的 %s / %s，得到 %s / %s", KitVersion, EngineVersion, st.KitVersion, st.EngineVersion)
	}
	if st.Phase != "" {
		t.Fatalf("没装时 Phase 应为空，得到 %q", st.Phase)
	}
	if st.Running || st.Error != "" {
		t.Fatalf("空闲状态不该有 running/error：%+v", st)
	}
}

// 目录认全了才算装好：缺引擎包时 Installed 必须是 false。
//
// 这条守的是「只装了一半」（npm 中断、用户手动删了引擎目录）：那时 cli.js 在、
// 引擎不在，工具一调用就炸在 require 上，而界面会说「已就绪」。
func TestInstalledRequiresEngine(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if EnginePackage() == "" {
		t.Skip("本平台没有预编译引擎")
	}
	// 造一个只有 kit、没有引擎的目录树。
	cli := m.CLIPath()
	if err := os.MkdirAll(filepath.Dir(cli), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cli, []byte("// stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	if m.Installed() {
		t.Fatal("缺引擎包时不该报已安装")
	}
	// 补上引擎目录的骨架。
	if err := os.MkdirAll(filepath.Join(m.nodeModulesDir(), filepath.FromSlash(EnginePackage())), 0o755); err != nil {
		t.Fatal(err)
	}
	if !m.Installed() {
		t.Fatal("kit 与引擎目录都在时应报已安装")
	}
	// Ready 要额外看自检结论：还没测过时不谎称坏。
	if !m.Ready() {
		t.Fatal("没测过时 Ready 应为 true（真起不来时调用会真的报错）")
	}
	m.backend = "unavailable"
	if m.Ready() {
		t.Fatal("自检说引擎起不来时 Ready 必须是 false")
	}
}

// 旧版本目录只在升级之后才该出现，当前版本与临时目录都不算。
func TestStaleVersions(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{KitVersion, "0.1.0", ".tmp"} {
		if err := os.MkdirAll(filepath.Join(dir, "office", name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	stale := m.staleVersions()
	if len(stale) != 1 || stale[0] != "0.1.0" {
		t.Fatalf("只应报出旧版本 0.1.0，得到 %v", stale)
	}
	removed, err := m.PruneStale()
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 1 || removed[0] != "0.1.0" {
		t.Fatalf("应删掉 0.1.0，得到 %v", removed)
	}
	// 当前版本必须保留：清旧版本不该把能用的那份一起删掉。
	if _, err := os.Stat(filepath.Join(dir, "office", KitVersion)); err != nil {
		t.Fatalf("当前版本目录被误删: %v", err)
	}
}

// **`office/tmp` 不是版本**。
//
// 老版本把 mcp-office 的渲染临时目录建在 `office/tmp`，而这里把 `office/` 下所有
// 非当前版本目录都当旧版本——于是设置页冒出一句「旧版本 tmp 的运行时仍占着磁盘」，
// 模型每生成一份文档就复现一次。这条钉住「它不再被当成版本、也不会被 PruneStale 删」。
func TestLegacyScratchDirIsNotAVersion(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "office", KitVersion), 0o755); err != nil {
		t.Fatal(err)
	}
	legacy := filepath.Join(dir, "office", legacyScratchName)
	if err := os.MkdirAll(legacy, 0o755); err != nil {
		t.Fatal(err)
	}
	if stale := m.staleVersions(); len(stale) != 0 {
		t.Fatalf("tmp 不该被当成旧版本，得到 %v", stale)
	}
	if _, err := m.PruneStale(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(legacy); err != nil {
		t.Fatalf("PruneStale 不该删临时目录: %v", err)
	}
}

// PruneScratch 只删超龄的目录，新鲜的必须留着。
//
// 新鲜的不能删：convert / recalculate 的输出是**要交给模型的临时文件**（模型还得
// 用 shell cp 走），刚写完就清等于把结果弄丢。老的必须删：不然每次渲染留 1–2MB
// PNG，没人收就一路堆到磁盘满。
func TestPruneScratchKeepsFreshDirs(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	oldDir := filepath.Join(m.ScratchDir(), "render-old")
	freshDir := filepath.Join(m.ScratchDir(), "render-fresh")
	for _, d := range []string{oldDir, freshDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// 把 old 的 mtime 回拨一天以上。
	past := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(oldDir, past, past); err != nil {
		t.Fatal(err)
	}

	if n := m.PruneScratch(24 * time.Hour); n != 1 {
		t.Fatalf("应只删掉一个超龄目录，得到 %d", n)
	}
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Fatalf("超龄目录没被删掉: %v", err)
	}
	if _, err := os.Stat(freshDir); err != nil {
		t.Fatalf("新鲜目录被误删: %v", err)
	}
}

// fetchIntegrity 必须拒绝没有 dist.integrity 的源，并且要真的把 scoped 包名
// 转义进 URL（`@a/b` 不转义时元数据地址会 404，而错误信息看起来像「这个包不存在」）。
func TestFetchIntegrity(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.EscapedPath()
		switch {
		case strings.Contains(r.URL.Path, "unsigned"):
			_ = json.NewEncoder(w).Encode(map[string]any{"dist": map[string]any{}})
		case strings.Contains(r.URL.Path, "missing"):
			w.WriteHeader(http.StatusNotFound)
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"dist": map[string]any{"integrity": "sha512-abc"}})
		}
	}))
	defer srv.Close()

	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	got, err := m.fetchIntegrity(context.Background(), srv.URL, map[string]string{"@scope/pkg": "1.0.0"})
	if err != nil {
		t.Fatalf("正常包应成功: %v", err)
	}
	if got["@scope/pkg"] != "sha512-abc" {
		t.Fatalf("应取到摘要，得到 %v", got)
	}
	if !strings.Contains(gotPath, "@scope") || !strings.Contains(gotPath, "pkg") {
		t.Fatalf("scoped 包名没有正确拼进 URL: %q", gotPath)
	}

	if _, err := m.fetchIntegrity(context.Background(), srv.URL, map[string]string{"unsigned": "1.0.0"}); err == nil {
		t.Fatal("没有 integrity 的源必须拒绝")
	}
	if _, err := m.fetchIntegrity(context.Background(), srv.URL, map[string]string{"missing": "1.0.0"}); err == nil {
		t.Fatal("404 必须报错，不能当成「没摘要就跳过」")
	}
}

// 安装任务互斥：两个并发的安装会抢同一份 node_modules。
func TestStartInstallRejectsWhenBusy(t *testing.T) {
	if EnginePackage() == "" {
		t.Skip("本平台没有预编译引擎")
	}
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// 手工摆一个「正在跑」的任务，不真的起进程。
	m.job = &installJob{running: true}
	if got := m.StartInstall(); got != ErrBusy {
		t.Fatalf("已有任务时应返回 ErrBusy，得到 %v", got)
	}
}

// 本平台没有引擎时，安装必须当场拒绝（而不是起一个注定失败的 npm 任务）。
func TestStartInstallRejectsUnsupported(t *testing.T) {
	if EnginePackage() != "" {
		t.Skip("本平台有引擎，这条不适用")
	}
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if got := m.StartInstall(); got == nil {
		t.Fatal("没有引擎包时应报错")
	}
}

// fakeFonts 顶掉真的字体管理器（不需要 90MB 字体）。
type fakeFonts struct{ dirs []string }

func (f fakeFonts) FontDirs() []string              { return f.dirs }
func (f fakeFonts) Install(_ context.Context) error { return nil }
func (f fakeFonts) FontsStatus() (string, bool, bool, string, int64) {
	return "test", len(f.dirs) > 0, false, "", 0
}

// **`capabilities` 不能带 `--font-directory`**：它的参数校验是严格的
// （`capabilities accepts only --json.`），多给一个就整条失败，而自检也走这条命令
// ——界面于是显示「运行时文件都在，但引擎启动失败」，引擎其实好好的。
// 实测踩过：给所有子命令统一追加字体目录，整个 Office 功能当场不可用。
func TestFontArgsOnlyForLayoutSubcommands(t *testing.T) {
	m := &Manager{}
	m.SetFonts(fakeFonts{dirs: []string{"/fonts/x"}})

	if got := m.fontArgs("capabilities"); len(got) != 0 {
		t.Fatalf("capabilities 不该带字体参数，得到 %v", got)
	}
	for _, sub := range []string{"render", "convert", "recalculate"} {
		got := m.fontArgs(sub)
		if len(got) != 2 || got[0] != "--font-directory" || got[1] != "/fonts/x" {
			t.Fatalf("%s 应带 --font-directory /fonts/x，得到 %v", sub, got)
		}
	}
	// 没接字体管理器、或字体没装时一律不带（行为与加这个特性之前一致）。
	m2 := &Manager{}
	for _, sub := range []string{"render", "convert", "recalculate"} {
		if got := m2.fontArgs(sub); len(got) != 0 {
			t.Fatalf("没有字体管理器时 %s 不该带参数，得到 %v", sub, got)
		}
	}
	m3 := &Manager{}
	m3.SetFonts(fakeFonts{dirs: nil})
	if got := m3.fontArgs("render"); len(got) != 0 {
		t.Fatalf("字体没装时不该带参数，得到 %v", got)
	}
}

// 安装后校验不能静默跳过：package-lock 缺条目或没有 integrity 都必须失败。
func TestVerifyInstallRequiresLockIntegrity(t *testing.T) {
	m := &Manager{}
	dir := t.TempDir()
	pkg := EnginePackage()
	pkgDir := filepath.Join(dir, "node_modules", filepath.FromSlash(pkg))
	if err := os.MkdirAll(filepath.Join(pkgDir, "program"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"),
		[]byte(`{"name":"`+pkg+`","version":"`+EngineVersion+`"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	versions := map[string]string{pkg: EngineVersion}
	integrity := map[string]string{pkg: "sha512-abc"}

	// 没有 package-lock.json：不能当校验通过。
	if err := m.verifyInstall(dir, versions, integrity); err == nil {
		t.Fatal("缺 package-lock.json 应报错")
	}
	// lock 里没有该包条目：报错。
	if err := os.WriteFile(filepath.Join(dir, "package-lock.json"), []byte(`{"packages":{}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.verifyInstall(dir, versions, integrity); err == nil {
		t.Fatal("lock 缺条目应报错")
	}
	// integrity 为空：报错。
	if err := os.WriteFile(filepath.Join(dir, "package-lock.json"),
		[]byte(`{"packages":{"node_modules/`+pkg+`":{"version":"`+EngineVersion+`","integrity":""}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.verifyInstall(dir, versions, integrity); err == nil {
		t.Fatal("integrity 为空应报错")
	}
	// 正确摘要通过。
	if err := os.WriteFile(filepath.Join(dir, "package-lock.json"),
		[]byte(`{"packages":{"node_modules/`+pkg+`":{"version":"`+EngineVersion+`","integrity":"sha512-abc"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.verifyInstall(dir, versions, integrity); err != nil {
		t.Fatalf("正确摘要应通过: %v", err)
	}
}
