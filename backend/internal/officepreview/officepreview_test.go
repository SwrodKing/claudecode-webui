package officepreview

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"ccweb/backend/internal/officebin"
)

// fakeRunner 用「往目标路径写一份假 PDF」代替真的起 LibreOffice。
//
// 转换本身是 LibreOffice 的事，这层要钉的是**编排**：缓存键、命中、并发合并、
// 失败映射、缺字体透传。真跑引擎的验证在 Fixture 测试里（需要环境里装了引擎，
// 没装就跳过）。
type fakeRunner struct {
	ready  bool
	calls  int
	mu     sync.Mutex
	fail   string // 非空时返回 code=failed
	fonts  []string
	pages  int
	block  chan struct{} // 非空时 RunCLI 阻塞到它关闭（测并发合并）
	noFile bool
}

func (f *fakeRunner) Ready() bool { return f.ready }

func (f *fakeRunner) RunCLI(ctx context.Context, args ...string) officebin.CLIRun {
	f.mu.Lock()
	f.calls++
	block := f.block
	f.mu.Unlock()
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return officebin.CLIRun{Err: ctx.Err()}
		}
	}
	if f.fail != "" {
		return officebin.CLIRun{
			Stdout: `{"code":"failed","error":"` + f.fail + `"}`,
			Err:    errors.New("exit status 1"),
		}
	}
	// args 形如 convert --input X --output Y，取 --output 那一项。
	var out string
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "--output" {
			out = args[i+1]
		}
	}
	if !f.noFile && out != "" {
		if err := os.WriteFile(out, []byte("%PDF-1.4 fake"), 0o600); err != nil {
			return officebin.CLIRun{Err: err}
		}
	}
	f.mu.Lock()
	fontsCopy := append([]string(nil), f.fonts...)
	pages := f.pages
	f.mu.Unlock()
	body := `{"code":"ok","backend":"native","pageCount":` + itoa(pages) + `,"missingFonts":[` + quoteList(fontsCopy) + `],"outputPath":"` + out + `"}`
	return officebin.CLIRun{Stdout: body}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

func quoteList(items []string) string {
	parts := make([]string, 0, len(items))
	for _, it := range items {
		parts = append(parts, `"`+it+`"`)
	}
	return strings.Join(parts, ",")
}

// writeDoc 在工作区里造一个文件并返回绝对路径。
func writeDoc(t *testing.T, dir, name string, body string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("写测试文件: %v", err)
	}
	return path
}

// 没装引擎时 Enabled 必须为假，且 Convert 直接报 ErrNoEngine（不碰文件系统）。
func TestConvertRequiresEngine(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "x")
	c := New(&fakeRunner{ready: false}, t.TempDir())
	if c.Enabled() {
		t.Fatal("runner 不 Ready 时 Enabled 应为假")
	}
	if _, err := c.Convert(context.Background(), doc); !errors.Is(err, ErrNoEngine) {
		t.Fatalf("应报 ErrNoEngine，得到 %v", err)
	}
}

// 表格不在引擎预览的名单里：它继续走前端解析器（这一轮不动表格）。
func TestSupportedExcludesSpreadsheets(t *testing.T) {
	for _, ext := range []string{".docx", ".doc", ".pptx", ".ppt", ".odt", ".odp", ".DOCX"} {
		if !Supported(ext) {
			t.Fatalf("%s 应走引擎预览", ext)
		}
	}
	for _, ext := range []string{".xlsx", ".xls", ".ods", ".pdf", ".txt", ""} {
		if Supported(ext) {
			t.Fatalf("%s 不该走引擎预览", ext)
		}
	}
}

// 第二次转换必须命中缓存：引擎只被调用一次，且两次给出同一份缓存路径。
func TestConvertCachesByContent(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "v1")
	runner := &fakeRunner{ready: true, pages: 3, fonts: []string{"Courier"}}
	c := New(runner, t.TempDir())

	first, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("首次转换: %v", err)
	}
	if first.Cached {
		t.Fatal("首次转换不该是缓存命中")
	}
	if first.PageCount != 3 || len(first.MissingFonts) != 1 {
		t.Fatalf("旁挂信息没带上: %+v", first)
	}
	second, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("二次转换: %v", err)
	}
	if !second.Cached || second.Path != first.Path {
		t.Fatalf("二次应命中同一份缓存: %+v vs %+v", second, first)
	}
	if runner.calls != 1 {
		t.Fatalf("引擎应只被调用一次，得到 %d", runner.calls)
	}
}

// 文件改了（大小或 mtime 变）必须换一个缓存条目，不能拿旧 PDF 顶着。
func TestConvertInvalidatesOnChange(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "v1")
	runner := &fakeRunner{ready: true}
	c := New(runner, t.TempDir())

	first, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("首次: %v", err)
	}
	// 内容变了（大小也变了）；mtime 在部分文件系统上精度只有 1 秒，所以显式推一下。
	writeDoc(t, work, "a.docx", "v2-with-more-bytes")
	later := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(doc, later, later); err != nil {
		t.Fatalf("改 mtime: %v", err)
	}
	second, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("二次: %v", err)
	}
	if second.Cached {
		t.Fatal("文件改过之后不该命中旧缓存")
	}
	if second.Path == first.Path {
		t.Fatal("文件改过之后应换一个缓存路径")
	}
	if runner.calls != 2 {
		t.Fatalf("应转换两次，得到 %d", runner.calls)
	}
}

// 同一文件的并发请求只起一次引擎（两个标签同时打开同一份文件）。
func TestConvertMergesConcurrentCalls(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.pptx", "deck")
	block := make(chan struct{})
	runner := &fakeRunner{ready: true, block: block}
	c := New(runner, t.TempDir())

	const n = 4
	var wg sync.WaitGroup
	results := make([]Result, n)
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = c.Convert(context.Background(), doc)
		}(i)
	}
	// 让几个 goroutine 都进到「等着同一个 flight」的状态，再放行。
	waitUntil(t, func() bool {
		runner.mu.Lock()
		defer runner.mu.Unlock()
		return runner.calls == 1
	})
	close(block)
	wg.Wait()

	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("第 %d 个请求失败: %v", i, errs[i])
		}
		if results[i].Path != results[0].Path {
			t.Fatalf("并发请求应拿到同一份缓存: %+v", results[i])
		}
	}
	if runner.calls != 1 {
		t.Fatalf("并发请求只该起一次引擎，得到 %d", runner.calls)
	}
}

// waitUntil 在超时前等到 cond 为真（并发测试的同步用，不引入忙等的固定睡眠）。
func waitUntil(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal("等待条件超时")
}

// 引擎报失败时要把原因传出来，而不是「没有产出 PDF」。
func TestConvertPropagatesEngineError(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "x")
	c := New(&fakeRunner{ready: true, fail: "LibreOffice 核心起不来"}, t.TempDir())
	_, err := c.Convert(context.Background(), doc)
	if err == nil || !strings.Contains(err.Error(), "LibreOffice 核心起不来") {
		t.Fatalf("应带上引擎给的原因，得到 %v", err)
	}
}

// 「输入不是合法 OOXML」这一类是打在 **stderr** 上的（CLI 顶层 catch 走 stderr），
// 而转格式失败打在 stdout。两路都要读——只读 stdout 会把一整串原始 JSON
// 当成错误文案丢给用户。
func TestConvertReadsFailureFromStderr(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "x")
	c := New(&stderrFailRunner{}, t.TempDir())
	_, err := c.Convert(context.Background(), doc)
	if err == nil {
		t.Fatal("应当报错")
	}
	// 这一类要翻成人话（原文对用户没意义），且不能把 JSON 原样吐出来。
	if !strings.Contains(err.Error(), "无法解析") {
		t.Fatalf("应给出「文档无法解析」，得到 %v", err)
	}
	if strings.Contains(err.Error(), "{") {
		t.Fatalf("不该把原始 JSON 当成错误文案: %v", err)
	}
}

// stderrFailRunner 复刻实测的失败形态：stdout 空、stderr 是 JSON、退出码 1。
type stderrFailRunner struct{}

func (stderrFailRunner) Ready() bool { return true }

func (stderrFailRunner) RunCLI(context.Context, ...string) officebin.CLIRun {
	return officebin.CLIRun{
		Stderr: `{"code":"invalid-document","error":"Input is not a supported, bounded OOXML archive."}`,
		Err:    errors.New("exit status 1"),
	}
}

// 引擎说成功但没产出文件：这是引擎的 bug，不能当成成功（否则前端拿到一个空 iframe）。
func TestConvertRejectsMissingOutput(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "x")
	c := New(&fakeRunner{ready: true, noFile: true}, t.TempDir())
	if _, err := c.Convert(context.Background(), doc); err == nil {
		t.Fatal("没有产出 PDF 时应当报错")
	}
}

// 扩展名不在名单里 / 文件超过上限：都必须在起引擎之前就拒掉。
func TestConvertRejectsUnsupportedAndOversize(t *testing.T) {
	work := t.TempDir()
	c := New(&fakeRunner{ready: true}, t.TempDir())

	sheet := writeDoc(t, work, "a.xlsx", "x")
	if _, err := c.Convert(context.Background(), sheet); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("xlsx 不该走引擎预览，得到 %v", err)
	}

	big := filepath.Join(work, "big.docx")
	f, err := os.Create(big)
	if err != nil {
		t.Fatalf("建大文件: %v", err)
	}
	if truncErr := f.Truncate(MaxInputBytes + 1); truncErr != nil {
		t.Fatalf("放大文件: %v", truncErr)
	}
	_ = f.Close()
	if _, err := c.Convert(context.Background(), big); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("超过上限应报 ErrTooLarge，得到 %v", err)
	}
}

// 缓存回收只删 PDF 与旁挂信息，且绝不删刚写进去的那一份。
func TestTrimCacheKeepsCurrent(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)
	// 造几个「刚好超过上限」的假 PDF：直接拿上限算，避免这个测试依赖真实体积。
	old := filepath.Join(dir, "old-1-1-v-v.pdf")
	if err := os.WriteFile(old, make([]byte, 4<<20), 0o600); err != nil {
		t.Fatalf("写旧缓存: %v", err)
	}
	// 造一个不属于我们的文件：回收不该碰它。
	other := filepath.Join(dir, "keep.txt")
	if err := os.WriteFile(other, []byte("hand-made"), 0o600); err != nil {
		t.Fatalf("写非缓存文件: %v", err)
	}
	keep := filepath.Join(dir, "new-1-1-v-v.pdf")
	if err := os.WriteFile(keep, []byte("%PDF"), 0o600); err != nil {
		t.Fatalf("写当前缓存: %v", err)
	}
	// 把总量顶到上限之上：靠一个超大的假文件，比造二十万个小文件快得多。
	huge := filepath.Join(dir, "huge-1-1-v-v.pdf")
	if err := os.WriteFile(huge, make([]byte, cacheMaxBytes+1), 0o600); err != nil {
		t.Fatalf("写大缓存: %v", err)
	}
	// 回收有「十分钟宽限」：刚写进来的条目即使在回收名单里也不动（网关拿到的
	// 只是一个路径、可能还没 open）。所以这里必须把这个条目的时间推到宽限之外
	// 才谈得上「该被删」。
	later := time.Now().Add(-time.Hour)
	if err := os.Chtimes(huge, later, later); err != nil {
		t.Fatalf("改 mtime: %v", err)
	}
	c.trimCache("new-1-1-v-v")
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("当前这一份不该被删: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("非缓存文件不该被删: %v", err)
	}
	if _, err := os.Stat(huge); err == nil {
		t.Fatal("超过上限时应当删掉最旧的那一份")
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatalf("删到目标以下就该停手（old 刚写、且在宽限内）: %v", err)
	}
}

// 宽限期内的条目一律不动：回收不能删掉「正在被读的那一份」。
func TestTrimCacheLeavesRecentEntries(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)
	for i, name := range []string{"a-1-1-v-v.pdf", "b-1-1-v-v.pdf"} {
		if err := os.WriteFile(filepath.Join(dir, name), make([]byte, cacheMaxBytes), 0o600); err != nil {
			t.Fatalf("写缓存 %d: %v", i, err)
		}
	}
	c.trimCache("")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读缓存目录: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("宽限内的条目不该被删，剩 %d 个", len(entries))
	}
}

// fakeFonts 顶掉真的字体管理器。
type fakeFonts struct{ key string }

func (f fakeFonts) Key() string { return f.key }

// **字体版本必须进缓存键**：实测踩过——一份 .doc 在字体没装时转出来是整页豆腐块，
// 那份 PDF 被缓存下来；装上 Noto CJK 之后仍然命中旧缓存，界面永远显示豆腐块，
// 而命令行直接跑引擎却是好的。字体换了没法「修正」一份已经写错的 PDF，
// 只能让它换一个名字。
func TestCacheKeyIncludesFontVersion(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "a.docx", "x")

	// 同一份文件、同一个缓存目录，只有字体变了。
	c := New(&fakeRunner{ready: true}, t.TempDir())
	noFont, err := c.cacheKey(doc, mustStat(t, doc))
	if err != nil {
		t.Fatalf("cacheKey: %v", err)
	}
	c.SetFonts(fakeFonts{key: "20240730+repack1-1"})
	withFont, err := c.cacheKey(doc, mustStat(t, doc))
	if err != nil {
		t.Fatalf("cacheKey: %v", err)
	}
	if noFont == withFont {
		t.Fatalf("装字体前后缓存键必须不同，都是 %q", noFont)
	}
	if !strings.HasSuffix(noFont, "-nofont") {
		t.Fatalf("没装字体时应记 nofont，得到 %q", noFont)
	}
	if !strings.HasSuffix(withFont, "-20240730+repack1-1") {
		t.Fatalf("装上字体后应带版本号，得到 %q", withFont)
	}
}

// 装上字体之后，之前那份豆腐块缓存不能再被命中。
func TestConvertBypassesStaleFontCache(t *testing.T) {
	work := t.TempDir()
	doc := writeDoc(t, work, "form.doc", "x")
	cache := t.TempDir()
	runner := &fakeRunner{ready: true}
	c := New(runner, cache)

	first, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("首次转换: %v", err)
	}
	// 同一条件下再转一次：命中缓存，不再起引擎。
	second, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("二次转换: %v", err)
	}
	if !second.Cached || second.Path != first.Path {
		t.Fatalf("同条件应命中缓存: %+v", second)
	}
	if runner.calls != 1 {
		t.Fatalf("引擎应只被调用一次，得到 %d", runner.calls)
	}

	// 装上字体：键变了，必须重转（而不是继续给那份豆腐块）。
	c.SetFonts(fakeFonts{key: "fonts-v1"})
	third, err := c.Convert(context.Background(), doc)
	if err != nil {
		t.Fatalf("装字体后转换: %v", err)
	}
	if third.Cached {
		t.Fatal("装字体之后不该命中旧缓存")
	}
	if third.Path == first.Path {
		t.Fatal("装字体之后应换一个缓存文件")
	}
	if runner.calls != 2 {
		t.Fatalf("应重转一次，累计调用 %d", runner.calls)
	}
}

func mustStat(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	return info
}

// 超过 cacheMaxAge 没被访问的条目要删——**不看总量**。
//
// 这条挡的是「失效条目永远占地方」：文件被删/改名、引擎或字体升级之后的旧键
// 再也不会被命中，但也没有人删它（实测：字体版本进键之后一批豆腐块 PDF 就那么躺着）。
func TestTrimCacheDropsAgedEntries(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)

	old := filepath.Join(dir, "old-1-1-v-v.pdf")
	if err := os.WriteFile(old, []byte("%PDF"), 0o600); err != nil {
		t.Fatalf("写旧缓存: %v", err)
	}
	oldJSON := strings.TrimSuffix(old, ".pdf") + ".json"
	if err := os.WriteFile(oldJSON, []byte("{}"), 0o600); err != nil {
		t.Fatalf("写旧元信息: %v", err)
	}
	fresh := filepath.Join(dir, "fresh-1-1-v-v.pdf")
	if err := os.WriteFile(fresh, []byte("%PDF"), 0o600); err != nil {
		t.Fatalf("写新缓存: %v", err)
	}
	// 把 old 的时间推到 cacheMaxAge 之外。
	aged := time.Now().Add(-cacheMaxAge - time.Hour)
	if err := os.Chtimes(old, aged, aged); err != nil {
		t.Fatalf("改 mtime: %v", err)
	}
	if err := os.Chtimes(oldJSON, aged, aged); err != nil {
		t.Fatalf("改 mtime: %v", err)
	}

	c.Trim()

	if _, err := os.Stat(old); err == nil {
		t.Fatal("超过年龄上限的条目应当被删（哪怕总量很小）")
	}
	if _, err := os.Stat(oldJSON); err == nil {
		t.Fatal("旁挂元信息应当跟着删")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("新条目不该被删: %v", err)
	}
}

// 十分钟宽限：刚写进去的（哪怕已经超过年龄上限的伪造时间）不动——网关拿到的
// 只是一个路径，可能还没 open。现实中两者不会同时成立（30 天 >> 10 分钟），
// 这条守的是「宽限优先于年龄」这个顺序。
func TestTrimCacheRespectsGraceWindow(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)
	fresh := filepath.Join(dir, "just-written.pdf")
	if err := os.WriteFile(fresh, []byte("%PDF"), 0o600); err != nil {
		t.Fatalf("写缓存: %v", err)
	}
	c.Trim()
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("刚写的条目不该被删: %v", err)
	}
}

// 启动时的 Trim 要顺手收掉崩溃/取消留下的 job-* 临时目录。
func TestTrimCacheRemovesStaleJobDirs(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)
	job := filepath.Join(dir, "job-123456")
	if err := os.MkdirAll(job, 0o755); err != nil {
		t.Fatalf("建临时目录: %v", err)
	}
	old := time.Now().Add(-2 * jobStaleAge)
	if err := os.Chtimes(job, old, old); err != nil {
		t.Fatal(err)
	}
	freshJob := filepath.Join(dir, "job-active")
	if err := os.MkdirAll(freshJob, 0o755); err != nil {
		t.Fatalf("建进行中的临时目录: %v", err)
	}
	c.Trim()
	if _, err := os.Stat(job); err == nil {
		t.Fatal("残留的 job-* 目录应当被删")
	}
	if _, err := os.Stat(freshJob); err != nil {
		t.Fatalf("正在转换的 job-* 目录不能被回收删掉: %v", err)
	}
}

// Clear 清空缓存目录（卸载引擎时调用），但不碰用户手工放进去的别的东西。
func TestClearRemovesCacheButNotForeignFiles(t *testing.T) {
	dir := t.TempDir()
	c := New(&fakeRunner{ready: true}, dir)
	for _, name := range []string{"a-1-1-v-v.pdf", "a-1-1-v-v.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatalf("写 %s: %v", name, err)
		}
	}
	foreign := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(foreign, []byte("hand-made"), 0o600); err != nil {
		t.Fatalf("写外部文件: %v", err)
	}
	job := filepath.Join(dir, "job-abc")
	if err := os.MkdirAll(job, 0o755); err != nil {
		t.Fatalf("建临时目录: %v", err)
	}
	old := time.Now().Add(-2 * jobStaleAge)
	if err := os.Chtimes(job, old, old); err != nil {
		t.Fatal(err)
	}
	freshJob := filepath.Join(dir, "job-active")
	if err := os.MkdirAll(freshJob, 0o755); err != nil {
		t.Fatalf("建进行中的临时目录: %v", err)
	}

	if err := c.Clear(); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读目录: %v", err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if len(names) != 2 || names[0] != "job-active" || names[1] != "notes.txt" {
		t.Fatalf("清空后只该剩进行中的 job-active 与 notes.txt，实际 %v", names)
	}
}

// 目录不存在时 Clear 不算失败（第一次就点卸载）。
func TestClearOnMissingDir(t *testing.T) {
	c := New(&fakeRunner{ready: true}, filepath.Join(t.TempDir(), "never-created"))
	if err := c.Clear(); err != nil {
		t.Fatalf("目录不存在时 Clear 应当成功，得到 %v", err)
	}
}
