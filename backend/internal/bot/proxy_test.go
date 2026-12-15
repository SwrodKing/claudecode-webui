package bot

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// 回归：代理 Transport 必须真的协商成 HTTP/1.1。
//
// 只设 `ForceAttemptHTTP2 = false` 是不够的——`DefaultTransport.Clone()` 会把
// `TLSClientConfig.NextProtos` 初始化成 `[h2 http/1.1]`，于是 TLS 握手仍然协商成
// h2，而客户端按 HTTP/1 读响应，读到的就是 h2 的 SETTINGS 帧（`\x00\x00\x12\x04…`）
// → `net/http: HTTP/1.x transport connection broken: malformed HTTP response`。
//
// 这个测试起一个**支持 h2 的 TLS 服务端**（EnableHTTP2 = true）：如果客户端还
// 把 h2 放进 ALPN，服务端就会切到 h2，客户端那边立刻报 malformed response。
func TestProxyTransportNegotiatesHTTP1(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"result":[]}`))
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	tr := proxyTransport()
	tr.Proxy = nil // 直连本机的测试服务端，不走代理
	// httptest 的证书是自签的，测试里不校验。
	tr.TLSClientConfig.InsecureSkipVerify = true
	client := &http.Client{Transport: tr}

	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatalf("HTTP/1.1 请求失败（ALPN 协商成了 h2 就会是 malformed HTTP response）: %v", err)
	}
	defer resp.Body.Close()
	if resp.ProtoMajor != 1 {
		t.Fatalf("协议 = %s，期望 HTTP/1.1", resp.Proto)
	}
	// 服务端（EnableHTTP2）会挑 h2，客户端只提供 http/1.1 时它要么回 http/1.1、
	// 要么不回 ALPN（空串）——只要不是 h2 就说明我们没有把 h2 报上去。
	if resp.TLS == nil || resp.TLS.NegotiatedProtocol == "h2" {
		t.Fatalf("ALPN 协商结果 = %+v，不该是 h2", resp.TLS)
	}
}

// 顺带确认 Transport 上确实没有把 h2 留在 NextProtos 里（上一条是端到端行为，
// 这条是配置本身，失败时更直白）。
func TestProxyTransportNextProtosIsHTTP1Only(t *testing.T) {
	tr := proxyTransport()
	if tr.ForceAttemptHTTP2 {
		t.Fatal("ForceAttemptHTTP2 应当为 false")
	}
	if tr.TLSClientConfig == nil {
		t.Fatal("TLSClientConfig 不应为 nil")
	}
	np := tr.TLSClientConfig.NextProtos
	if len(np) != 1 || np[0] != "http/1.1" {
		t.Fatalf("NextProtos = %v，期望 [http/1.1]（h2 留着就会协商成 h2）", np)
	}
}
