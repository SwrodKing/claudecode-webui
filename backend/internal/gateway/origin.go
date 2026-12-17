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
	allowed := []string{r.Host}
	if xfh := r.Header.Get("X-Forwarded-Host"); xfh != "" {
		for _, part := range strings.Split(xfh, ",") {
			if h := strings.TrimSpace(part); h != "" {
				allowed = append(allowed, h)
			}
		}
	}
	for _, h := range allowed {
		if h != "" && strings.EqualFold(u.Host, h) {
			return true
		}
	}
	return false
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
