// Package officepreview 把工作区里的 Word / 演示文档用内置 LibreOffice 引擎
// 转成 PDF，供右侧栏预览。
//
// 为什么转 PDF，而不是逐页 PNG：右侧栏里的 Office 文档是**读**的，不是看的。
// PDF 交给浏览器自带的阅读器，用户能选中文字、搜索、翻页、缩放；PNG 只能看，
// 而且 30 页演示文稿在 144dpi 下是 4MB 图片。引擎本来就有 convert 子命令
// （见 cmd/ccweb/mcpoffice.go 的 office_convert），这条路不需要新能力。
//
// 为什么不由前端解析：docx-preview / 自写的 pptx 解析器只还原「一眼看得见什么」，
// 分页、图表、SmartArt、精确字体度量各有缺口，而且那些缺口是**结构性**的
// （lib/pptx.ts 明确不还原图表）。引擎渲染与桌面打开一致，代价是要起一次进程。
// 所以引擎是默认路径，前端解析器退化成「引擎不可用时的兜底」。
//
// 为什么缓存到磁盘：一次转换要起一次 node + LibreOffice（实测冷启动约 1 秒，
// 20 页 docx 约 4.6 秒、30 页 pptx 约 5.9 秒）。用户会在标签之间来回切，
// 切回来又转一遍是不可接受的。缓存键把「文件内容指纹（大小 + mtime）」与
// 「引擎版本」一起编进文件名：文件改了就换了名字、引擎升级也换了名字，旧条目
// 自然失效——不需要另存一份索引，也就不会出现「索引与 PDF 不同步」。
package officepreview

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/officebin"
)

// Exts 是**只能**由引擎渲染的扩展名（相对工作区的路径按小写扩展名判定）。
//
// 刻意不含 xlsx / xls / ods：表格预览仍走前端解析器（`preview/XlsxPreview`），
// 右侧栏要的是「按列读一张表」，PDF 里的表格既不能对齐读也不能点。表格这一轮不动。
//
// 含宏变体（.docm / .pptm）与 ODF：LibreOffice 都读得动，浏览器端没有可信解析器。
var Exts = map[string]bool{
	".doc": true, ".docx": true, ".docm": true, ".odt": true,
	".ppt": true, ".pptx": true, ".pptm": true, ".odp": true,
}

// MaxInputBytes 是送进引擎的单文件上限。
//
// 与 CLI 自己的 maxInputBytes（64MB）对齐：超过它引擎直接报 input-too-large，
// 在网关这一层先挡住能给出更可读的话。/api/fs/blob 的 32MB 说的是浏览器内存，
// 两者不是同一件事，别混用。
const MaxInputBytes = 64 << 20

// 缓存目录的体积上限与回收目标。
//
// 缓存是**可再生**的：删掉只是下次重转一遍，所以上限按「够用就好」给，
// 不按「用户可能存多少文档」给——NAS 的数据目录不该被预览缓存吃掉几个 GB。
const (
	cacheMaxBytes  = 256 << 20
	cacheTrimBytes = 192 << 20
)

// cacheMaxAge 是单条缓存的**年龄上限**（30 天没被访问过就删）。
//
// 为什么光有总量上限不够：只在「又转了一次」时才跑回收，所以
//   - 用户看完一份文档、之后再也不开 Office 文件 → 目录永远不清；
//   - 文件被删/改名、引擎或字体升级之后，旧键的条目**再也不会被命中**，
//     但也没人删它（实测：字体版本进键之后，一批豆腐块 PDF 就那么躺着）。
//
// 30 天是取舍：再打开一份一个月前的文档要重转一次（实测 1–6 秒），
// 而失效条目不至于长期占地。**改这个值要同时想过**「用户把它当常用参考文档吗」。
const cacheMaxAge = 30 * 24 * time.Hour

// maxConcurrent 是同时进行的转换数上限。
//
// 每次转换都起一个 node + LibreOffice（实测并发两份能跑通，各占几百 MB），
// 而右侧栏同一时刻只显示一个文件。2 是「用户快速连点两个文件时不用排队」
// 与「不把 NAS 内存打满」之间的折中。
const maxConcurrent = 2

var (
	// ErrUnsupported 表示这个扩展名不走引擎预览。
	ErrUnsupported = errors.New("officepreview: 该文件类型不支持引擎预览")
	// ErrTooLarge 表示输入文件超过 MaxInputBytes。
	ErrTooLarge = errors.New("officepreview: 文件超过引擎输入上限")
	// ErrNoEngine 表示引擎没装（或自检说它起不来）。
	ErrNoEngine = errors.New("officepreview: Office 引擎不可用")
)

// Runner 是 officepreview 对 officebin.Manager 的最小依赖。
//
// 抽成接口是为了单测：不想为了验证一次缓存命中就去装 260MB 的引擎、起一个
// LibreOffice。生产装配只有 officebin.Manager 一个实现。
type Runner interface {
	// Ready 报告「引擎真的能跑」（已安装，且自检没说它起不来）。
	Ready() bool
	// RunCLI 跑一条 dsoffice 子命令。
	RunCLI(ctx context.Context, args ...string) officebin.CLIRun
}

// Result 是一次转换的结果。
type Result struct {
	// Path 是缓存里那份 PDF 的绝对路径。
	Path string
	// ModTime 是这个 PDF 的写盘时刻（给 http.ServeContent 用）。
	ModTime int64
	// MissingFonts 是引擎报告的「本机没有这些字体」。
	//
	// 它不改变文档本身，但会让观感与用户平时看到的不同（版式还在，字形是替代的），
	// 界面要能说出来——这正是「界面上写着什么就得真的是那样」的一条。
	MissingFonts []string
	// PageCount 是文档页数（引擎按页报，不是按渲染出的图片张数）。
	PageCount int
	// Cached 表示这次没有真的转换（命中了磁盘缓存）。
	Cached bool
}

// meta 是与 PDF 同名的旁挂信息（`<key>.json`）。
//
// 为什么另存一个小文件而不是塞进 PDF 的注释：改 PDF 字节就得重写它，
// 而那份 PDF 是引擎吐出来的原样产物，不该被我们动。旁挂文件丢了也无所谓
// （界面少一条「缺字体」提示），但**坏掉的 PDF 不行**，所以两者分开写。
type meta struct {
	PageCount    int      `json:"page_count"`
	MissingFonts []string `json:"missing_fonts,omitempty"`
	KitVersion   string   `json:"kit_version"`
	EngineVer    string   `json:"engine_version"`
	Source       string   `json:"source"`
}

// FontProvider 是 officepreview 需要字体管理器回答的那一个（比较短的）问题。
//
// 抽成接口：单测不该为了「取一个缓存键标签」去准备 90MB 字体。
// 为 nil 表示没有托管字体，键里记 "nofont"。
type FontProvider interface {
	// Key 是**当前生效字体集合**的短标识。
	//
	// 它进缓存键：字体版本一变，旧的渲染结果就不能再复用（实测：字体装上之前
	// 转出来的 PDF 里只有 DejaVuSans，中文全是豆腐块）。用「版本 + 是否已装」
	// 而不是文件 mtime：mtimes 在重装/复制之后会变，但内容没变——那样会让缓存
	// 无谓失效，而真正改变渲染的是「装了哪一版字体」。
	Key() string
}

// Converter 是带磁盘缓存的转换器。并发安全。
type Converter struct {
	runner Runner
	dir    string
	fonts  FontProvider

	mu sync.Mutex
	// inflight 按缓存键合并并发请求：两个标签同时打开同一份文件时只转一次。
	inflight map[string]*flight
	// sem 限制同时进行的转换数（见 maxConcurrent）。
	sem chan struct{}
}

// jobStaleAge 是残留临时目录的回收门槛：转换任务自己会 defer 清理，超过这个
// 时长还没清掉的只可能是崩溃 / 强杀留下的；正在转换的 job-* 不能被回收删掉。
const jobStaleAge = 30 * time.Minute

type flight struct {
	done chan struct{}
	res  Result
	err  error
}

// New 建一个转换器。dir 是缓存目录（第一次写时自动创建）。
func New(runner Runner, dir string) *Converter {
	return &Converter{
		runner:   runner,
		dir:      dir,
		inflight: map[string]*flight{},
		sem:      make(chan struct{}, maxConcurrent),
	}
}

// SetFonts 接上托管字体的提供者（装配层调用一次；为 nil 表示没有）。
func (c *Converter) SetFonts(p FontProvider) {
	c.mu.Lock()
	c.fonts = p
	c.mu.Unlock()
}

// Dir 返回缓存目录（状态接口与排障用）。
func (c *Converter) Dir() string { return c.dir }

// Enabled 报告「现在走引擎预览行不行」。
//
// 网关用它把「引擎没装」在碰文件之前就答成 503：那不是错误，是「这台机器上这条
// 路走不通」，前端据此退回内置解析器（安装 LibreOffice 是可选动作，见
// docs/pitfalls/office-preview.md）。
func (c *Converter) Enabled() bool {
	if c == nil || c.runner == nil {
		return false
	}
	return c.runner.Ready()
}

// Supported 报告这个扩展名（含点、大小写不敏感）走不走引擎预览。
func Supported(ext string) bool { return Exts[strings.ToLower(ext)] }

// Convert 把 input 转成 PDF，返回缓存里的路径。
//
// input 必须是**绝对路径**：工作区围栏由网关负责，这里只管转换。
func (c *Converter) Convert(ctx context.Context, input string) (Result, error) {
	info, err := os.Stat(input)
	if err != nil {
		return Result{}, fmt.Errorf("officepreview: 读取文件信息: %w", err)
	}
	if info.IsDir() {
		return Result{}, fmt.Errorf("officepreview: %s 是目录", filepath.Base(input))
	}
	if !Supported(filepath.Ext(input)) {
		return Result{}, ErrUnsupported
	}
	if info.Size() > MaxInputBytes {
		return Result{}, ErrTooLarge
	}
	if !c.Enabled() {
		return Result{}, ErrNoEngine
	}

	key, err := c.cacheKey(input, info)
	if err != nil {
		return Result{}, err
	}
	// 命中：连锁都不用抢（文件在就是结论）。
	if res, ok := c.hit(key); ok {
		return res, nil
	}

	// 同一个文件的并发请求合并成一次转换。
	c.mu.Lock()
	if f, ok := c.inflight[key]; ok {
		c.mu.Unlock()
		select {
		case <-f.done:
			return f.res, f.err
		case <-ctx.Done():
			return Result{}, ctx.Err()
		}
	}
	f := &flight{done: make(chan struct{})}
	c.inflight[key] = f
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.inflight, key)
		c.mu.Unlock()
		close(f.done)
	}()

	// 拿锁之前的那一瞬间，别人可能刚好替我们转好了。
	if res, ok := c.hit(key); ok {
		f.res = res
		return res, nil
	}

	f.res, f.err = c.convert(ctx, input, key)
	return f.res, f.err
}

// convert 是真正起进程的那一段。
func (c *Converter) convert(ctx context.Context, input, key string) (Result, error) {
	if err := os.MkdirAll(c.dir, 0o755); err != nil {
		return Result{}, fmt.Errorf("officepreview: 创建缓存目录: %w", err)
	}
	select {
	case c.sem <- struct{}{}:
		defer func() { <-c.sem }()
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}

	// 输出必须落在一个**还没有同名文件**的目录里、且父目录得存在：
	// `dsoffice convert --output` 对已存在的目标直接 EEXIST（实测），
	// 而它不会自己建目录。临时目录同时在缓存目录下，rename 才是同盘操作。
	tmp, err := os.MkdirTemp(c.dir, "job-")
	if err != nil {
		return Result{}, fmt.Errorf("officepreview: 创建临时目录: %w", err)
	}
	defer os.RemoveAll(tmp)
	out := filepath.Join(tmp, "out.pdf")

	run := c.runner.RunCLI(ctx, "convert", "--input", input, "--output", out)
	stdout := strings.TrimSpace(run.Stdout)
	stderr := strings.TrimSpace(run.Stderr)
	var payload struct {
		Code         string   `json:"code"`
		Error        string   `json:"error"`
		PageCount    int      `json:"pageCount"`
		MissingFonts []string `json:"missingFonts"`
	}
	// 失败也是 JSON（见 officebin.RunCLI 的说明），所以解析失败不单独报。
	// **两路都要读**：实测「输入不是合法 OOXML」这一类是打在 **stderr** 上的
	// （CLI 顶层 catch 走 stderr），而转格式失败打在 stdout。只读 stdout 会让
	// 用户看到一整串原始 JSON 而不是一句原因。
	if stdout != "" {
		_ = json.Unmarshal([]byte(stdout), &payload)
	}
	if payload.Error == "" && stderr != "" {
		var fromErr struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(stderr), &fromErr) == nil {
			if payload.Code == "" {
				payload.Code = fromErr.Code
			}
			payload.Error = fromErr.Error
		}
	}
	if run.Err != nil || payload.Code == "failed" || (payload.Code != "" && payload.Error != "") {
		switch payload.Code {
		case "input-too-large":
			return Result{}, ErrTooLarge
		case "unsupported-format":
			return Result{}, ErrUnsupported
		case "invalid-document":
			// 这条最常见（加密文档 / 损坏的 zip / 扩展名骗人），单独给一句人话：
			// 原文「Input is not a supported, bounded OOXML archive」对用户没意义。
			return Result{}, fmt.Errorf("officepreview: 文档无法解析（可能已加密或文件损坏）")
		}
		// 超时/取消是调用方的事（网关按 504 回），原样把 context 错误交回去。
		if ctxErr := ctx.Err(); ctxErr != nil {
			return Result{}, ctxErr
		}
		reason := payload.Error
		if reason == "" {
			reason = stderr
		}
		if reason == "" && run.Err != nil {
			reason = run.Err.Error()
		}
		return Result{}, fmt.Errorf("officepreview: 转换失败: %s", truncate(reason, 400))
	}
	if st, err := os.Stat(out); err != nil || st.Size() == 0 {
		return Result{}, errors.New("officepreview: 引擎没有产出 PDF")
	}

	pdfPath := filepath.Join(c.dir, key+".pdf")
	// 先写临时邻居再 rename：并发读者要么看到旧的、要么看到完整的新文件，
	// 不会读到半截 PDF（浏览器对半截 PDF 的反应就是「文件已损坏」）。
	if err := os.Rename(out, pdfPath); err != nil {
		return Result{}, fmt.Errorf("officepreview: 落入缓存: %w", err)
	}
	// 旁挂信息：写失败不影响预览本身，只是少一条「缺字体」提示。
	if b, mErr := json.Marshal(meta{
		PageCount:    payload.PageCount,
		MissingFonts: payload.MissingFonts,
		KitVersion:   officebin.KitVersion,
		EngineVer:    officebin.EngineVersion,
		Source:       filepath.Base(input),
	}); mErr == nil {
		_ = os.WriteFile(filepath.Join(c.dir, key+".json"), b, 0o600)
	}

	res, ok := c.hit(key)
	if !ok {
		return Result{}, errors.New("officepreview: 缓存文件写完却读不到")
	}
	res.Cached = false
	c.trimCache(key)
	return res, nil
}

// cacheKey 生成缓存键（不含扩展名）。
//
// 四段信息都在名字里：路径的 sha256、输入文件的**内容指纹**（大小 + mtime 纳秒）、
// 引擎版本、**字体版本**。前两个解决「文件改了」，后两个解决「渲染条件变了」。
//
// **字体版本必须进键**：实测踩过——一份 .doc 在字体还没装时转出来是整页豆腐块，
// 那份 PDF 被缓存下来；装上 Noto CJK 之后同一个文件仍然命中旧缓存，界面永远显示
// 豆腐块，而命令行直接跑引擎却是好的。字体换了 OCR 也换不了「已经写错的 PDF」，
// 只能让它换一个名字。
func (c *Converter) cacheKey(input string, info os.FileInfo) (string, error) {
	abs, err := filepath.Abs(input)
	if err != nil {
		return "", fmt.Errorf("officepreview: 解析路径: %w", err)
	}
	sum := sha256.Sum256([]byte(abs))
	fontTag := ""
	if c.fonts != nil {
		fontTag = c.fonts.Key()
	}
	if fontTag == "" {
		fontTag = "nofont"
	}
	return fmt.Sprintf("%s-%d-%d-%s-%s-%s",
		hex.EncodeToString(sum[:8]),
		info.Size(),
		info.ModTime().UnixNano(),
		officebin.KitVersion,
		officebin.EngineVersion,
		fontTag,
	), nil
}

// hit 读缓存：PDF 在就是命中，旁挂信息有就一并带上。
func (c *Converter) hit(key string) (Result, bool) {
	path := filepath.Join(c.dir, key+".pdf")
	st, err := os.Stat(path)
	if err != nil || st.IsDir() || st.Size() == 0 {
		return Result{}, false
	}
	res := Result{Path: path, ModTime: st.ModTime().Unix(), Cached: true}
	if b, readErr := os.ReadFile(filepath.Join(c.dir, key+".json")); readErr == nil {
		var m meta
		if json.Unmarshal(b, &m) == nil {
			res.PageCount = m.PageCount
			res.MissingFonts = m.MissingFonts
		}
	}
	return res, true
}

// trimCache 回收缓存：先按年龄淘汰，再按总量从旧到新削到 cacheTrimBytes 以下。
//
// 两条规则是**独立**的：
//   - 年龄：超过 cacheMaxAge 没被访问的一律删（失效条目就靠这条收掉）；
//   - 总量：超过 cacheMaxBytes 时继续按 mtime 削。
//
// 只碰 `.pdf` / `.json` 与残留的 `job-*` 目录：缓存目录里本该只有这些，
// 万一用户手工放过别的东西，也不替人做决定。
//
// `keep` 是本次刚写进去的那个键：它可能是全新的（访问时间回拨不了），
// 但即便如此也不删——网关拿到的只是一个路径，可能还没 open。
func (c *Converter) trimCache(keep string) {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	type item struct {
		path string
		size int64
		mod  int64
	}
	var (
		total int64
		items []item
	)
	for _, e := range entries {
		full := filepath.Join(c.dir, e.Name())
		info, statErr := e.Info()
		if statErr != nil {
			continue
		}
		if e.IsDir() {
			// 被取消 / 崩溃的任务留下的临时目录：只收「已经凉了」的（见 jobStaleAge），
			// 不能把正在并发转换的 job-* 删掉（另一路转换成功后的 trimCache 或启动
			// Trim 会把它正在写的目录删走）。
			if strings.HasPrefix(e.Name(), "job-") && time.Since(info.ModTime()) > jobStaleAge {
				_ = os.RemoveAll(full)
			}
			continue
		}
		if !strings.HasSuffix(e.Name(), ".pdf") {
			continue
		}
		total += info.Size()
		items = append(items, item{path: full, size: info.Size(), mod: info.ModTime().UnixNano()})
	}
	// 刚从缓存里取出来正在用的那几份不能被回收：网关拿到的只是一个路径，
	// 它可能还没 open。留十分钟的宽限，回收只动「明显已经凉了」的条目。
	recentCutoff := time.Now().Add(-10 * time.Minute).UnixNano()
	ageCutoff := time.Now().Add(-cacheMaxAge).UnixNano()
	sort.Slice(items, func(i, j int) bool { return items[i].mod < items[j].mod })

	// 第一轮：年龄。**不受总量影响**——过期就该走，哪怕目录还很空。
	for _, it := range items {
		if it.mod > ageCutoff || it.mod > recentCutoff {
			continue
		}
		if strings.TrimSuffix(filepath.Base(it.path), ".pdf") == keep {
			continue
		}
		if err := os.Remove(it.path); err != nil {
			continue
		}
		_ = os.Remove(strings.TrimSuffix(it.path, ".pdf") + ".json")
		total -= it.size
	}

	if total <= cacheMaxBytes {
		return
	}
	// 第二轮：总量，从旧到新削。
	for _, it := range items {
		if total <= cacheTrimBytes {
			return
		}
		if strings.TrimSuffix(filepath.Base(it.path), ".pdf") == keep || it.mod > recentCutoff {
			continue
		}
		if err := os.Remove(it.path); err != nil {
			continue
		}
		// 旁挂信息跟着 PDF 一起走，否则会在缓存目录里越积越多（它们很小，
		// 但「一条都不删」意味着这个目录永远只增不减）。
		_ = os.Remove(strings.TrimSuffix(it.path, ".pdf") + ".json")
		total -= it.size
	}
}

// Trim 主动跑一次回收（启动时、卸载引擎时调用）。
//
// 为什么需要它单独存在：trimCache 只在「转换成功之后」被调用，所以
// 「用户看完就再也没打开过 Office 文件」的那台机器上，缓存永远不清。
// 启动时跑一次，把年龄超限与残留临时目录先收掉。
func (c *Converter) Trim() { c.trimCache("") }

// Clear 清空整个缓存目录（卸载引擎 / 清理旧版本时调用）。
//
// 卸载之后这些 PDF 再没有任何用处：它们只有那个引擎才生成得出来，而
// 缓存目录又不在 CCWEB_OFFICE_DIR 里（它是 CCWEB_OFFICE_PREVIEW_DIR），
// 「删掉运行时」不会顺带删到它——用户看到的就是「我都卸载了还占着地方」。
//
// 只删 `.pdf` / `.json` 与 `job-*` 目录，不动别的文件（与 trimCache 同一条口径）。
func (c *Converter) Clear() error {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("officepreview: 读取缓存目录: %w", err)
	}
	for _, e := range entries {
		full := filepath.Join(c.dir, e.Name())
		if e.IsDir() {
			if strings.HasPrefix(e.Name(), "job-") {
				if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > jobStaleAge {
					_ = os.RemoveAll(full)
				}
			}
			continue
		}
		if !strings.HasSuffix(e.Name(), ".pdf") && !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		_ = os.Remove(full)
	}
	return nil
}

// truncate 按 rune 截断一行文本（引擎的错误栈可能很长，界面只显示第一段）。
func truncate(s string, limit int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit]) + "…"
}
