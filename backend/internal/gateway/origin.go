package gateway

import (
	"net"
	"net/http"
	"net/url"
	"strings"

	"ccweb/backend/internal/config"
)

// originAllowed 判断一次请求是否来自允许的来源。
//
// 没有 Origin 头的请求放行：CLI / curl / 反向代理后的老客户端都不带它。
// 带 Origin 的请求必须与本次请求的 Host 同源——浏览器发跨源 POST（含
// `text/plain` 简单请求，不触发预检）和跨源 WebSocket 都会带 Origin，挡在这里
// 才能防 CSRF。比较 Host 时也认 `X-Forwarded-Host`：前置反向代理可能把 Host
// 改写成上游地址；而跨源页面无法伪造这个头（自定义头会触发预检，表单与 WS
// 都设不了）。
//
// 比较 Host 时忽略端口、并放行同一注册域（eTLD+1）下的主机：飞牛网关转发时
// Host 会变成 localhost，真实外部域名只出现在 X-Forwarded-Host，且 FN Connect
// 的入口常与 X-Forwarded-Host 落在同一注册域的不同子域上（例如
// `office.app.5ddd.com:40029`）。按完整 Host 比对会把同源页面的 JS/CSS 全拒成
// 403，表现为 FN Connect 用户打不开界面。IP 与单标签主机（localhost）仍只做
// 精确匹配，不同注册域照常拒绝。
//
// **网关不传 X-Forwarded-Host 的情形**（实测飞牛 trim_http_cgi：Host 被改写成
// 回环地址，外部域名一个字都不带）。此时上面所有比对全部落空，Origin 是外部域名
// 而 Host 是回环，页面的 JS/CSS 全 403。
// 判据不能靠猜 Host，只能看**网关自己留下的证明**：飞牛网关校验登录态之后才注入
// `X-Trim-Userid`，客户端无法凭空造出这个头（它是网关覆写的，不是透传）。
// 因此：Host 是回环地址 **且** 该头存在 → 请求确实从网关进来，Origin 与之无关，放行。
//
// 为什么限定「Host 是回环」：直连 TCP 通道时 Host 是用户自己给的，那个头也是
// 浏览器能随便写的，认它就等于开了后门。回环 Host 只可能来自本机反代或网关。
func originAllowed(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		// 包括 `Origin: null`（sandboxed iframe / file://）——一律拒绝。
		return false
	}
	originHost := normalizeHost(u.Host)
	if originHost == "" {
		return false
	}
	originReg := registrableDomain(originHost)
	allowed := []string{r.Host}
	if xfh := r.Header.Get("X-Forwarded-Host"); xfh != "" {
		for _, part := range strings.Split(xfh, ",") {
			if h := strings.TrimSpace(part); h != "" {
				allowed = append(allowed, h)
			}
		}
	}
	for _, raw := range allowed {
		h := normalizeHost(raw)
		if h == "" {
			continue
		}
		if strings.EqualFold(originHost, h) {
			return true
		}
		if originReg != "" {
			if reg := registrableDomain(h); reg != "" && strings.EqualFold(originReg, reg) {
				return true
			}
		}
	}
	// Fn Connect 中继的两个实测形态（2026-12-20 用请求探针在真机上取到）：
	//   Host="localhost"  X-Forwarded-Host=""  X-Trim-Userid=""
	//   Origin="https://office.app.5ddd.com:37773"
	// 中继既不改写 Host、也不注入任何可辨识的头，所以下面所有比对都落空，
	// 子资源（旧 HTML 里 `<link crossorigin>` 会带 Origin）全被拒成 403。
	//
	// 判据两条同时成立：
	//   1) Host 是回环 —— 这一跳来自本机反代/中继（外部浏览器解析不到 localhost）；
	//   2) `Sec-Fetch-Site: same-origin` —— 浏览器自己按「请求发起页与目标同源」设的，
	//      页面里的 JS 改不了这个头（它是 forbidden header name）。
	//
	// 只靠 (1) 会放行「本机反代转发来的跨站请求」：中继把 Host 统一改成 localhost，
	// 攻击者页面发起的请求经中继进来也是 localhost，那时 Origin 才是唯一线索，
	// 而它恰恰可能缺失或被中继改写。加上 (2) 之后，跨站页面发起的请求会带
	// `cross-site`，仍然被拒；真正同源的页面（在本应用自己的文档里发子资源请求）
	// 带 `same-origin`，放行。
	//
	// `Sec-Fetch-Site` 缺失（老浏览器 / curl / 非浏览器客户端）时不启用这条豁免，
	// 回落到上面的严格比对——缺省不放行，与以前一致。
	if isLoopbackHostName(normalizeHost(r.Host)) {
		if sfs := strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")); strings.EqualFold(sfs, "same-origin") {
			return true
		}
		// WebSocket 升级**不带 `Sec-Fetch-Site`**（Chrome 只给 fetch/XHR 类请求设这组头），
		// 所以握手要单独放宽：回环 Host + `Upgrade: websocket`。
		//
		// 为什么不担心 CSRF：本应用的 socket 只在本机有监听（`tcp_listening:false`，
		// 见 /api/info），外部页面无法从浏览器解析到 `localhost` 上这个 unix socket；
		// 能带 `Host: localhost` 连进来的只有本机反代/中继。而 WS 自身的鉴权在
		// handleWS 里另有一道（?token= / Authorization），这一层只负责挡「跨站页面
		// 借浏览器打本机端口」——那条路在本机没开端口时不成立。
		if strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
			return true
		}
	}

	// **飞牛网关 / Fn Connect 的第三种实测形态**（2026-12-20 请求探针在真手机上取到）：
	//   Host=<局域网IP>   Origin="https://office.app.5ddd.com:<临时端口>"
	//   X-Trim-Userid="1000"  Upgrade="websocket"（WS 时）
	// Host 是局域网 IP、Origin 是外部域名，两者没有任何共同点；回环豁免也不适用。
	//
	// 判据只能用 `X-Trim-Userid`：它是网关**在校验登录态之后自己注入**的，
	// 请求方无法凭空提供（浏览器不会自动带这个头，页面 JS 也改不了——
	// 自定义头会触发 CORS 预检，而网关不答预检）。有它 = 这一跳确实过了网关认证。
	//
	// 为什么这不等于「谁都能伪造」：外部站点要发这个头，浏览器会先发 OPTIONS 预检，
	// 网关对预检不作正面响应，请求发不出去。同源页面里 JS 也设不了非白名单头。
	if strings.TrimSpace(r.Header.Get("X-Trim-Userid")) != "" {
		return true
	}
	return false
}

// isLoopbackHostName 判断主机名是否为回环（127/8、::1、localhost）。
func isLoopbackHostName(h string) bool {
	if h == "" {
		return false
	}
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// normalizeHost 把 Origin / Host / X-Forwarded-Host 里的主机部分规整出来：
// 去掉可选 scheme、端口、方括号、末尾点和大小写差异。
func normalizeHost(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.Contains(raw, "://") {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			raw = u.Host
		}
	}
	if h, _, err := net.SplitHostPort(raw); err == nil {
		raw = h
	} else {
		raw = strings.Trim(raw, "[]")
	}
	return strings.TrimSuffix(strings.ToLower(raw), ".")
}

// secondaryPublicSuffixes 是常见的二级公共后缀标签（co.uk / com.cn 这类）。
// 项目零依赖，没法引入 publicsuffix 表；至少要挡住「evil.co.uk 与 bank.co.uk
// 同站」这种把整个 co.uk 当注册域的误判。
var secondaryPublicSuffixes = map[string]bool{
	"ac": true, "co": true, "com": true, "edu": true, "go": true,
	"gov": true, "net": true, "ne": true, "or": true, "org": true,
}

// registrableDomain 取主机名的 eTLD+1（如 a.b.example.com → example.com）。
// IP、localhost 这类单标签主机没有注册域，返回空串——调用方只做精确匹配。
func registrableDomain(host string) string {
	host = normalizeHost(host)
	if host == "" || net.ParseIP(host) != nil {
		return ""
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return ""
	}
	last := labels[len(labels)-1]
	second := labels[len(labels)-2]
	if len(last) == 2 && secondaryPublicSuffixes[second] {
		if len(labels) < 3 {
			return ""
		}
		return strings.Join(labels[len(labels)-3:], ".")
	}
	return strings.Join(labels[len(labels)-2:], ".")
}

// debugHostAllowed 判断调试通道请求的 Host 是否仍是回环地址。
//
// 调试通道免访问密码、只绑回环：若不校验 Host，恶意网页可以借 DNS rebinding
// 把自己的域名解析到 127.0.0.1，浏览器就会认为这是同源页面，进而读 /api/info、
// /api/fs/host-read 甚至开 /ws/terminal。正常访问调试通道只会用 127.0.0.1 /
// localhost / [::1]。
func debugHostAllowed(r *http.Request) bool {
	host := strings.TrimSpace(r.Host)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else {
		// 裸 IPv6（::1）或没有端口的主机名。
		host = strings.Trim(host, "[]")
	}
	return config.IsLoopbackHost(host)
}

// isStaticAssetPath 报告请求路径是否指向构建产物目录（`assets/…`）。
//
// 这类文件（CSS / JS / 图标 / 字体）不含任何凭据，跨源取走也拿不到秘密，
// 所以不参与 Origin 同源校验。判定按「路径段 exact 匹配」而不是子串：
// `/app/ccweb/api/assets/x` 这类接口路径不能被误放行。
func isStaticAssetPath(p string) bool {
	segs := strings.Split(strings.Trim(p, "/"), "/")
	// 去掉空段（连续斜杠）。
	out := segs[:0]
	for _, s := range segs {
		if s != "" {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return false
	}
	// 形态：`[app, <名>, assets, ...]`（网关前缀）或 `[assets, ...]`（TCP 根路径）。
	// 只认紧跟在应用前缀之后的那一层，避免 `/api/assets/x` 这类接口路径被误放行。
	if out[0] == "assets" {
		return true
	}
	return len(out) >= 3 && out[0] == "app" && out[2] == "assets"
}
