// Package fetch 是「直连抓取一个网页」的实现：一次 HTTP GET → 正文文本。
//
// 为什么要有它：`ccweb mcp-web` 的 web_fetch 过去只有 DeepSeek 的 /fetch 那一路，
// 没配密钥就完全没有抓取能力，模型搜到链接也点不进去。这一层免费、**零依赖**
// （只用标准库），自己处理重定向、编码、大小上限与 HTML→文本。
//
// 它明确不做三件事（都是取舍，不是没做完）：
//   - 不执行 JavaScript：要 JS 渲染的页面拿到的只是骨架，让模型改用内置浏览器；
//   - 不解析 PDF / 图片 / 二进制：content-type 不在白名单就直接拒绝并说明；
//   - 不转交第三方 reader：那要引入一个外部依赖，且会把目标 URL 交给别人。
//
// 两个不变量（改这里之前先读 docs/pitfalls/search-browser-oauth.md 的同名条目）：
//  1. **拒绝内网**。模型拿到的 URL 常常来自网页内容（不可信），而 NAS 上能摸到的
//     内网地址里有路由器管理页、NAS 面板、云元数据 `169.254.169.254`。放行它等于给
//     提示注入开一条「把内网页面读进上下文」的路。
//  2. **校验与连接用同一批 IP**。只校验域名解析结果、再让 Transport 自己解析一次，
//     就是 DNS rebinding 的经典缺口（第一次是公网，第二次是内网）。所以
//     DialContext 自己解析、自己校验、连的也是校验过的那个地址。
package fetch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"ccweb/backend/internal/netproxy"
)

// 默认上限。与 DSH 的 dsh-web-fetch-http 取同一量级（5MB / 100k 字符 / 30s），
// 这样「换成免费抓取之后行为突然变了」不会变成用户的新惊讶。
const (
	DefaultTimeout      = 30 * time.Second
	DefaultMaxBytes     = 5 << 20
	DefaultMaxChars     = 100_000
	DefaultMaxRedirects = 5
	// MaxURLLength：过长的 URL 多半是数据 URI 或攻击载荷，不是页面地址。
	MaxURLLength = 2048
)

// 错误分类。调用方（`ccweb mcp-web`）据此决定给模型哪一句建议。
var (
	ErrBlockedURL    = errors.New("fetch: 地址被拒绝")
	ErrUnsupported   = errors.New("fetch: 内容类型不支持")
	ErrUnsupportedCS = errors.New("fetch: 字符编码不支持")
	ErrTooLarge      = errors.New("fetch: 响应过大")
	ErrStatus        = errors.New("fetch: 状态码不是 2xx")
	ErrRedirect      = errors.New("fetch: 重定向被拒绝")
)

// Options 是单次抓取的参数。零值即默认值。
type Options struct {
	Timeout      time.Duration
	MaxBytes     int64
	MaxChars     int
	MaxRedirects int
	// Proxy 是设置里的代理地址（空=直连）。
	//
	// 注意：走代理时**目标主机的校验仍要做**，但连接的对手变成了代理，
	// DialContext 里的那一层就不生效了——见 checkHost 的注释（残余风险写在那里）。
	Proxy string
	// UserAgent 由调用方给（带上版本号，便于对方在自己的日志里认出我们）。
	// 不伪装成浏览器：伪装只会在被反爬时得到更难排查的结果。
	UserAgent string
}

// Result 是一次成功抓取的结果。
type Result struct {
	// URL 是**最终**地址（跟随重定向之后）。模型需要它判断内容出自哪里
	// （短链跳到别的站、旧地址跳新地址都要能看出来）。
	URL   string
	Title string
	Text  string
	// Truncated 表示正文被截断过（字节上限或字符上限）。调用方要在输出里说明。
	Truncated bool
	// ContentType 是原始 content-type，便于调用方解释「为什么这不是 HTML」。
	ContentType string
}

// Get 抓取一个网页并返回正文文本。
//
// 非 2xx 返回 ErrStatus 包裹的错误（仍带状态码：模型需要分清 404 与 403）；
// 被拦、类型不支持、编码不支持都返回对应的哨兵错误，文案里带原因。
func Get(ctx context.Context, rawURL string, opt Options) (Result, error) {
	opt = normalize(opt)
	start, err := validateURL(rawURL)
	if err != nil {
		return Result{}, err
	}
	// 初始主机先校验一次：走代理时下面的 DialContext 不会执行，这一层才是
	// 「目标解析到内网」的唯一防线。
	if err := checkHost(ctx, start.Hostname()); err != nil {
		return Result{}, err
	}

	client := &http.Client{
		Timeout:   opt.Timeout,
		Transport: transportFor(opt),
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			// 每一跳都重新校验：「公网地址 302 到 127.0.0.1」是 SSRF 最常见的绕过方式。
			if len(via) >= opt.MaxRedirects {
				return fmt.Errorf("%w: 超过 %d 跳", ErrRedirect, opt.MaxRedirects)
			}
			if _, err := validateURL(req.URL.String()); err != nil {
				return err
			}
			return checkHost(req.Context(), req.URL.Hostname())
		},
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, start.String(), nil)
	if err != nil {
		return Result{}, fmt.Errorf("fetch: 构造请求: %w", err)
	}
	req.Header.Set("User-Agent", opt.UserAgent)
	// 要 HTML 与纯文本/JSON，不要图片：图片拿回来没有意义，而 `Accept: */*`
	// 会让部分站点回一个需要渲染的 JS 壳。
	req.Header.Set("Accept", "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,text/*;q=0.7")
	req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")

	resp, err := client.Do(req)
	if err != nil {
		return Result{}, translateError(err)
	}
	defer func() { _ = resp.Body.Close() }()
	finalURL := resp.Request.URL.String()

	ctype := resp.Header.Get("Content-Type")
	kind, err := classify(ctype)
	if err != nil {
		return Result{URL: finalURL, ContentType: ctype}, err
	}

	// 声明的长度超上限就直接拒：这种情况多半是文件下载页，读一半再截断只是白等。
	if cl := strings.TrimSpace(resp.Header.Get("Content-Length")); cl != "" {
		if n, err := strconv.ParseInt(cl, 10, 64); err == nil && n > opt.MaxBytes {
			return Result{URL: finalURL, ContentType: ctype},
				fmt.Errorf("%w: 声明 %d 字节，超过上限 %d", ErrTooLarge, n, opt.MaxBytes)
		}
	}
	body, byBytes, err := readCapped(resp.Body, opt.MaxBytes)
	if err != nil {
		return Result{URL: finalURL, ContentType: ctype}, translateError(err)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return Result{URL: finalURL, ContentType: ctype},
			fmt.Errorf("%w: HTTP %d %s", ErrStatus, resp.StatusCode, http.StatusText(resp.StatusCode))
	}

	text := bytesToText(body)
	if kind == kindHTML {
		// 编码要在转换之前判：GBK 页面按 UTF-8 解只会得到一片 U+FFFD，
		// 那种「成功但全是乱码」比明确报错更糟（模型会当成正文引用）。
		cs := sniffCharset(text, ctype)
		if !charsetAllowed(cs) || looksLikeMojibake(text) {
			declared := cs
			if declared == "" {
				declared = "未声明，但内容不是合法 UTF-8"
			}
			return Result{URL: finalURL, ContentType: ctype},
				fmt.Errorf("%w: 页面编码是 %q（直连抓取只支持 UTF-8）。"+
					"要读这种页面请用内置浏览器 ccweb-browser 的 browser_open / browser_text——"+
					"它按浏览器的方式解码，本来就是对的", ErrUnsupportedCS, declared)
		}
		title, out := htmlToText(text)
		return finish(finalURL, title, out, ctype, byBytes, opt), nil
	}
	return finish(finalURL, "", text, ctype, byBytes, opt), nil
}

// finish 统一处理字符上限与截断标记。
func finish(finalURL, title, text, ctype string, byBytes bool, opt Options) Result {
	truncated := byBytes
	if opt.MaxChars > 0 {
		r := []rune(text)
		if len(r) > opt.MaxChars {
			text = string(r[:opt.MaxChars]) + "\n…（已截断，原页面更长）"
			truncated = true
		}
	}
	return Result{URL: finalURL, Title: title, Text: text, Truncated: truncated, ContentType: ctype}
}

func normalize(opt Options) Options {
	if opt.Timeout <= 0 {
		opt.Timeout = DefaultTimeout
	}
	if opt.MaxBytes <= 0 {
		opt.MaxBytes = DefaultMaxBytes
	}
	if opt.MaxRedirects <= 0 {
		opt.MaxRedirects = DefaultMaxRedirects
	}
	if opt.MaxChars == 0 {
		opt.MaxChars = DefaultMaxChars
	}
	if opt.UserAgent == "" {
		opt.UserAgent = "ccweb"
	}
	return opt
}

// validateURL 是**与网络无关**的那一半校验：协议、凭据、长度、主机名形态。
// 内网判定在 checkHost（那里才知道解析出来的 IP）。
func validateURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("%w: url 不能为空", ErrBlockedURL)
	}
	if len(raw) > MaxURLLength {
		return nil, fmt.Errorf("%w: URL 超过 %d 字符", ErrBlockedURL, MaxURLLength)
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("%w: 无法解析 %q", ErrBlockedURL, raw)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("%w: 只支持 http(s)，不接受 %q", ErrBlockedURL, u.Scheme)
	}
	// URL 里带用户名/密码会被当成访问凭证，而它来自不可信的网页文本：
	// 不拒绝的话，`http://user:pass@example.com/` 会以另一个身份发出请求。
	if u.User != nil {
		return nil, fmt.Errorf("%w: URL 里不允许带用户名或密码", ErrBlockedURL)
	}
	if u.Hostname() == "" {
		return nil, fmt.Errorf("%w: 缺少主机名", ErrBlockedURL)
	}
	return u, nil
}

// resolvePublic 解析主机名并要求**所有**地址都是公网，返回这批地址。
//
// 它是**变量**，两个原因：
//   - 测试要抓 127.0.0.1 上的 httptest 服务器，而那正是要被拦的一类；
//   - 将来如果要放开「允许抓某个内网网段」，改这一处就够，不用动两条调用路径。
//
// 生产环境不要替换它。
var resolvePublic = resolvePublicAddrs

// resolvePublicAddrs 是 resolvePublic 的默认实现。
//
// 两层都要做：
//   - 直连时 DialContext 里也校验一次，并且用校验过的地址连接（防 rebinding）；
//   - 走代理时 DialContext 不执行（Go 连的是代理），这一层就是唯一防线。
//     残余风险要说清：**代理会自己再解析一次域名**，所以理论上代理侧仍可能被
//     rebinding 影响。这在本项目里是可接受的——代理是用户自己填的本机服务
//     （Clash/mihomo），不是不可信第三方。
func resolvePublicAddrs(ctx context.Context, host string) ([]net.IPAddr, error) {
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("fetch: 解析 %s: %w", host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("fetch: %s 没有可用地址", host)
	}
	for _, ip := range ips {
		if !isPublicIP(ip.IP) {
			return nil, fmt.Errorf("%w: %s 解析到非公网地址 %s（内网 / 回环 / 云元数据一律不抓，"+
				"要读本机或内网页面请用内置浏览器 ccweb-browser）", ErrBlockedURL, host, ip.IP)
		}
	}
	return ips, nil
}

// checkHost 只做校验，不要地址（代理路径上用它：连接由代理发起）。
func checkHost(ctx context.Context, host string) error {
	_, err := resolvePublic(ctx, host)
	return err
}

// transportFor 组装 Transport。
//
// **两种形态，不能混用**：
//   - 没配代理：自带 DialContext 的 Transport。它自己解析、自己校验、连的也是校验过的
//     地址（防 DNS rebinding）——见 resolvePublic 的注释。
//   - 配了代理：**不能挂那个 DialContext**。Go 用同一个 DialContext 连代理，代理往往是
//     127.0.0.1:7890（Clash / mihomo），会被内网校验当成「目标是回环」直接拒掉——实测
//     报的是 `proxyconnect tcp: fetch: 地址被拒绝: 127.0.0.1 …`。代理模式下目标的校验
//     全部由 Get 与 CheckRedirect 里的 checkHost 负责（那也是唯一防线）。
//
// **不要用 http.ProxyFromEnvironment**：子命令进程会继承主进程注入的代理环境变量，
// 而代理是本应用里的一个设置项，两套来源会打架（与 internal/netproxy 的原则一致）。
func transportFor(opt Options) *http.Transport {
	if p := strings.TrimSpace(opt.Proxy); p != "" {
		return &http.Transport{Proxy: netproxy.Func(p)}
	}
	d := &net.Dialer{Timeout: 10 * time.Second}
	return &http.Transport{
		// 显式 nil：不读环境变量里的代理。
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("fetch: 解析连接地址 %q: %w", addr, err)
			}
			// 解析 + 全公网校验：一个域名可能同时有公网 A 与内网 AAAA（或反过来）。
			// 只校验第一个的话，连接落在哪个地址上就变成运气问题。
			ips, err := resolvePublic(ctx, host)
			if err != nil {
				return nil, err
			}
			// 用**这里**解析出来的地址连接，而不是把域名交给拨号器再解析一次：
			// 再解析一次就是 DNS rebinding 的缺口（第一次公网、第二次内网）。
			var lastErr error
			for _, ip := range ips {
				conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.IP.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, fmt.Errorf("fetch: 连接 %s: %w", host, lastErr)
		},
	}
}

// isPublicIP 报告一个地址是否属于「可以抓」的公网范围。
//
// 规则抄 dsh-free-search 的 ssrf.js（它们踩过的坑都在那份注释里）：
//   - 保留/私网/回环/链路本地（含 169.254.169.254 云元数据）/运营商级 NAT（100.64/10）；
//   - 文档与示例网段（192.0.2/24、198.51.100/24、203.0.113/24）；
//   - Clash TUN 的 fake-ip（198.18/15）：看起来是公网，连过去只会得到代理自己的假地址；
//   - 组播与保留段（>=224）；
//   - IPv6 的 fc00::/7、fe80::/10、::1、::，以及**内嵌 IPv4 的过渡前缀**：
//     NAT64 64:ff9b::/96、6to4 2002::/16、Teredo 2001::/32。不展开这几条的话，
//     `http://[64:ff9b::a9fe:a9fe]/` 会以「公网 IPv6」通过检查，再经 NAT64 网关
//     落到 169.254.169.254。
func isPublicIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		return isPublicIPv4(ip4)
	}
	return isPublicIPv6(ip)
}

func isPublicIPv4(ip net.IP) bool {
	a, b, c := ip[0], ip[1], ip[2]
	switch {
	case a == 0, a == 10, a == 127:
		return false
	case a == 169 && b == 254:
		return false
	case a == 172 && b >= 16 && b <= 31:
		return false
	case a == 192 && b == 168:
		return false
	case a == 100 && b >= 64 && b <= 127:
		return false
	case a == 192 && b == 0 && (c == 0 || c == 2):
		return false
	case a == 198 && (b == 18 || b == 19):
		return false
	case a == 198 && b == 51 && c == 100:
		return false
	case a == 203 && b == 0 && c == 113:
		return false
	case a >= 224:
		return false
	}
	return true
}

func isPublicIPv6(ip net.IP) bool {
	v := ip.To16()
	if v == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsUnspecified() {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		return isPublicIPv4(ip4)
	}
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return false
	}
	// IPv6 过渡/嵌入前缀。必须按 16 位组比，字符串前缀比不到压缩形式（`2001::`）。
	g0 := uint16(v[0])<<8 | uint16(v[1])
	g1 := uint16(v[2])<<8 | uint16(v[3])
	switch {
	case g0 == 0x0064 && g1 == 0xff9b: // 64:ff9b::/96 NAT64
		return false
	case g0 == 0x2002: // 2002::/16 6to4
		return false
	case g0 == 0x2001 && g1 == 0x0000: // 2001::/32 Teredo
		return false
	case g0 == 0x2001 && g1 == 0x0db8: // 2001:db8::/32 文档示例
		return false
	}
	return true
}

// 内容类别。
type kind int

const (
	kindHTML kind = iota
	kindText
)

// classify 只看 content-type 决定「能读」还是「不读」。
//
// 白名单而不是黑名单：没见过的 `application/*` 大概率是二进制附件，
// 猜错方向的代价是往主上下文里塞一堆乱码。
func classify(ctype string) (kind, error) {
	base := strings.ToLower(strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0]))
	if base == "" {
		// 有的服务器不发 content-type：按 HTML 处理（浏览器也是这个默认）。
		return kindHTML, nil
	}
	switch {
	case strings.Contains(base, "pdf"):
		return kindHTML, fmt.Errorf("%w: 这是 PDF（%s）。直连抓取不解析 PDF，"+
			"要读它请用内置浏览器打开，或下载到工作区后用 Read", ErrUnsupported, ctype)
	case base == "text/html", base == "application/xhtml+xml",
		strings.Contains(base, "html") && strings.HasSuffix(base, "+xml"):
		return kindHTML, nil
	case strings.HasPrefix(base, "text/"),
		base == "application/json",
		strings.HasSuffix(base, "+json"),
		base == "application/xml",
		// RSS / Atom / RDF 都是 `application/*+xml`：当文本读才对（当 HTML 转文本
		// 会把它们压成一片没有边界的散文）。
		strings.HasSuffix(base, "+xml"),
		base == "application/javascript":
		return kindText, nil
	}
	return kindHTML, fmt.Errorf("%w: %s（不进对话上下文）", ErrUnsupported, ctype)
}

// readCapped 读响应体到上限。超过上限时**截断**而不是报错：服务器少报长度很常见，
// 报错会让一整页内容都拿不到（DSH 的 provider 也是这个取舍）。
func readCapped(r io.Reader, max int64) ([]byte, bool, error) {
	var buf bytes.Buffer
	n, err := io.Copy(&buf, io.LimitReader(r, max+1))
	if err != nil {
		return nil, false, err
	}
	b := buf.Bytes()
	if n > max {
		return b[:max], true, nil
	}
	return b, false, nil
}

// bytesToText 把字节转成字符串。字节上限可能把最后一个多字节字符切一半，
// 这里退回到完整 rune（否则 JSON 里会出现替换字符）。
func bytesToText(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	for i := len(b); i > 0 && i > len(b)-4; i-- {
		if utf8.Valid(b[:i]) {
			return string(b[:i])
		}
	}
	return string(b)
}

// sniffCharset 取页面声明的编码：header 优先，其次 <meta>（前 4KB 里找）。
// 中文站点大量是「header 不写、正文写 <meta charset=gbk>」，只看 header 会漏。
func sniffCharset(body, ctype string) string {
	if cs := charsetOf(ctype); cs != "" {
		return cs
	}
	head := body
	if len(head) > 4096 {
		head = head[:4096]
	}
	low := strings.ToLower(head)
	for _, key := range []string{`charset="`, `charset='`, "charset="} {
		i := strings.Index(low, key)
		if i < 0 {
			continue
		}
		rest := low[i+len(key):]
		end := strings.IndexAny(rest, `"' >;`)
		if end < 0 {
			end = len(rest)
		}
		if cs := strings.TrimSpace(rest[:end]); cs != "" {
			return cs
		}
	}
	return ""
}

func charsetOf(ctype string) string {
	parts := strings.Split(ctype, ";")
	for _, part := range parts[1:] {
		part = strings.TrimSpace(part)
		if !strings.HasPrefix(strings.ToLower(part), "charset=") {
			continue
		}
		return strings.Trim(strings.TrimSpace(part[len("charset="):]), `"'`)
	}
	return ""
}

// charsetAllowed 只认 UTF-8（含 ASCII）。
//
// GBK/GB18030/Big5 需要码表，而本项目零依赖——为少数老站点引一个编码库不划算。
// 乱码比报错更糟：模型会把乱码当正文引用，而报错能让它改用浏览器（浏览器按站点
// 自己的声明解码，本来就是对的）。
func charsetAllowed(cs string) bool {
	switch normalizeCharset(cs) {
	case "", "utf-8", "utf8", "us-ascii", "ascii":
		return true
	}
	return false
}

func normalizeCharset(cs string) string {
	cs = strings.ToLower(strings.TrimSpace(cs))
	cs = strings.ReplaceAll(cs, "_", "-")
	if i := strings.Index(cs, "--"); i > 0 {
		cs = cs[:i]
	}
	return cs
}

// looksLikeMojibake 判断「没声明编码、但内容不像 UTF-8」的页面。
//
// 只在声明缺失或允许时用：声明了 utf-8 却夹杂几个坏字节（有站点真这么干）不该整页
// 拒绝，那种情况 utf8.Valid 已经单独判过了。
func looksLikeMojibake(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	// 常见的 GBK 被当 UTF-8 解后剩下的替换字符比例；超过 1% 就是整页乱码。
	bad := strings.Count(s, "\uFFFD")
	if bad == 0 {
		return false
	}
	return float64(bad)/float64(len(s)) > 0.01
}

// translateError 把底层网络错误写成模型能理解的话。
func translateError(err error) error {
	if err == nil {
		return nil
	}
	for _, target := range []error{ErrBlockedURL, ErrRedirect, ErrTooLarge, ErrUnsupported, ErrUnsupportedCS, ErrStatus} {
		if errors.Is(err, target) {
			return err
		}
	}
	return fmt.Errorf("fetch: 请求失败: %w", err)
}

// ---- HTML → 文本 ----

// blockTags 是「前后要断行」的标签：留着它们的边界，正文才有段落感。
var blockTags = map[string]bool{
	"p": true, "div": true, "section": true, "article": true, "main": true, "header": true,
	"footer": true, "nav": true, "aside": true, "form": true, "fieldset": true, "figure": true,
	"figcaption": true, "blockquote": true, "dd": true, "dt": true, "dl": true, "hr": true,
	"tr": true, "table": true, "tbody": true, "thead": true, "ul": true, "ol": true, "li": true,
	"h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true, "pre": true,
	"address": true, "details": true, "summary": true, "center": true,
}

// skipTags 里的内容整段丢掉：它们要么不是正文，要么是脚本。
//
// **`head` 不在这个名单里**：页面的 `</head>` 经常缺失（畸形 HTML 很常见），
// 整段跳过会一路吃到文档末尾，整页变成空。head 里的 meta/link 不产生文本，无害。
var skipTags = map[string]bool{
	"script": true, "style": true, "noscript": true, "template": true, "svg": true,
	"iframe": true, "canvas": true, "object": true, "embed": true,
	// `title` **必须在这里**：它由 extractTitle 单独取，正文里再来一遍就是重复
	// （`head` 不在名单里，所以 `<title>` 的文本会漏进正文——有 article 的页面走
	// 正文区间、看不出来；没有 article 的页面第一行就是重复的标题）。
	"title": true,
}

// indexFoldASCII 在 doc[from:] 里做 ASCII 大小写不敏感的子串查找（needle 须小写）。
// 不分配后缀拷贝，避免 HTML skip 标签闭合查找退化成二次方。
func indexFoldASCII(doc string, from int, needle string) int {
	if needle == "" {
		return from
	}
	n, m := len(doc), len(needle)
	for p := from; p+m <= n; p++ {
		if doc[p] != needle[0] {
			continue
		}
		ok := true
		for j := 1; j < m; j++ {
			c := doc[p+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != needle[j] {
				ok = false
				break
			}
		}
		if ok {
			return p
		}
	}
	return -1
}

// htmlToText 把整页 HTML 变成可读文本，并尽量只留正文。
//
// 为什么不用 DOM：本项目零依赖，而 `golang.org/x/net/html` 是一个新依赖。这里用一个
// 极简标签扫描器（不是正则）：正则处理 `<a title="a>b">` 这类属性会切错，而扫描器
// 只需认 `<` / `>` / 引号，够用且不会误伤。
//
// 正文优先：如果有 `<article>` 或 `<main>`，取文本最多的那个；太短（<200 字符，
// 说明选错了，有些站把侧栏也包在 main 里）就退回整页。
func htmlToText(doc string) (title, text string) {
	title = extractTitle(doc)
	full, sections := renderText(doc)
	if len(sections) > 0 {
		best := ""
		for _, s := range sections {
			if len(s) > len(best) {
				best = s
			}
		}
		if len(strings.TrimSpace(best)) >= 200 {
			return title, tidy(best)
		}
	}
	return title, tidy(full)
}

// renderText 扫一遍 HTML，返回整页文本与每个 article/main 区间的文本。
func renderText(doc string) (string, []string) {
	var full strings.Builder
	var sections []string
	// 正文容器栈：article 里再套 main 很常见，所以要支持嵌套。
	var stack []int

	i := 0
	for i < len(doc) {
		if doc[i] != '<' {
			j := strings.IndexByte(doc[i:], '<')
			if j < 0 {
				j = len(doc) - i
			}
			full.WriteString(decodeText(doc[i : i+j]))
			i += j
			continue
		}
		// 注释：整段跳过（里面常有大量被复制进来的旧代码）。
		if strings.HasPrefix(doc[i:], "<!--") {
			end := strings.Index(doc[i+4:], "-->")
			if end < 0 {
				break
			}
			i += 4 + end + 3
			continue
		}
		if strings.HasPrefix(doc[i:], "<!") || strings.HasPrefix(doc[i:], "<?") {
			end := strings.IndexByte(doc[i:], '>')
			if end < 0 {
				break
			}
			i += end + 1
			continue
		}
		// 标签结束的 '>'：跳过引号内的内容（属性值里可能有 '>'）。
		end, selfClosing := scanTag(doc, i)
		if end < 0 {
			break
		}
		raw := doc[i : end+1]
		name, closing := tagName(raw)
		i = end + 1

		if skipTags[name] {
			if !closing && !selfClosing {
				// 不分配整段后缀：旧写法对 doc[i:] 每次 ToLower，一页里成千上万个
				// <script></script> 会变成 O(n²) 拷贝/GC DoS（5MB 上限也能放大百倍）。
				closeAt := indexFoldASCII(doc, i, "</"+strings.ToLower(name))
				if closeAt < 0 {
					break
				}
				g := strings.IndexByte(doc[closeAt:], '>')
				if g < 0 {
					break
				}
				i = closeAt + g + 1
			}
			continue
		}

		switch {
		case name == "h1" || name == "h2" || name == "h3" || name == "h4" || name == "h5" || name == "h6":
			if !closing {
				full.WriteString("\n\n" + strings.Repeat("#", int(name[1]-'0')) + " ")
			} else {
				full.WriteString("\n")
			}
		case name == "li":
			if !closing {
				full.WriteString("\n- ")
			}
		case name == "br":
			full.WriteString("\n")
		case name == "td" || name == "th":
			// 表格压成 `a | b | c` 的行：模型读这种比读一堆空行有用。
			if !closing {
				full.WriteString(" ")
			} else {
				full.WriteString(" |")
			}
		case name == "code":
			if !closing {
				full.WriteString(" `")
			} else {
				full.WriteString("` ")
			}
		case blockTags[name]:
			full.WriteString("\n")
		}

		if (name == "article" || name == "main") && !selfClosing {
			if closing {
				if len(stack) > 0 {
					start := stack[len(stack)-1]
					stack = stack[:len(stack)-1]
					sections = append(sections, full.String()[start:])
				}
			} else {
				stack = append(stack, full.Len())
			}
		}
	}
	return full.String(), sections
}

// scanTag 从 s[i]=='<' 开始找标签结束位置，跳过引号里的 '>'。
func scanTag(s string, i int) (end int, selfClosing bool) {
	quote := byte(0)
	for j := i + 1; j < len(s); j++ {
		c := s[j]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '"', '\'':
			quote = c
		case '>':
			return j, j > i+1 && s[j-1] == '/'
		}
	}
	return -1, false
}

// tagName 解出标签名（小写）与是否结束标签。
func tagName(raw string) (string, bool) {
	s := raw
	if strings.HasPrefix(s, "<") {
		s = s[1:]
	}
	closing := false
	if strings.HasPrefix(s, "/") {
		closing = true
		s = s[1:]
	}
	end := 0
	for end < len(s) {
		c := s[end]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '/' || c == '>' {
			break
		}
		end++
	}
	return strings.ToLower(s[:end]), closing
}

// decodeText 处理实体与不可见空白。
func decodeText(s string) string {
	if s == "" {
		return ""
	}
	s = html.UnescapeString(s)
	// 不换行空格与制表符当普通空格处理；其余空白交给 tidy 折叠。
	s = strings.ReplaceAll(s, "\u00a0", " ")
	s = strings.ReplaceAll(s, "\t", " ")
	return s
}

// tidy 折叠空白：行内多空格 → 一个；块之间最多空一行。
//
// 代价：`<pre>` 里的代码缩进也会被折掉。这是取舍——搜索/抓取的读者是模型，
// 代码块的原始缩进对判断内容的价值低于「整页没有几百行空白」。
//
// **纯 `|` 行（表格的空单元格残行）也丢掉**：`renderText` 的 `<td>` / `<th>` 规则
// 只写 ` |`，空单元格串在一起就是一行只有 `|` 的噪声（实测 2263 字的人民网首页有
// 61 行、5375 字那页有 125 行全是 `|`）。它不含任何文本，在 `<pre>` 里占满屏
// （读者是模型，也白白吃字符预算）。只看**去掉 `|` 之后为空**的行：表格那一行
// `今日要闻 |` 有文字，保留。
func tidy(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	blank := 0
	for _, ln := range lines {
		ln = strings.Join(strings.Fields(ln), " ")
		if ln == "" {
			blank++
			continue
		}
		// 空单元格残行：整行只有 `|` 与空格。
		if strings.Trim(strings.ReplaceAll(ln, "|", ""), " ") == "" {
			blank++
			continue
		}
		if len(out) > 0 && blank > 0 {
			out = append(out, "")
		}
		blank = 0
		out = append(out, ln)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// extractTitle 取 <title>。它比 <h1> 稳（h1 可能有好几个）。
func extractTitle(doc string) string {
	low := strings.ToLower(doc)
	i := strings.Index(low, "<title")
	if i < 0 {
		return ""
	}
	g := strings.IndexByte(doc[i:], '>')
	if g < 0 {
		return ""
	}
	start := i + g + 1
	end := strings.Index(low[start:], "</title>")
	if end < 0 {
		return ""
	}
	return strings.Join(strings.Fields(html.UnescapeString(doc[start:start+end])), " ")
}
