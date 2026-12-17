package fetch

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// allowLocalForTest 放行回环地址。
//
// 端到端用例必须抓一个本机 httptest 服务器，而 127.0.0.1 正是生产代码要拦的那一类。
// 替换 resolvePublic 是唯一的口子（见它上面的注释）：不改任何校验逻辑本身，
// SSRF 的判据另有表驱动用例逐个钉。
func allowLocalForTest(t *testing.T) {
	t.Helper()
	prev := resolvePublic
	resolvePublic = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		return net.DefaultResolver.LookupIPAddr(ctx, host)
	}
	t.Cleanup(func() { resolvePublic = prev })
}

// TestIsPublicIP 是这层防护的核心判据表。抄的是 dsh-free-search 的 ssrf.js，
// 其中每一条都对应一种真实的绕过手法。
func TestIsPublicIP(t *testing.T) {
	cases := []struct {
		ip   string
		want bool
		why  string
	}{
		// 公网
		{"8.8.8.8", true, "普通公网"},
		{"1.1.1.1", true, "普通公网"},
		{"142.250.0.1", true, "普通公网"},
		{"2606:4700:4700::1111", true, "公网 IPv6"},

		// IPv4 内网 / 保留
		{"127.0.0.1", false, "回环"},
		{"127.1.2.3", false, "回环整段"},
		{"10.0.0.1", false, "私网"},
		{"172.16.0.1", false, "私网"},
		{"172.31.255.254", false, "私网边界"},
		{"172.32.0.1", true, "172.32 已经不是私网"},
		{"192.168.1.1", false, "私网"},
		{"169.254.169.254", false, "云元数据"},
		{"169.254.0.1", false, "链路本地"},
		{"100.64.0.1", false, "运营商级 NAT"},
		{"192.0.2.5", false, "文档示例段"},
		{"198.51.100.5", false, "文档示例段"},
		{"203.0.113.5", false, "文档示例段"},
		{"198.18.0.1", false, "Clash TUN fake-ip"},
		{"198.19.255.255", false, "Clash TUN fake-ip 上界"},
		{"0.0.0.0", false, "未指定"},
		{"224.0.0.1", false, "组播"},
		{"255.255.255.255", false, "广播/保留"},

		// IPv6 内网 / 特殊
		{"::1", false, "回环"},
		{"::", false, "未指定"},
		{"fc00::1", false, "唯一本地地址"},
		{"fd12:3456::1", false, "唯一本地地址"},
		{"fe80::1", false, "链路本地"},
		{"ff02::1", false, "组播"},
		{"2001:db8::1", false, "文档示例"},
		// 内嵌 IPv4 的过渡前缀：只看字符串前缀会漏，必须按组展开。
		{"64:ff9b::a9fe:a9fe", false, "NAT64 内嵌 169.254.169.254"},
		{"2002:a9fe:a9fe::1", false, "6to4 内嵌 169.254.169.254"},
		{"::ffff:127.0.0.1", false, "IPv4 映射的回环"},
		{"::ffff:10.0.0.1", false, "IPv4 映射的私网"},
	}
	for _, c := range cases {
		ip := net.ParseIP(c.ip)
		if ip == nil {
			t.Fatalf("用例 ip 写错了: %s", c.ip)
		}
		if got := isPublicIP(ip); got != c.want {
			t.Errorf("isPublicIP(%s) = %v，想要 %v（%s）", c.ip, got, c.want, c.why)
		}
	}
}

// 内网拦截必须在**发请求之前**就发生：抓 127.0.0.1 不该有任何字节出网。
func TestGetBlocksPrivateHosts(t *testing.T) {
	cases := []string{
		"http://127.0.0.1:8080/admin",
		"http://localhost/",
		"http://10.0.0.5/",
		"http://192.168.1.1/",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]/",
	}
	for _, u := range cases {
		_, err := Get(context.Background(), u, Options{Timeout: 2 * time.Second})
		if !errors.Is(err, ErrBlockedURL) {
			t.Errorf("%s 应被拒绝（ErrBlockedURL），实际 %v", u, err)
		}
	}
}

// URL 本身的形态校验，与网络无关。
func TestValidateURL(t *testing.T) {
	cases := []struct {
		url  string
		ok   bool
		note string
	}{
		{"https://go.dev/blog/context", true, ""},
		{"http://example.com:8080/a?b=c#d", true, ""},
		{"ftp://example.com/x", false, "只允许 http(s)"},
		{"file:///etc/passwd", false, "file 协议"},
		{"javascript:alert(1)", false, "伪协议"},
		{"https://user:pass@example.com/", false, "URL 带凭据"},
		{"https://example.com/" + strings.Repeat("a", MaxURLLength), false, "超长"},
		{"", false, "空"},
		{"not a url", false, "解析不了"},
	}
	for _, c := range cases {
		_, err := validateURL(c.url)
		if c.ok && err != nil {
			t.Errorf("%s 应通过，实际 %v", c.url, err)
		}
		if !c.ok && !errors.Is(err, ErrBlockedURL) {
			t.Errorf("%s 应被拒（%s），实际 %v", c.url, c.note, err)
		}
	}
}

// content-type 白名单：二进制与 PDF 不能进上下文。
func TestClassify(t *testing.T) {
	cases := []struct {
		ctype string
		kind  kind
		ok    bool
	}{
		{"text/html; charset=utf-8", kindHTML, true},
		{"application/xhtml+xml", kindHTML, true},
		{"", kindHTML, true}, // 没声明就按浏览器默认
		{"text/plain", kindText, true},
		{"application/json", kindText, true},
		{"application/rss+xml", kindText, true},
		{"application/pdf", kindHTML, false},
		{"application/octet-stream", kindHTML, false},
		{"image/png", kindHTML, false},
		{"application/zip", kindHTML, false},
	}
	for _, c := range cases {
		k, err := classify(c.ctype)
		if c.ok {
			if err != nil {
				t.Errorf("%q 应通过，实际 %v", c.ctype, err)
			} else if k != c.kind {
				t.Errorf("%q 的类别 = %v，想要 %v", c.ctype, k, c.kind)
			}
			continue
		}
		if !errors.Is(err, ErrUnsupported) {
			t.Errorf("%q 应被拒（ErrUnsupported），实际 %v", c.ctype, err)
		}
		// PDF 的文案要给出替代路径：模型据此改用浏览器，而不是重试同一个 URL。
		if strings.Contains(c.ctype, "pdf") && !strings.Contains(err.Error(), "浏览器") {
			t.Errorf("PDF 的报错要指出改用浏览器: %v", err)
		}
	}
}

// HTML → 文本：标题、正文优先、跳脚本、表格与列表的结构保留。
func TestHTMLToText(t *testing.T) {
	doc := `<html><head>
		<title>Go 并发：Context</title>
		<style>.a{color:red}</style>
		<script>var x = "<div>不该出现</div>";</script>
	</head><body>
		<nav><a href="/">首页</a> <a href="/blog">博客</a></nav>
		<article>
			<h1>Context 是什么</h1>
			<p>context 用来在 goroutine 之间传递取消信号。</p>
			<h2>用法</h2>
			<ul><li>WithCancel</li><li>WithTimeout</li></ul>
			<table><tr><th>方法</th><th>用途</th></tr><tr><td>Done</td><td>取消通道</td></tr></table>
			<pre><code>ctx, cancel := context.WithCancel(ctx)</code></pre>
		</article>
		<footer>版权所有</footer>
	</body></html>`

	title, text := htmlToText(doc)
	if title != "Go 并发：Context" {
		t.Fatalf("标题 = %q", title)
	}
	for _, want := range []string{
		"# Context 是什么",
		"## 用法",
		"- WithCancel",
		"方法 |",
		"ctx, cancel := context.WithCancel(ctx)",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("正文缺少 %q:\n%s", want, text)
		}
	}
	for _, bad := range []string{"不该出现", "color:red", "首页"} {
		if strings.Contains(text, bad) {
			t.Errorf("正文不该包含 %q（脚本/样式/导航应被剥掉）:\n%s", bad, text)
		}
	}
}

// article/main 太短时退回整页：有些站把侧栏也包在 main 里，选错会只剩几个字。
func TestHTMLToTextFallsBackWhenArticleTiny(t *testing.T) {
	doc := `<html><body><main><p>短</p></main>
		<div><p>` + strings.Repeat("正文内容。", 100) + `</p></div></body></html>`
	_, text := htmlToText(doc)
	if !strings.Contains(text, strings.Repeat("正文内容。", 100)) {
		t.Fatalf("正文区太短时应退回整页:\n%s", text)
	}
}

// 缺 </head> 的畸形 HTML 不能把整页吃掉（真站点很常见）。
func TestHTMLToTextToleratesMissingHeadClose(t *testing.T) {
	doc := `<html><head><title>T</title><meta charset="utf-8">
		<body><p>正文在这里，必须保留。</p></body></html>`
	_, text := htmlToText(doc)
	if !strings.Contains(text, "正文在这里") {
		t.Fatalf("缺 </head> 时不该整页丢光:\n%s", text)
	}
}

// 实体与属性里的 '>' 都不能切错。
func TestHTMLToTextHandlesEntitiesAndQuotedTags(t *testing.T) {
	doc := `<p>a &gt; b &amp; c&#39;s <a title="x>y">链接</a></p>`
	_, text := htmlToText(doc)
	if !strings.Contains(text, "a > b & c's 链接") {
		t.Fatalf("实体或引号处理不对:\n%s", text)
	}
}

// ---- 端到端（本机 httptest） ----

func TestGetFetchesAndConverts(t *testing.T) {
	allowLocalForTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<html><head><title>示例页</title></head><body><article><h1>正文</h1><p>段落一。</p></article></body></html>`)
	}))
	defer srv.Close()

	res, err := Get(context.Background(), srv.URL, Options{MaxChars: 1000})
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if res.Title != "示例页" || !strings.Contains(res.Text, "# 正文") {
		t.Fatalf("title=%q text=%q", res.Title, res.Text)
	}
	if res.URL != srv.URL {
		t.Fatalf("最终 URL = %q", res.URL)
	}
}

// 跨源重定向**允许跟随**（短链、CDN 跳转太常见），但每一跳都要重新校验。
func TestGetFollowsCrossOriginRedirect(t *testing.T) {
	allowLocalForTest(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<title>目标</title><p>落地内容</p>`)
	}))
	defer target.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	defer first.Close()

	res, err := Get(context.Background(), first.URL, Options{})
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !strings.Contains(res.Text, "落地内容") {
		t.Fatalf("应跟随到目标页: %+v", res)
	}
	if res.URL != target.URL {
		t.Fatalf("最终 URL 应是目标地址，实际 %q", res.URL)
	}
}

// 重定向到内网必须被拦：这是 SSRF 最常见的绕过方式。
func TestGetBlocksRedirectToPrivate(t *testing.T) {
	// 这里**不**放行回环：重定向的目标要真的经过校验。
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	}))
	defer srv.Close()

	prev := resolvePublic
	resolvePublic = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		// 放行入口服务器（127.0.0.1），但校验逻辑本身留给 isPublicIP：
		// 目标换成 169.254.169.254 时必须被 checkHost 拦下。
		if host == "127.0.0.1" {
			return net.DefaultResolver.LookupIPAddr(ctx, host)
		}
		return prev(ctx, host)
	}
	t.Cleanup(func() { resolvePublic = prev })

	_, err := Get(context.Background(), srv.URL, Options{})
	if !errors.Is(err, ErrBlockedURL) {
		t.Fatalf("重定向到云元数据必须被拦，实际 %v", err)
	}
}

func TestGetRedirectCap(t *testing.T) {
	allowLocalForTest(t)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, srv.URL+"/loop", http.StatusFound)
	}))
	defer srv.Close()

	_, err := Get(context.Background(), srv.URL, Options{MaxRedirects: 2})
	if !errors.Is(err, ErrRedirect) {
		t.Fatalf("超过跳数上限应报 ErrRedirect，实际 %v", err)
	}
}

func TestGetStatusError(t *testing.T) {
	allowLocalForTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusNotFound)
	}))
	defer srv.Close()

	_, err := Get(context.Background(), srv.URL, Options{})
	if !errors.Is(err, ErrStatus) || !strings.Contains(err.Error(), "404") {
		t.Fatalf("404 要能被模型读到，实际 %v", err)
	}
}

// GBK 页面必须明确报错，而不是把乱码当正文送进上下文。
func TestGetRejectsNonUTF8(t *testing.T) {
	allowLocalForTest(t)
	// "中文" 的 GBK 编码 + GBK 的 meta 声明。
	gbk := []byte("<html><head><meta charset=\"gbk\"><title>x</title></head><body><p>")
	gbk = append(gbk, 0xd6, 0xd0, 0xce, 0xc4)
	gbk = append(gbk, []byte("</p></body></html>")...)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(gbk)
	}))
	defer srv.Close()

	_, err := Get(context.Background(), srv.URL, Options{})
	if !errors.Is(err, ErrUnsupportedCS) {
		t.Fatalf("GBK 页面应报 ErrUnsupportedCS，实际 %v", err)
	}
	if !strings.Contains(err.Error(), "浏览器") {
		t.Fatalf("要指出改用浏览器: %v", err)
	}
}

// 声明缺失但实际是 GBK：靠内容不是合法 UTF-8 认出来。
func TestGetRejectsUndeclaredNonUTF8(t *testing.T) {
	allowLocalForTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(append([]byte("<html><body><p>"),
			0xd6, 0xd0, 0xce, 0xc4, 0xd6, 0xd0, 0xce, 0xc4, 0xd6, 0xd0, 0xce, 0xc4))
	}))
	defer srv.Close()

	if _, err := Get(context.Background(), srv.URL, Options{}); !errors.Is(err, ErrUnsupportedCS) {
		t.Fatalf("未声明的 GBK 页面应被识别并报错，实际 %v", err)
	}
}

// 字符上限要按 rune 截断并带说明；字节上限只留前缀。
func TestGetTruncatesByChars(t *testing.T) {
	allowLocalForTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		fmt.Fprint(w, strings.Repeat("中文", 100))
	}))
	defer srv.Close()

	res, err := Get(context.Background(), srv.URL, Options{MaxChars: 50})
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !res.Truncated || !strings.Contains(res.Text, "已截断") {
		t.Fatalf("应标记截断: %+v", res)
	}
	if n := len([]rune(res.Text)); n > 80 {
		t.Fatalf("截断后不该有 %d 个字符", n)
	}
}

// 声明长度超上限直接拒：那是文件下载页，读一半再截断只是白等。
func TestGetRejectsDeclaredTooLarge(t *testing.T) {
	allowLocalForTest(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Content-Length", "99999999")
		_, _ = w.Write([]byte("x"))
	}))
	defer srv.Close()

	_, err := Get(context.Background(), srv.URL, Options{MaxBytes: 1000})
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("应报 ErrTooLarge，实际 %v", err)
	}
}

// 超时要有上限且能中断：一个不返回的服务器不该把工具调用挂死。
func TestGetTimesOut(t *testing.T) {
	allowLocalForTest(t)
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-block // 一直不响应
	}))
	// 顺序要紧：`srv.Close()` 会等所有 handler 返回，而 handler 在等 block。
	// defer 是后进先出，所以先注册 Close、后注册 close(block)。
	defer srv.Close()
	defer close(block)

	_, err := Get(context.Background(), srv.URL, Options{Timeout: 150 * time.Millisecond})
	if err == nil {
		t.Fatal("应超时报错")
	}
	if !strings.Contains(err.Error(), "fetch") {
		t.Fatalf("错误要带包名便于 grep: %v", err)
	}
}

// 配了代理时**不能**挂自带的 DialContext：Go 用它连代理，而代理往往是 127.0.0.1，
// 会被内网校验当成「目标是回环」直接拒掉（实测报 `proxyconnect tcp: fetch: 地址被拒绝`）。
// 目标校验由 checkHost 负责，那是代理模式下的唯一防线。
func TestTransportForSplitsProxyAndDirect(t *testing.T) {
	direct := transportFor(Options{})
	if direct.Proxy != nil {
		t.Fatal("没配代理时不该有 Proxy")
	}
	if direct.DialContext == nil {
		t.Fatal("直连时必须有带校验的 DialContext")
	}

	viaProxy := transportFor(Options{Proxy: "http://127.0.0.1:7890"})
	if viaProxy.Proxy == nil {
		t.Fatal("配了代理时 Proxy 必须接上")
	}
	if viaProxy.DialContext != nil {
		t.Fatal("配了代理时不能挂自带的 DialContext：代理地址会被内网校验拦掉")
	}
}

// 经代理能真的抓到东西（正向代理，http:// 目标）。
func TestGetThroughProxy(t *testing.T) {
	var gotURL string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 正向代理收到的是绝对 URL。
		gotURL = r.URL.String()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<title>经代理</title><p>代理返回的内容</p>`)
	}))
	defer proxy.Close()

	res, err := Get(context.Background(), "http://example.com/page", Options{Proxy: proxy.URL})
	if err != nil {
		t.Fatalf("经代理抓取失败: %v", err)
	}
	if !strings.Contains(res.Text, "代理返回的内容") {
		t.Fatalf("没拿到代理返回的内容: %+v", res)
	}
	if !strings.HasPrefix(gotURL, "http://example.com") {
		t.Fatalf("代理应收到绝对 URL，实际 %q", gotURL)
	}
}

// `<title>` 的文本**不能**进正文：extractTitle 已经单独取了标题，
// 正文里再来一遍就是重复。这条只在「没有 article/main 的页面」上看得出来
// （有正文区间的页面用的是区间，本来就排除了 head）。
func TestHTMLToTextDoesNotRepeatTitle(t *testing.T) {
	doc := `<html><head><title>页面标题</title></head><body><p>正文第一段。</p></body></html>`
	title, text := htmlToText(doc)
	if title != "页面标题" {
		t.Fatalf("title = %q", title)
	}
	if strings.Contains(text, "页面标题") {
		t.Fatalf("正文里不该重复标题:\n%s", text)
	}
	if !strings.Contains(text, "正文第一段") {
		t.Fatalf("正文丢了:\n%s", text)
	}
}

// 表格里的空单元格会产出大量只有 `|` 的行（实测：2263 字的人民网首页有 61 行、
// 5375 字那页有 125 行——`<td>`/`<th>` 规则只写 ` |`，空单元格串在一起就是一串
// 竖线）。这些行不含任何文本，纯噪声：`tidy` 要丢掉它们，但**有文字的行要保留**
// （`今日要闻 |` 这种带内容的表格行不能误删）。
func TestHTMLToTextDropsEmptyTableCellNoise(t *testing.T) {
	doc := `<html><body><table>
		<tr><td></td><td></td><td></td></tr>
		<tr><td>今日要闻</td><td></td><td></td></tr>
		<tr><td></td><td></td><td></td></tr>
	</table><p>正文</p></body></html>`
	_, text := htmlToText(doc)
	for _, ln := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(ln)
		if trimmed == "" {
			continue
		}
		if strings.Trim(strings.ReplaceAll(trimmed, "|", ""), " ") == "" {
			t.Errorf("纯 `|` 行应当被丢掉：%q\n全文:\n%s", ln, text)
		}
	}
	if !strings.Contains(text, "今日要闻") {
		t.Errorf("有文字的行不该丢：\n%s", text)
	}
	if !strings.Contains(text, "正文") {
		t.Errorf("正文不该丢：\n%s", text)
	}
}

// 大量 skip 标签不能让 HTML→文本 退化成 O(n²) 拷贝；闭合标签大小写不敏感。
func TestHTMLToTextHandlesManyScriptTags(t *testing.T) {
	var sb strings.Builder
	sb.WriteString("<html><body>")
	for i := 0; i < 30000; i++ {
		sb.WriteString("<SCRIPT>bad()</SCRIPT>")
	}
	sb.WriteString("<p>真正正文</p></body></html>")
	start := time.Now()
	_, text := htmlToText(sb.String())
	if !strings.Contains(text, "真正正文") || strings.Contains(text, "bad()") {
		t.Fatalf("解析结果不对: %q", text)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("解析 3 万个脚本标签耗时 %v（疑似退化成二次方）", d)
	}
}
