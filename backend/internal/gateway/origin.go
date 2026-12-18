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
	return false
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
