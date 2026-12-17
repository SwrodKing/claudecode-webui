// 免费 HTML SERP 引擎：DuckDuckGo（html / lite）与 Bing。
//
// 为什么要有这一层：内置搜索过去只有 DeepSeek 的 Search / Fetch API，没填密钥整条
// MCP 服务就被摘掉，模型一条联网工具都不剩。免费引擎免密钥，可以在「没配密钥」和
// 「DeepSeek 调用失败」两处兜底，代价是它们没有 API：
//
//   - 抓的是搜索结果页 HTML，靠正则认结构，所以**页面改版会静默变成 0 条**；
//   - 反爬按**出口 IP** 打标，不是按账号。实测（2026-12，本机 NAS 出口）：
//     DDG html 第一次 200 / 10 条，第二、三次直接 202 挑战页；DDG lite 第一次就 202；
//     走 127.0.0.1:7890 代理时 DDG 必 202。所以这里**直连优先**（见 fetchSerp）。
//   - Bing 会拒绝对可疑出口返回正常 SERP：不是空页，而是**一张完全无关的页面**
//     （实测拿到过腾讯新闻首页的 HTML，0 个 b_algo）。不校验相关性就等于把垃圾喂给
//     模型——这是本文件里 looksRelevant 存在的唯一理由。
//   - Bing 的 mkt 与 Accept-Language **必须一致**：实测 mkt=zh-CN 配 en 头、
//     mkt=en-US 配 zh 头都返回 0 条，配对了才有 10 条。所以地区不是「一个 URL 参数」，
//     是「市场 + 语言」一对，见 marketAcceptLanguage。
//
// 这一层的定位是**兜底**，不是主路：它给的是标题/链接/短摘要，没有 DeepSeek API 那种
// 模型向 summary。结果里必须标出真实生效的引擎，让模型知道自己在读什么档次的证据。
package search

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
	"ccweb/backend/internal/netproxy"
)

// 免费引擎的标识：写进「这次结果来自哪里」，界面与模型据此判断证据质量。
const (
	FreeEngineDDG     = "duckduckgo"
	FreeEngineDDGLite = "duckduckgo-lite"
	FreeEngineBing    = "bing"
)

const (
	// 单次抓取的预算。**必须短**：DDG 在国内是 TCP 黑洞（实测 12s 全耗在等超时），
	// 而一条链最多要走「引擎 × 传输方向」四次尝试——等都等满就等于主对话干等半分钟。
	// 实测可用的那条路（Bing 直连 / DDG 走代理）都在 1s 内返回，5s 足够。
	freeTimeout = 5 * time.Second
	// 整条免费链的总预算：三个引擎各 12s 会到 36s，不能让模型等这么久。
	FreeBudget = 25 * time.Second
	// 响应体上限：SERP 正常一两百 KB，防的是被网关换成巨型页面。
	freeMaxBody = 4 << 20
	// 免费档一次最多保留多少条：SERP 一页就 10 条，翻页要额外请求（等于多撞一次
	// 反爬），而免费档的摘要本来就短，多抓几条对模型没有帮助。
	freeMaxResults = 20
	// maxCooldown 是单条冷却的上限（见 cooldownStore.arm）。
	maxCooldown = time.Hour
)

// freeUA 是固定 UA。不做轮换：反爬认的是 IP 与 cookie，不是 UA 字符串，
// 换一串 UA 只能让「同一个客户端」看起来更像爬虫。
const freeUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
	"(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

// 错误分类。冷却只认这三类里的反爬：网络错误换个引擎通常就好了，
// 解析失败往往是上游改版，冷却也没用（下一轮照样解析失败）。
var (
	errBotWall = errors.New("反爬校验")
	errNet     = errors.New("网络错误")
	errSerp    = errors.New("结果页解析失败")
)

// FreeOptions 是免费链的入参。刻意不读设置：本包不认识 settings，配置由调用方传进来
// （与 Search / Fetch 同一条约定）。
type FreeOptions struct {
	// Market 是 Bing 市场（如 zh-CN / en-US）。空表示不发 mkt，按 Locale 定语言。
	Market string
	// Locale 是界面语言（zh / en）：决定默认的 Accept-Language。
	Locale string
	// Count 是想要几条（会被夹到 API 的范围）。
	Count int
	// DataDir 用于存放冷却状态。空表示只在本次进程内冷却。
	DataDir string
	// Proxy 是当前代理地址；直连失败时用它重试一次（见 fetchSerp）。
	Proxy string
}

// FreeOutcome 是一次免费搜索的结果。
//
// Attempts 记录每条路的下场（成功条数 / 失败原因 / 冷却跳过）。结果为空时它是
// 唯一能如实告诉模型「三条路都试过了、为什么没结果」的东西——免费引擎最常见的
// 失败是「静默 0 条」，说清楚比让模型以为「网上没有这件事」重要得多。
type FreeOutcome struct {
	Results []Result
	// Engine 是**给人看的名字**（DuckDuckGo / Bing），会原样写进工具结果；
	// 冷却用的稳定标识是 FreeEngine* 那组常量，两者不要混。
	Engine   string
	Attempts []string
	// AllNetworkErrors 表示「失败的每一条路都是连不上」，而不是被反爬或没结果。
	//
	// 调用方据此多给一句「去设置里填代理」——国内直连 DuckDuckGo 是 TCP 黑洞，
	// 没配代理的部署注定走不通，而「网络错误」这四个字不会让用户想到代理。
	// 用字段而不是让调用方去 grep Attempts 里的中文：那是文案，不是契约。
	AllNetworkErrors bool
}

// FreeSearch 按 DDG → DDG lite → Bing 的顺序试，第一个给出可用结果的赢。
//
// 顺序不是随便排的：DDG 的链接是干净的（`uddg=` 里是真实地址、可去重），Bing 的链接
// **可能是** `bing.com/ck/a?!&&p=…` 的 opaque 跳转（实测同一台机器上两种都出现过：
// 有时给真地址，有时只给不带 `u=a1` 的壳），所以 Bing 放最后。
func FreeSearch(ctx context.Context, query string, opt FreeOptions) FreeOutcome {
	q := strings.TrimSpace(query)
	if q == "" {
		return FreeOutcome{Attempts: []string{"查询为空"}}
	}
	count := ClampCount(opt.Count)
	if count > freeMaxResults {
		count = freeMaxResults
	}

	ctx, cancel := context.WithTimeout(ctx, FreeBudget)
	defer cancel()

	cd := cooldownsFor(opt.DataDir)
	var out FreeOutcome
	netFailures, otherFailures := 0, 0
	// 同一站点刚刚「连不上」时跳过它的兄弟路：没配代理的国内部署里，
	// DDG 的 html 与 lite 各撞一次 5s 超时，白等 10s 只为了拿到同一个 TCP 失败。
	blockedHost := ""
	for _, e := range freeEngines() {
		if blockedHost != "" && e.host == blockedHost {
			out.Attempts = append(out.Attempts, fmt.Sprintf("%s：跳过（同一站点刚才连不上，且没有配代理）", e.label))
			// 跳过本身就是网络失败的结果：算进 netFailures，
			// 否则「全是网络错误」这个标记会被一次短路翻成 false。
			netFailures++
			continue
		}
		if until, reason, ok := cd.active(e.id, time.Now()); ok {
			out.Attempts = append(out.Attempts, fmt.Sprintf("%s：暂时跳过（%s，还剩 %s）",
				e.label, reason, time.Until(until).Round(time.Second)))
			otherFailures++
			continue
		}
		results, err := e.run(ctx, q, count, opt)
		if err != nil {
			if errors.Is(err, errBotWall) {
				// 反爬按出口 IP 打标，静默期要比一次请求长得多：10 分钟。
				// 参考实现是 60s，实测本机连续两次就撞墙、且冷却 60s 后照样撞，
				// 所以这里取更保守的值。反正它只是兜底，撞墙就换下一个引擎。
				cd.arm(e.id, err.Error(), 10*time.Minute)
			}
			if errors.Is(err, errNet) {
				netFailures++
				// 只在没有代理时短路：有代理时「一条路连不上」不代表另一条也不行
				// （DDG 直连被墙、走代理却通），那时应该让下一条真的去试。
				if strings.TrimSpace(opt.Proxy) == "" {
					blockedHost = e.host
				}
			} else {
				otherFailures++
			}
			out.Attempts = append(out.Attempts, fmt.Sprintf("%s：%s", e.label, err.Error()))
			continue
		}
		if len(results) == 0 {
			out.Attempts = append(out.Attempts, fmt.Sprintf("%s：没有可用结果", e.label))
			otherFailures++
			continue
		}
		// 相关性校验放在这里而不是解析里：这是「这张页面根本不是查询的 SERP」的
		// 唯一防线，对所有引擎一律生效（Bing 的无关页、DDG 的推广页都算）。
		if !looksRelevant(q, results) {
			out.Attempts = append(out.Attempts, fmt.Sprintf("%s：返回的页面与查询无关（多半是被降级成了缓存页）", e.label))
			otherFailures++
			continue
		}
		out.Results = results
		out.Engine = e.label
		out.AllNetworkErrors = false
		return out
	}
	out.AllNetworkErrors = netFailures > 0 && otherFailures == 0
	return out
}

// MarketAcceptLanguage 把 Bing 市场映射成 Accept-Language。
//
// **两者必须一起发**：实测 mkt=zh-CN 配 `en-US` 头、mkt=en-US 配 `zh-CN` 头都返回
// 0 条，只有配对了才有结果。参考实现（dsh-free-search 的 #71）也是这个结论。
//
// 空 market 返回空串，表示「不发 mkt、语言按界面语言」。
func MarketAcceptLanguage(market, locale string) string {
	if m := strings.TrimSpace(market); m != "" {
		base := strings.ToLower(strings.SplitN(m, "-", 2)[0])
		switch base {
		case "zh":
			return "zh-CN,zh;q=0.9,en;q=0.8"
		case "en":
			return "en-US,en;q=0.9"
		case "ja":
			return "ja-JP,ja;q=0.9,en;q=0.8"
		case "ko":
			return "ko-KR,ko;q=0.9,en;q=0.8"
		case "ru":
			return "ru-RU,ru;q=0.9,en;q=0.8"
		case "de":
			return "de-DE,de;q=0.9,en;q=0.8"
		case "fr":
			return "fr-FR,fr;q=0.9,en;q=0.8"
		case "es":
			return "es-ES,es;q=0.9,en;q=0.8"
		case "pt":
			return "pt-BR,pt;q=0.9,en;q=0.8"
		}
		// 其它 market 原样当语言用（如 it-IT / nl-NL）：比瞎猜一个档案强。
		// 这里保留原大小写——`mkt` 的值是大小写敏感的（`it-IT` 不是 `it-it`），
		// 而 Accept-Language 里的语言子标签按惯例小写。
		return m + "," + base + ";q=0.9,en;q=0.8"
	}
	if strings.EqualFold(strings.TrimSpace(locale), "en") {
		return "en-US,en;q=0.9"
	}
	return "zh-CN,zh;q=0.9,en;q=0.8"
}

// freeEngine 是一条免费路。
type freeEngine struct {
	id    string
	label string
	// host 是这条路的站点（不含子域）：html/lite 两个子域在同一个 CDN 后面，
	// 一个 TCP 连不上，另一个基本必然同样连不上——用来短路重复的超时。
	host string
	run  func(ctx context.Context, query string, count int, opt FreeOptions) ([]Result, error)
}

// freeEngines 是免费链。顺序即优先级。
func freeEngines() []*freeEngine {
	return []*freeEngine{
		{id: FreeEngineDDG, label: "DuckDuckGo", host: "duckduckgo.com", run: runDDG},
		{id: FreeEngineDDGLite, label: "DuckDuckGo Lite", host: "duckduckgo.com", run: runDDGLite},
		{id: FreeEngineBing, label: "Bing", host: "bing.com", run: runBing},
	}
}

// fetchSerp 取一张搜索结果页。
//
// **两条传输方向都要试，先后顺序按引擎定**——只做一个方向，任何一种部署都会有一半
// 引擎用不了。实测（2026-12，国内家用宽带 + 127.0.0.1:7890 代理）：
//   - DDG 的 `184.72.1.148:443` **直连是 TCP 超时**（被墙），必须走代理；而代理出口
//     的 IP 一两分钟就被 DDG 打标（挑战页 202）。所以 DDG **先代理**。
//   - Bing 直连可用（0.7s 拿到 10 条），走代理反而更容易拿到空页 / 无关缓存页。
//     所以 Bing **先直连**。
//
// 没配代理时只剩直连：DDG 会撞一次 TCP 超时（5s），然后 Bing 接手。这是可接受的
// 代价——「必须翻墙才能访问 Bing/DDG」的部署本来就需要用户在设置里填代理。
//
// 反爬（202 挑战页）**换出口重试一次是有意义的**：两个方向是两个不同 IP，一个被
// 打标不代表另一个也被打标。所以这里把 202 也当作「换条路再试」，而不是直接失败。
//
// 它是**变量而不是函数**：三个引擎的 URL 都是写死的，单测没法用 httptest 接管，
// 只能在这一层打桩（见 free_test.go）。默认值才是真的联网。
var fetchSerp = func(ctx context.Context, rawURL, acceptLang, proxy string, preferProxy bool) (string, error) {
	hasProxy := strings.TrimSpace(proxy) != ""
	plan := []bool{false}
	if hasProxy {
		if preferProxy {
			plan = []bool{true, false}
		} else {
			plan = []bool{false, true}
		}
	}
	var botWallErr, lastErr error
	for _, useProxy := range plan {
		var p func(*http.Request) (*url.URL, error)
		if useProxy {
			p = proxyFunc(proxy)
		}
		body, status, err := getSerp(ctx, rawURL, acceptLang, p)
		if err != nil {
			lastErr = err
			continue
		}
		if cerr := classifySerp(status, body); cerr != nil {
			if errors.Is(cerr, errBotWall) && botWallErr == nil {
				botWallErr = cerr
			}
			lastErr = cerr
			continue
		}
		return body, nil
	}
	// 反爬比「连不上」更能解释现状：前者是「对方认出了我」，后者可能是本机网络问题。
	if botWallErr != nil {
		return "", botWallErr
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("%w 没有可用的传输路径", errNet)
	}
	return "", lastErr
}

// classifySerp 把一次响应判成「可用 / 反爬 / 网络错误」。
//
// 这个分类决定**要不要冷却**（反爬才冷却，网络错误只换引擎）与**报错怎么写**
// （「被反爬挡了」和「连不上」对用户是完全不同的两件事）。做成纯函数是为了能单测：
// 真实端点的状态码不可控，实测 10 分钟内能从 200/10 条变成 202。
func classifySerp(status int, body string) error {
	// 202 是 DDG 的挑战页（实测 lite 端点第一次就 202），403/429 是同一类。
	if status == http.StatusAccepted || status == http.StatusForbidden || status == http.StatusTooManyRequests {
		return fmt.Errorf("%w HTTP %d", errBotWall, status)
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("%w HTTP %d", errNet, status)
	}
	// 反爬挑战页的关键字。只看前 4000 字节：正文里出现 captcha 这个词不算。
	head := body
	if len(head) > 4000 {
		head = head[:4000]
	}
	low := strings.ToLower(head)
	for _, sig := range []string{"anomaly-modal", "unusual traffic", "robot check", "captcha"} {
		if strings.Contains(low, sig) {
			return fmt.Errorf("%w 出现验证页（%s）", errBotWall, sig)
		}
	}
	return nil
}

func proxyFunc(proxy string) func(*http.Request) (*url.URL, error) {
	return netproxy.Func(proxy)
}

// getSerp 发一次 GET。proxy 为 nil 表示**明确直连**：
// Transport.Proxy 为 nil 时 Go 不读 HTTP_PROXY 环境变量，这正是我们要的——
// 子命令进程会继承主进程注入的代理环境变量，不显式关掉就轮到它了。
func getSerp(ctx context.Context, rawURL, acceptLang string, proxy func(*http.Request) (*url.URL, error)) (string, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", 0, fmt.Errorf("%w %s", errNet, err)
	}
	req.Header.Set("User-Agent", freeUA)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", acceptLang)
	req.Header.Set("Referer", "https://"+req.URL.Host+"/")
	c := &http.Client{
		Timeout:   freeTimeout,
		Transport: &http.Transport{Proxy: proxy},
	}
	// 每次搜索一次 HTTP 调用：用完关掉空闲连接，别让无引用的 Transport 持有到对端关闭。
	defer c.CloseIdleConnections()
	resp, err := c.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("%w %s", errNet, err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(io.LimitReader(resp.Body, freeMaxBody))
	if err != nil {
		return "", resp.StatusCode, fmt.Errorf("%w 读取响应: %s", errNet, err)
	}
	return string(b), resp.StatusCode, nil
}

// ---- DuckDuckGo html ----

var (
	ddgBlockRE   = regexp.MustCompile(`(?s)<div class="result results_links.*?</div>\s*</div>\s*</div>`)
	ddgHrefRE    = regexp.MustCompile(`<a[^>]*class="result__a"[^>]*href="([^"]*)"`)
	ddgTitleRE   = regexp.MustCompile(`(?s)<a[^>]*class="result__a"[^>]*>(.*?)</a>`)
	ddgSnippetRE = regexp.MustCompile(`(?s)<a[^>]*class="result__snippet"[^>]*>(.*?)</a>`)
)

func runDDG(ctx context.Context, query string, count int, opt FreeOptions) ([]Result, error) {
	params := url.Values{}
	params.Set("q", query)
	// DDG 的安全搜索三档：off / moderate / strict 对应 adlt=-1 / 0 / 1。
	// 与参考实现一致地发 off——这一步不引入新设置项，先把链路跑通。
	params.Set("adlt", "-1")
	rawURL := "https://html.duckduckgo.com/html/?" + params.Encode()
	body, err := fetchSerp(ctx, rawURL, MarketAcceptLanguage("", opt.Locale), opt.Proxy, true)
	if err != nil {
		return nil, err
	}
	var out []Result
	for _, block := range ddgBlockRE.FindAllString(body, -1) {
		href := firstGroup(ddgHrefRE, block)
		if u := ddgDecodeURL(href); u != "" {
			out = append(out, Result{
				URL:     u,
				Title:   stripTags(firstGroup(ddgTitleRE, block)),
				Snippet: stripTags(firstGroup(ddgSnippetRE, block)),
			})
		}
		if len(out) >= count {
			break
		}
	}
	if len(out) == 0 {
		// 页面拿到了却一条都没认出来：要么改版了，要么是「0 结果」的真答案。
		// 两者都归到「没有可用结果」，交回 FreeSearch 去试下一个引擎。
		return nil, nil
	}
	return out, nil
}

// ---- DuckDuckGo lite ----

var (
	ddgLiteLinkRE    = regexp.MustCompile(`(?s)<a[^>]*class=['"]result-link['"][^>]*>.*?</a>`)
	ddgLiteHrefRE    = regexp.MustCompile(`href="([^"]*)"`)
	ddgLiteTitleRE   = regexp.MustCompile(`(?s)class=['"]result-link['"][^>]*>(.*?)</a>`)
	ddgLiteSnippetRE = regexp.MustCompile(`(?s)class=['"]result-snippet['"][^>]*>(.*?)</td>`)
)

func runDDGLite(ctx context.Context, query string, count int, opt FreeOptions) ([]Result, error) {
	params := url.Values{}
	params.Set("q", query)
	params.Set("adlt", "-1")
	rawURL := "https://lite.duckduckgo.com/lite/?" + params.Encode()
	body, err := fetchSerp(ctx, rawURL, MarketAcceptLanguage("", opt.Locale), opt.Proxy, true)
	if err != nil {
		return nil, err
	}
	links := ddgLiteLinkRE.FindAllString(body, -1)
	snips := ddgLiteSnippetRE.FindAllStringSubmatch(body, -1)
	var out []Result
	for i, link := range links {
		u := ddgDecodeURL(firstGroup(ddgLiteHrefRE, link))
		if u == "" {
			continue
		}
		snip := ""
		// 摘要与链接是按顺序对齐的两组：lite 页一个结果就是一个链接 + 一个摘要格。
		// 对不齐（数量不等）时宁可留空，也不要错位——错位等于把别人的摘要贴给这一条。
		if i < len(snips) {
			snip = stripTags(snips[i][1])
		}
		out = append(out, Result{URL: u, Title: stripTags(firstGroup(ddgLiteTitleRE, link)), Snippet: snip})
		if len(out) >= count {
			break
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// ddgDecodeURL 解 DDG 的跳转链接：真实地址在 `uddg=` 里（URL 编码过）。
func ddgDecodeURL(rel string) string {
	if rel == "" {
		return ""
	}
	if m := uddgRE.FindStringSubmatch(rel); m != nil {
		if u, err := url.QueryUnescape(m[1]); err == nil {
			return u
		}
		return m[1]
	}
	if strings.HasPrefix(rel, "//") {
		return "https:" + rel
	}
	if strings.HasPrefix(rel, "http://") || strings.HasPrefix(rel, "https://") {
		return rel
	}
	return ""
}

var (
	uddgRE        = regexp.MustCompile(`uddg=([^&]+)`)
	bingBlockRE   = regexp.MustCompile(`(?s)<li class="b_algo".*?</li>`)
	bingHrefRE    = regexp.MustCompile(`<a[^>]*href="(https?://[^"]+)"`)
	bingTitleRE   = regexp.MustCompile(`(?s)<h2[^>]*>.*?<a[^>]*>(.*?)</a>.*?</h2>`)
	bingSnippetRE = regexp.MustCompile(`(?s)<p[^>]*>(.*?)</p>`)
	bingCiteRE    = regexp.MustCompile(`(?s)<cite[^>]*>(.*?)</cite>`)
	bingUParamRE  = regexp.MustCompile(`[?&]u=a1([A-Za-z0-9_\-=]+)`)
)

// ---- Bing ----

func runBing(ctx context.Context, query string, count int, opt FreeOptions) ([]Result, error) {
	params := url.Values{}
	params.Set("q", query)
	// mkt 只在显式设置时发：不设时交给 Accept-Language 本地化（参考实现的 #71：
	// 海外 IP + mkt=zh-CN 反而会拿到 0 条）。
	if m := strings.TrimSpace(opt.Market); m != "" {
		params.Set("mkt", m)
	}
	// 安全搜索三档 off / moderate / strict 原样透传。
	params.Set("adlt", "off")
	rawURL := "https://www.bing.com/search?" + params.Encode()
	body, err := fetchSerp(ctx, rawURL, MarketAcceptLanguage(opt.Market, opt.Locale), opt.Proxy, false)
	if err != nil {
		return nil, err
	}
	var out []Result
	for _, block := range bingBlockRE.FindAllString(body, -1) {
		href := firstGroup(bingHrefRE, block)
		if href == "" {
			continue
		}
		res := Result{
			URL:     decodeBingURL(html.UnescapeString(href)),
			Title:   stripTags(firstGroup(bingTitleRE, block)),
			Snippet: stripTags(firstGroup(bingSnippetRE, block)),
		}
		// Bing 新版的跳转壳不带 `u=a1`（解不出真地址）：把 <cite> 里的显示域名
		// 单独带出来当 Site。没有它，模型看到的每一条链接都是同一个 ck/a 前缀，
		// 既判断不了来源，也做不了去重。
		if res.Site == "" {
			res.Site = stripCite(firstGroup(bingCiteRE, block))
		}
		out = append(out, res)
		if len(out) >= count {
			break
		}
	}
	if len(out) == 0 {
		// 0 个 b_algo 有两种情况：真的没有结果，或这张页面根本不是 SERP（被降级成
		// 缓存页——实测拿到过腾讯新闻首页）。区分不了就都算「没结果」，但**页面标题
		// 与查询毫无交集**时可以确认是后者，这样报错才说得清原因。
		if pageTitleUnrelated(query, body) {
			return nil, fmt.Errorf("%w 返回的页面与查询无关（多半被降级成了缓存页）", errSerp)
		}
		return nil, nil
	}
	return out, nil
}

// decodeBingURL 解 `bing.com/ck/a` 里 `u=a1<base64url>` 的真实地址。
// 解不出就原样返回跳转链接（用户点开仍能到），由 Site 补上域名信息。
func decodeBingURL(href string) string {
	if !strings.Contains(href, "bing.com/ck/a") {
		return href
	}
	m := bingUParamRE.FindStringSubmatch(href)
	if m == nil {
		return href
	}
	raw := strings.TrimRight(m[1], "=")
	dec, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return href
	}
	if u := string(dec); strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
		return u
	}
	return href
}

// stripCite 把「https://go.dev › doc › install」整理成「go.dev」。
func stripCite(s string) string {
	s = stripTags(s)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "›", "/")
	if u, err := url.Parse(s); err == nil && u.Host != "" {
		return strings.TrimPrefix(u.Host, "www.")
	}
	s = strings.TrimPrefix(s, "https://")
	s = strings.TrimPrefix(s, "http://")
	if i := strings.IndexAny(s, "/ "); i > 0 {
		s = s[:i]
	}
	return strings.TrimPrefix(s, "www.")
}

// pageTitleUnrelated 判断这张页面是不是「跟查询无关的缓存页」。
// 只看 <title>：Bing 的唯一症状是标题变成了别的东西，而正常的空结果页标题是
// 「<查询> - 搜索」。
func pageTitleUnrelated(query, body string) bool {
	m := titleRE.FindStringSubmatch(body)
	if m == nil {
		return false
	}
	title := strings.ToLower(stripTags(m[1]))
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" || title == "" {
		return false
	}
	// 正常标题一定包含查询词（Bing 会把查询回显在标题里）。标题里找不到任何一个
	// 查询 token 才算无关——单个 token 命中就放行，避免中文分词差异造成误判。
	for _, tok := range queryTokens(query) {
		if strings.Contains(title, strings.ToLower(tok)) {
			return false
		}
	}
	return true
}

var titleRE = regexp.MustCompile(`(?s)<title[^>]*>(.*?)</title>`)

// ---- 相关性校验 ----

// looksRelevant 判断一批结果是否真的和查询有关。
//
// 规则与参考实现一致：查询里 1/3 以上的结果命中至少一个 token，且（半数 token 命中
// 或至少 2 个命中），且至少一个「强 token」出现在结果标题里。全是数字的 token 不算
// 强 token（「2026」几乎出现在任何新闻页标题里）。
//
// 纯符号/单字查询判不了，一律放行——宁可漏一次校验，也不能把正常结果全丢掉。
func looksRelevant(query string, results []Result) bool {
	tokens := queryTokens(query)
	if len(tokens) == 0 {
		return true
	}
	var strong []string
	for _, t := range tokens {
		if !isDigits(t) {
			strong = append(strong, t)
		}
	}
	usable := strong
	if len(usable) == 0 {
		usable = tokens
	}
	// 标题命中要更强的证据：CJK 二元组，或长度 ≥4 的拉丁词。
	var titleTokens []string
	for _, t := range usable {
		if isCJK(t) || len([]rune(t)) >= 4 {
			titleTokens = append(titleTokens, t)
		}
	}
	if len(titleTokens) == 0 {
		titleTokens = usable
	}

	matched := map[string]bool{}
	titleMatched := map[string]bool{}
	relevant := 0
	for _, r := range results {
		title := strings.ToLower(r.Title)
		hay := strings.ToLower(title + " " + r.Snippet + " " + r.URL + " " + r.Site)
		hits := 0
		for _, t := range usable {
			if strings.Contains(hay, strings.ToLower(t)) {
				matched[t] = true
				hits++
			}
		}
		if hits == 0 {
			continue
		}
		relevant++
		for _, t := range titleTokens {
			if strings.Contains(title, strings.ToLower(t)) {
				titleMatched[t] = true
			}
		}
	}
	enoughSources := relevant >= max(1, (len(results)+2)/3)
	enoughTokens := len(matched) >= min(2, len(usable)) ||
		float64(len(matched))/float64(len(usable)) >= 0.5
	return enoughSources && enoughTokens && len(titleMatched) > 0
}

// queryTokens 把查询切成可比对的 token：CJK 取二元组（单字太常见），
// 拉丁/数字取长度 ≥2 的整词。
func queryTokens(query string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(t string) {
		if t == "" || seen[t] {
			return
		}
		seen[t] = true
		out = append(out, t)
	}
	for _, run := range cjkRunRE.FindAllString(query, -1) {
		r := []rune(run)
		if len(r) == 2 {
			add(run)
		}
		for i := 0; i+1 < len(r); i++ {
			add(string(r[i : i+2]))
		}
	}
	for _, w := range strings.FieldsFunc(strings.ToLower(query), func(c rune) bool {
		return !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9')
	}) {
		if len(w) >= 2 {
			add(w)
		}
	}
	return out
}

var cjkRunRE = regexp.MustCompile(`[\x{4e00}-\x{9fff}]+`)

func isCJK(s string) bool {
	for _, r := range s {
		if r < 0x4e00 || r > 0x9fff {
			return false
		}
	}
	return len([]rune(s)) > 0
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// ---- 冷却 ----

// cooldownEntry 是一条冷却记录。
type cooldownEntry struct {
	Until  int64  `json:"until"` // unix 毫秒
	Reason string `json:"reason"`
}

type cooldownFile struct {
	Version int                      `json:"version"`
	Engines map[string]cooldownEntry `json:"engines"`
}

// cooldownStore 是免费引擎的冷却表。
//
// 为什么要落盘而不是只放内存：`ccweb mcp-web` 是**每个会话一个子进程**，只放内存的话
// 同一台机器上每开一条新对话都会从「没冷却」开始，等于把同一个已打标的 IP 反复撞。
// 文件放在数据目录（不是工作区），与 DSH 那边 ~/.dsh/free-search-cooldowns.json 分开：
// 两个应用各自记自己的冷却，互不干扰。
var cooldownMu sync.Mutex

func cooldownsFor(dataDir string) *cooldownStore {
	path := ""
	if strings.TrimSpace(dataDir) != "" {
		path = strings.TrimRight(dataDir, "/") + "/search-cooldowns.json"
	}
	return &cooldownStore{path: path}
}

type cooldownStore struct{ path string }

func (c *cooldownStore) load() cooldownFile {
	var f cooldownFile
	if c.path == "" {
		return f
	}
	if b, err := os.ReadFile(c.path); err == nil {
		_ = json.Unmarshal(b, &f)
	}
	if f.Engines == nil {
		f.Engines = map[string]cooldownEntry{}
	}
	f.Version = 1
	return f
}

// active 报告某条引擎是否还在冷却中。
func (c *cooldownStore) active(id string, now time.Time) (time.Time, string, bool) {
	cooldownMu.Lock()
	defer cooldownMu.Unlock()
	f := c.load()
	e, ok := f.Engines[id]
	if !ok {
		return time.Time{}, "", false
	}
	until := time.UnixMilli(e.Until)
	if !until.After(now) {
		return time.Time{}, "", false
	}
	return until, e.Reason, true
}

// arm 给某条引擎记一段冷却。
func (c *cooldownStore) arm(id, reason string, d time.Duration) {
	cooldownMu.Lock()
	defer cooldownMu.Unlock()
	f := c.load()
	until := time.Now().Add(d).UnixMilli()
	// 一次冷却最多到「现在 + 1 小时」：反爬打标会自己恢复，没必要因为一次异常
	// （时钟跳变、配置文件被手改）把某个引擎锁一整天。
	if max := time.Now().Add(maxCooldown).UnixMilli(); until > max {
		until = max
	}
	// 已有的冷却更晚就保留它——但不能因此把「这次」的冷却缩回去。
	if old, ok := f.Engines[id]; ok && old.Until > until {
		until = old.Until
	}
	f.Engines[id] = cooldownEntry{Until: until, Reason: reason}
	if c.path != "" {
		if b, err := json.Marshal(f); err == nil {
			// 冷却表是纯状态、可再生：写不进去就只在本次进程内生效，不该让一次
			// 搜索失败。用 atomicfile 保证并发子进程（多个会话各一个）不会读到半截 JSON。
			// BestEffort：它是缓存性质的东西，丢了下一轮多撞一次墙而已，不值得每次
			// 搜索都等两次 fsync。
			_ = atomicfile.Write(c.path, b, atomicfile.Options{
				BestEffort: true,
				Prefix:     ".search-cooldowns-",
			})
		}
	}
}

// ---- 小工具 ----

func firstGroup(re *regexp.Regexp, s string) string {
	m := re.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	return m[1]
}

// stripTags 去掉标签、解实体、压空白。SERP 的摘要是 HTML 片段，直接进上下文
// 会把 `<b>` 之类原样塞给模型。
func stripTags(s string) string {
	if s == "" {
		return ""
	}
	s = tagRE.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	return strings.Join(strings.Fields(s), " ")
}

var tagRE = regexp.MustCompile(`<[^>]+>`)
