// 出站代理：与面板设置里的代理共用同一份（见 internal/netproxy 的包注释）。
//
// 目前**只有 Telegram 适配器用它**（telegramHTTP）。钉钉 / 飞书 / QQ 是境内平台、
// 直连即可，别顺手把它们也接上来：用户配代理是为了让 claude / 搜索出网，把
// 国内平台的流量也塞进代理只会多一跳失败面。Telegram 不同——`api.telegram.org`
// 在国内网络下基本不可达，而它的收（getUpdates）与发（sendMessage / getFile）
// 是同一个域名，一套全局代理就够，不做逐机器人配置。
//
// **每次请求现取**（`netproxy.Func(botProxyNow())`），不缓存：代理是运行期可改的
// 设置，改了之后下一次请求就该生效（装配层在 main.go 里接 `SetProxySource`）。
package bot

import (
	"crypto/tls"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/netproxy"
)

var (
	proxyMu  sync.RWMutex
	proxyNow = func() string { return "" }
)

// SetProxySource 接上「当前代理」的取值函数（装配层调用一次）。
func SetProxySource(f func() string) {
	if f == nil {
		return
	}
	proxyMu.Lock()
	proxyNow = f
	proxyMu.Unlock()
}

func botProxyNow() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	return strings.TrimSpace(proxyNow())
}

// proxyTransport 返回一份带代理的 Transport。
//
// 四处覆盖默认值，都有理由：
//   - `Proxy` 走 netproxy（回环直连、只认 http/https，与全站同一条规则）；
//   - **强制 HTTP/1.1**：Telegram 的长轮询是一条「挂 50 秒不结束」的请求，走 HTTP/2
//     多路复用时代理一断会把这条连接上的其它请求一起打断；一条轮询一条连接，
//     断了只影响它自己。
//   - **`TLSClientConfig.NextProtos` 要显式改成 `["http/1.1"]`**：只设
//     `ForceAttemptHTTP2 = false` 是不够的——`DefaultTransport.Clone()` 会顺手把
//     `TLSClientConfig.NextProtos` 初始化成 `[h2 http/1.1]`，于是 TLS 握手仍然
//     协商成 h2，而客户端按 HTTP/1 读响应，读到的就是 h2 的 SETTINGS 帧
//     （`\x00\x00\x12\x04…`）→ `malformed HTTP response`。这个组合踩过，
//     回归：`TestProxyTransportNegotiatesHTTP1`。
//   - `ResponseHeaderTimeout` 兜「代理半死」：挂起的请求不能靠 Client.Timeout
//     （那会把正常的 50 秒长轮询也砍掉），但代理连上了不回响应头时要能醒过来。
func proxyTransport() *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.ForceAttemptHTTP2 = false
	if tr.TLSClientConfig == nil {
		tr.TLSClientConfig = &tls.Config{}
	}
	tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
	tr.ResponseHeaderTimeout = 60 * time.Second
	tr.Proxy = func(req *http.Request) (*url.URL, error) {
		return netproxy.Func(botProxyNow())(req)
	}
	return tr
}
