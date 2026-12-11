package search

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// stubSerp 把「取一张 SERP」换成固定响应：三个引擎的地址是写死的，单测只能在这一层
// 打桩。返回值按 URL 里的主机名分派，模拟「DDG 挂了、Bing 还活着」这类真实组合。
func stubSerp(t *testing.T, fn func(url string) (string, error)) *[]string {
	t.Helper()
	var calls []string
	prev := fetchSerp
	fetchSerp = func(_ context.Context, url, _ string, _ string, _ bool) (string, error) {
		calls = append(calls, url)
		return fn(url)
	}
	t.Cleanup(func() { fetchSerp = prev })
	return &calls
}

// resetCooldowns 清掉进程内的冷却缓存，避免用例之间互相干扰。
func resetCooldowns(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	return dir
}

// ddgHTML 是一份最小可解析的 DDG html 结果页：与真实结构一致（标题/链接/摘要都在
// `result results_links` 块里），链接是 `uddg=` 包装过的真实地址。
const ddgHTML = `
<div class="result results_links results_links_deep result--no-result">
  <div class="links_main links_deep result__body">
    <h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.dev%2Fblog%2Fcontext&amp;rut=abc">Go 官方博客：context 包</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.dev%2Fblog%2Fcontext">在 Go 里 context 控制取消与超时。</a>
    <div class="clear"></div>
  </div>
</div>
<div class="result results_links results_links_deep">
  <div class="links_main links_deep result__body">
    <h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpkg.go.dev%2Fcontext&amp;rut=def">pkg.go.dev/context</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpkg.go.dev%2Fcontext">Package context 定义了 Context 类型。</a>
    <div class="clear"></div>
  </div>
</div>
`

const bingHTML = `<html><head><title>golang context - 搜索</title></head><body>
<li class="b_algo"><div class="b_tpcn"><a href="https://www.bing.com/ck/a?!&amp;&amp;u=a1aHR0cHM6Ly9nby5kZXYvYmxvZy9jb250ZXh0&amp;ptn=3"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;u=a1aHR0cHM6Ly9nby5kZXYvYmxvZy9jb250ZXh0">Go 官方博客：context</a></h2></a><cite>https://go.dev › blog › context</cite>
<p class="b_lineclamp2">在 Go 里 context 控制取消与超时。</p></li>
<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=abc123&amp;hsh=def">pkg.go.dev/context</a></h2><cite>https://pkg.go.dev › context</cite>
<p>Package context 定义了 Context 类型。</p></li>
</body></html>`

func TestFreeSearchParsesDuckDuckGo(t *testing.T) {
	dir := resetCooldowns(t)
	stubSerp(t, func(url string) (string, error) {
		if !strings.Contains(url, "html.duckduckgo.com") {
			t.Fatalf("第一个引擎应该是 DDG html，实际 %s", url)
		}
		return ddgHTML, nil
	})
	out := FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: dir})
	if out.Engine != "DuckDuckGo" {
		t.Fatalf("引擎 = %q，想要 DuckDuckGo（%v）", out.Engine, out.Attempts)
	}
	if len(out.Results) != 2 {
		t.Fatalf("应解析出 2 条，实际 %d", len(out.Results))
	}
	// uddg= 里是真实地址，不解码的话模型拿到的是 duckduckgo.com 的跳转壳。
	if out.Results[0].URL != "https://go.dev/blog/context" {
		t.Fatalf("URL = %q", out.Results[0].URL)
	}
	if !strings.Contains(out.Results[0].Title, "context") {
		t.Fatalf("标题 = %q", out.Results[0].Title)
	}
	if out.Results[1].Snippet == "" {
		t.Fatal("摘要不该为空")
	}
}

func TestFreeSearchParsesBingAndDecodesRedirect(t *testing.T) {
	dir := resetCooldowns(t)
	// 真实的新版 Bing 结果页：链接是 `bing.com/ck/a?!&&u=a1<base64url>`（部分变体没有
	// u 参数），域名只出现在 <cite> 里。
	stubSerp(t, func(url string) (string, error) {
		if strings.Contains(url, "bing.com") {
			return bingHTML, nil
		}
		// DDG 两档都回空页（模拟被打标后的结果）。
		return "<html>nothing</html>", nil
	})
	out := FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: dir})
	if out.Engine != "Bing" {
		t.Fatalf("引擎 = %q（%v）", out.Engine, out.Attempts)
	}
	if len(out.Results) != 2 {
		t.Fatalf("应解析出 2 条，实际 %d", len(out.Results))
	}
	// 带 u=a1 的那条能解出真实地址。
	if out.Results[0].URL != "https://go.dev/blog/context" {
		t.Fatalf("ck/a 带 u 参数时应解出真地址，实际 %q", out.Results[0].URL)
	}
	// 不带 u 参数的壳解不出来：URL 保持跳转，但 Site 必须有域名，
	// 否则每条结果看起来都是一模一样的 bing.com/ck/a。
	if !strings.HasPrefix(out.Results[1].URL, "https://www.bing.com/ck/a") {
		t.Fatalf("解不出的跳转壳应原样保留，实际 %q", out.Results[1].URL)
	}
	if out.Results[1].Site != "pkg.go.dev" {
		t.Fatalf("Site = %q，想要 pkg.go.dev", out.Results[1].Site)
	}
}

// 最要紧的一条：Bing 会拒绝对可疑出口返回**完全无关的缓存页**（实测拿到过腾讯新闻
// 首页），页面里 0 个 b_algo。没有相关性校验，这种情况会变成「搜到了 0 条」还是
// 「喂给模型一堆垃圾」全看解析器碰巧认出了什么。
func TestFreeSearchDropsUnrelatedPage(t *testing.T) {
	dir := resetCooldowns(t)
	// 无关页：结构上像结果（有 b_algo、有标题），但内容和查询毫无关系。
	unrelated := `<html><head><title>腾讯网-要闻</title></head><body>
<li class="b_algo"><h2><a href="https://news.qq.com/a">今日热点</a></h2><p>持续更新的重要新闻与热点报道。</p></li>
</body></html>`
	stubSerp(t, func(url string) (string, error) {
		if strings.Contains(url, "bing.com") {
			return unrelated, nil
		}
		return "<html>nothing</html>", nil
	})
	out := FreeSearch(context.Background(), "中国半导体出口数据", FreeOptions{Count: 5, DataDir: dir})
	if len(out.Results) != 0 {
		t.Fatalf("无关页面不该当成结果: %+v", out.Results)
	}
	found := false
	for _, a := range out.Attempts {
		if strings.Contains(a, "与查询无关") {
			found = true
		}
	}
	if !found {
		t.Fatalf("要说明「页面与查询无关」，否则用户以为网上真没这条: %v", out.Attempts)
	}
}

// 反爬之后要冷却：否则同一个已打标的出口 IP 会被每个新会话重新撞一遍
// （`ccweb mcp-web` 是每会话一个子进程，冷却必须落盘）。
func TestFreeSearchCoolsDownAfterBotWall(t *testing.T) {
	dir := resetCooldowns(t)
	var ddgCalls int
	stubSerp(t, func(url string) (string, error) {
		if strings.Contains(url, "duckduckgo.com") {
			ddgCalls++
			return "", errBotWall
		}
		return bingHTML, nil
	})
	first := FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: dir})
	if first.Engine != "Bing" {
		t.Fatalf("DDG 撞墙后应该落到 Bing，实际 %q（%v）", first.Engine, first.Attempts)
	}
	if ddgCalls != 2 {
		// DDG html + DDG lite：两条路都撞墙才轮到 Bing。
		t.Fatalf("DDG 两条路各撞一次，实际 %d 次", ddgCalls)
	}
	// 冷却文件要真的落盘：新进程（这里用「重新读文件」模拟）也看得到。
	if _, err := os.Stat(filepath.Join(dir, "search-cooldowns.json")); err != nil {
		t.Fatalf("冷却状态应落盘: %v", err)
	}

	// 第二次：DDG 应该被直接跳过，一个请求都不发。
	ddgCalls = 0
	second := FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: dir})
	if ddgCalls != 0 {
		t.Fatalf("冷却中的引擎不该再发请求，实际 %d 次", ddgCalls)
	}
	if second.Engine != "Bing" {
		t.Fatalf("第二次也应落到 Bing，实际 %q", second.Engine)
	}
	var skipped bool
	for _, a := range second.Attempts {
		if strings.Contains(a, "暂时跳过") {
			skipped = true
		}
	}
	if !skipped {
		t.Fatalf("要报「暂时跳过」而不是静默换引擎: %v", second.Attempts)
	}
}

func TestFreeSearchReportsEveryFailure(t *testing.T) {
	dir := resetCooldowns(t)
	stubSerp(t, func(url string) (string, error) {
		return "", errNet
	})
	out := FreeSearch(context.Background(), "x", FreeOptions{Count: 5, DataDir: dir})
	if len(out.Results) != 0 || out.Engine != "" {
		t.Fatalf("全失败应回空: %+v", out)
	}
	if len(out.Attempts) != 3 {
		t.Fatalf("三条路都要有记录，实际 %v", out.Attempts)
	}
}

// 空查询不该发起任何请求。
func TestFreeSearchRejectsEmptyQuery(t *testing.T) {
	dir := resetCooldowns(t)
	calls := stubSerp(t, func(string) (string, error) { return ddgHTML, nil })
	out := FreeSearch(context.Background(), "   ", FreeOptions{Count: 5, DataDir: dir})
	if len(*calls) != 0 || len(out.Results) != 0 {
		t.Fatalf("空查询不该发请求: %v", *calls)
	}
}

// mkt 与 Accept-Language **必须配对**：实测 Bing 在两者不一致时返回 0 条
// （mkt=zh-CN 配 en 头、mkt=en-US 配 zh 头都中过）。这条映射错一次，
// 免费引擎就变成「永远搜不到」。
func TestMarketAcceptLanguage(t *testing.T) {
	cases := []struct {
		market, locale, want string
	}{
		// 显式 market：语言按 market 反推，locale 不参与。
		{"zh-CN", "en", "zh-CN,zh;q=0.9,en;q=0.8"},
		{"en-US", "zh", "en-US,en;q=0.9"},
		{"ja-JP", "zh", "ja-JP,ja;q=0.9,en;q=0.8"},
		// 空 market：不发 mkt，语言按界面语言。
		{"", "zh", "zh-CN,zh;q=0.9,en;q=0.8"},
		{"", "en", "en-US,en;q=0.9"},
		// 未知但合法的 market：原样当语言用，不瞎猜档案。
		{"it-IT", "zh", "it-IT,it;q=0.9,en;q=0.8"},
	}
	for _, c := range cases {
		if got := MarketAcceptLanguage(c.market, c.locale); got != c.want {
			t.Errorf("MarketAcceptLanguage(%q,%q) = %q，想要 %q", c.market, c.locale, got, c.want)
		}
	}
}

// 相关性校验：单字/纯数字判不了就放行，别把正常结果误杀。
func TestLooksRelevant(t *testing.T) {
	hits := []Result{{Title: "Go 官方博客：context 包", Snippet: "context 控制取消"}}
	if !looksRelevant("golang context", hits) {
		t.Fatal("标题命中查询词应判为相关")
	}
	if looksRelevant("golang context", []Result{{Title: "今日热点", Snippet: "重要新闻"}}) {
		t.Fatal("完全无关的标题应判为不相关")
	}
	// 纯符号 / 单字查询：没有可比对的 token，一律放行。
	if !looksRelevant("？！", hits) {
		t.Fatal("无 token 的查询应放行")
	}
}

// Bing 的无关页只能靠 <title> 认出来：正常的空结果页标题是「<查询> - 搜索」。
func TestPageTitleUnrelated(t *testing.T) {
	page := func(title string) string { return "<html><head><title>" + title + "</title></head></html>" }
	if pageTitleUnrelated("中国半导体出口数据", page("腾讯网-要闻")) != true {
		t.Fatal("标题与查询毫无交集应判为无关页")
	}
	if pageTitleUnrelated("中国半导体出口数据", page("中国半导体出口数据 - 搜索")) != false {
		t.Fatal("回显查询的空结果页不是无关页")
	}
	if pageTitleUnrelated("golang context", page("golang context - Search")) != false {
		t.Fatal("英文空结果页同理")
	}
}

// 冷却表要能容忍坏文件：手改 / 半截 JSON 不该让搜索整个崩掉。
func TestCooldownToleratesBrokenFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "search-cooldowns.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	cd := cooldownsFor(dir)
	if _, _, ok := cd.active(FreeEngineDDG, time.Now()); ok {
		t.Fatal("坏文件不该被读成「正在冷却」")
	}
	cd.arm(FreeEngineDDG, "反爬校验", 1)
}

func TestClassifySerp(t *testing.T) {
	// 202 是 DDG 的挑战页（实测 lite 端点第一次就 202），必须归类为反爬而不是网络错误：
	// 前者要冷却，后者只是换一个引擎。
	if err := classifySerp(202, ""); !errors.Is(err, errBotWall) {
		t.Fatalf("202 应归为反爬: %v", err)
	}
	if err := classifySerp(200, "<html>…captcha…</html>"); !errors.Is(err, errBotWall) {
		t.Fatalf("验证页关键字应归为反爬: %v", err)
	}
	if err := classifySerp(500, "<html>oops</html>"); !errors.Is(err, errNet) {
		t.Fatalf("5xx 应归为网络错误: %v", err)
	}
	if err := classifySerp(200, ddgHTML); err != nil {
		t.Fatalf("正常页面不该报错: %v", err)
	}
}

// 传输方向按引擎定：DDG 先代理（国内直连是被墙的 TCP 黑洞），Bing 先直连
// （代理出口更容易被降级成空页）。这条顺序错了，两种部署各有一半引擎用不了。
func TestFreeSearchTransportOrder(t *testing.T) {
	dir := resetCooldowns(t)
	var ddgPrefer, bingPrefer []bool
	prev := fetchSerp
	fetchSerp = func(_ context.Context, url, _ string, proxy string, prefer bool) (string, error) {
		if proxy == "" {
			t.Fatalf("配了代理就该把代理传下去: %s", url)
		}
		if strings.Contains(url, "duckduckgo.com") {
			ddgPrefer = append(ddgPrefer, prefer)
			return "", errNet // 直连被墙 → 换下一个引擎
		}
		bingPrefer = append(bingPrefer, prefer)
		return bingHTML, nil
	}
	t.Cleanup(func() { fetchSerp = prev })

	out := FreeSearch(context.Background(), "golang context", FreeOptions{
		Count: 5, DataDir: dir, Proxy: "http://127.0.0.1:7890",
	})
	if out.Engine != "Bing" {
		t.Fatalf("引擎 = %q（%v）", out.Engine, out.Attempts)
	}
	if len(ddgPrefer) == 0 {
		t.Fatal("DDG 应该被试过")
	}
	for _, p := range ddgPrefer {
		if !p {
			t.Fatal("DDG 必须先走代理：直连在国内是 TCP 超时")
		}
	}
	if len(bingPrefer) == 0 || bingPrefer[0] {
		t.Fatal("Bing 必须先直连：代理出口更容易拿到空页")
	}
}

// 「全部失败在连不上」要能被调用方识别出来（用字段，不是去 grep 中文文案）：
// 国内直连 DuckDuckGo 是 TCP 黑洞，这个标记决定要不要提示用户去配代理。
func TestFreeSearchMarksNetworkOnlyFailures(t *testing.T) {
	dir := resetCooldowns(t)
	stubSerp(t, func(string) (string, error) { return "", errNet })
	out := FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: dir})
	if !out.AllNetworkErrors {
		t.Fatalf("全是网络错误时应置位: %v", out.Attempts)
	}

	// 有反爬或空结果就不是「纯网络问题」，别再用代理提示误导用户。
	stubSerp(t, func(url string) (string, error) {
		if strings.Contains(url, "duckduckgo.com") {
			return "", errBotWall
		}
		return "<html>nothing</html>", nil
	})
	out = FreeSearch(context.Background(), "golang context", FreeOptions{Count: 5, DataDir: t.TempDir()})
	if out.AllNetworkErrors {
		t.Fatalf("反爬/空结果不算网络错误: %v", out.Attempts)
	}
}
