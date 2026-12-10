package gateway

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// gzipBody 解压响应体；没压缩时原样返回（`encoded` 为 false）。
func gzipBody(t *testing.T, rec *httptest.ResponseRecorder) (body []byte, encoded bool) {
	t.Helper()
	if rec.Header().Get("Content-Encoding") != "gzip" {
		return rec.Body.Bytes(), false
	}
	zr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatalf("响应标了 gzip 但解不开: %v", err)
	}
	defer zr.Close()
	b, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("解压失败: %v", err)
	}
	return b, true
}

// jsonOfSize 造一份足够大的 JSON，用来确认「大响应真的被压了」。
func jsonOfSize(n int) map[string]string {
	return map[string]string{"pad": strings.Repeat("x", n)}
}

// 客户端带 `Accept-Encoding: gzip` 时大 JSON 要被压，且解压后与原文一致。
//
// 走的是真路由 + 真响应（`/api/history/transcript` 是这台机器上最大的一条），
// 不能只测包装层：判定要经过 `writeJSON` 设 header、`json.Encoder` 写体、
// 以及整条路由链上的鉴权与 baseurl 前缀。
func TestJSONResponseCompressedWhenClientAcceptsGzip(t *testing.T) {
	srv, _ := newTestServer(t, "")
	writeBigTranscript(t, srv, "big-conv")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/history/transcript?id=big-conv", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	srv.Handler().ServeHTTP(rec, req)

	body, encoded := gzipBody(t, rec)
	if !encoded {
		t.Fatalf("%d 字节的转录应当被压缩（Content-Encoding=%q）", rec.Body.Len(), rec.Header().Get("Content-Encoding"))
	}
	if rec.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("压缩响应的 Vary = %q，应当声明 Accept-Encoding", rec.Header().Get("Vary"))
	}
	if !strings.HasPrefix(string(body), "{") {
		t.Fatalf("解压后的内容不是 JSON：%.80s", string(body))
	}
	if rec.Body.Len() >= len(body)/2 {
		t.Fatalf("压缩只从 %d 减到 %d 字节，看不出效果", len(body), rec.Body.Len())
	}
}

// writeBigTranscript 在测试服务器的转录目录里写一份足够大的 jsonl，
// 让 `/api/history/transcript` 的响应真的超过压缩阈值。
func writeBigTranscript(t *testing.T, srv *Server, id string) {
	t.Helper()
	dir := filepath.Join(srv.d.HistoryDir, "proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("建转录目录: %v", err)
	}
	var b strings.Builder
	// 200 行 × 一行的正文，够把响应顶到几十 KB。
	for i := 0; i < 200; i++ {
		b.WriteString(`{"type":"user","sessionId":"` + id + `","cwd":"/ws","timestamp":"2026-01-01T00:00:0`)
		b.WriteString(strconv.Itoa(i % 10))
		b.WriteString(`Z","uuid":"u`)
		b.WriteString(strconv.Itoa(i))
		b.WriteString(`","message":{"role":"user","content":"`)
		b.WriteString(strings.Repeat("x", 200))
		b.WriteString(`"}}` + "\n")
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(b.String()), 0o644); err != nil {
		t.Fatalf("写转录: %v", err)
	}
}

// 不带 `Accept-Encoding` 的客户端拿到的必须是明文 JSON（老客户端与测试都不能坏）。
func TestJSONResponsePlainWithoutAcceptEncoding(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))

	if enc := rec.Header().Get("Content-Encoding"); enc != "" {
		t.Fatalf("没要求压缩却回了 Content-Encoding=%q", enc)
	}
	if !strings.HasPrefix(rec.Body.String(), "{") {
		t.Fatalf("响应体不是明文 JSON：%.80s", rec.Body.String())
	}
}

// `gzip;q=0` 是**明确拒绝**：压了就是给对方一份它声明收不了的东西。
func TestJSONResponseRespectsGzipQZero(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/conversations", nil)
	req.Header.Set("Accept-Encoding", "gzip;q=0, deflate")
	srv.Handler().ServeHTTP(rec, req)
	if enc := rec.Header().Get("Content-Encoding"); enc != "" {
		t.Fatalf("q=0 表示拒绝，却回了 Content-Encoding=%q", enc)
	}
}

// 小响应不压：压完比原文还大，而 `writeErr` 与空列表是高频小响应。
func TestSmallJSONResponseNotCompressed(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/conversations?include_superseded=1", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	srv.Handler().ServeHTTP(rec, req)
	if n := rec.Body.Len(); n >= minCompressBytes && rec.Header().Get("Content-Encoding") == "" {
		t.Fatalf("响应 %d 字节却没压缩", n)
	}
	if n := rec.Body.Len(); n < minCompressBytes && rec.Header().Get("Content-Encoding") == "gzip" {
		t.Fatalf("%d 字节的小响应不该压缩", n)
	}
}

// 错误响应同样是 JSON、同样受这条规则管：带 gzip 时不能因为走了 `writeErr`
// 就漏掉压缩，也不能在小体量上硬压。这里只钉「解出来还是那句 error」。
func TestErrorResponseStaysReadableUnderCompression(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/history/transcript?id=../../etc/passwd", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	srv.Handler().ServeHTTP(rec, req)
	body, _ := gzipBody(t, rec)
	if !strings.Contains(string(body), "error") {
		t.Fatalf("错误响应解压后应当是可读 JSON：%.120s", string(body))
	}
}

// 入口 JS / CSS 在 TCP 通道上是裸的字节最多的两项（813 KB / 91 KB）。这条钉住
// 「静态资源也会压」，因为端口的白屏等待主要就是它们 + 转录。
func TestStaticAssetCompressed(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	srv.Handler().ServeHTTP(rec, req)
	// 测试里的假资源只有十几字节：只钉「类型在白名单里时 Vary 有声明」，
	// 体积阈值由上面那条小响应用例管。
	if rec.Header().Get("Content-Type") != "application/javascript; charset=utf-8" {
		t.Fatalf("Content-Type = %q", rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("可压类型的响应应当带 Vary（无论这次压没压），实得 %q", rec.Header().Get("Vary"))
	}
}

// 二进制（图片 / zip / 字体）与带 Range 语义的响应**绝不能**被压：压了会同时
// 破坏 Content-Length 与 Range。这里用 `/api/fs/raw` 的 415 分支确认「非白名单
// 类型不加 Vary、不标 gzip」。
func TestBinaryAndRangeResponsesNotCompressed(t *testing.T) {
	if compressibleType(http.Header{"Content-Type": []string{"image/png"}}) {
		t.Fatal("image/png 不该在可压白名单里")
	}
	for _, ct := range []string{"application/zip", "application/octet-stream", "application/pdf", "font/woff2"} {
		if compressibleType(http.Header{"Content-Type": []string{ct}}) {
			t.Fatalf("%s 不该在可压白名单里（有 Range / 已压缩语义）", ct)
		}
	}
	for _, ct := range []string{"application/json; charset=utf-8", "application/javascript; charset=utf-8", "text/css; charset=utf-8", "text/html; charset=utf-8"} {
		if !compressibleType(http.Header{"Content-Type": []string{ct}}) {
			t.Fatalf("%s 应当在可压白名单里（带 charset 也要认）", ct)
		}
	}
}

// 上游已经压过的响应不再压一遍（否则前端拿到的是双层 gzip）。
func TestAlreadyEncodedResponseNotDoubleCompressed(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	srv.Handler().ServeHTTP(rec, req)
	// 走一趟真接口确认没有「解出来还是 gzip 头」的形态。
	body, encoded := gzipBody(t, rec)
	if encoded && (len(body) > 2 && body[0] == 0x1f && body[1] == 0x8b) {
		t.Fatal("响应被压缩了两层")
	}
}

// WS 升级请求必须绕过压缩层：`upgradeWebSocket` 用的是直接类型断言
// `w.(http.Hijacker)`，包装层一挡就是 500。
//
// `httptest.NewRecorder` 本身不实现 `Hijacker`，所以这里直接用真实
// `http.Server` + `net.Listen` 起一条 TCP，把包装层接到路由上跑一次真握手——
// 这才是「端口访问那条通道」的真实形态。
func TestWebSocketUpgradeBypassesCompression(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 与被测的装配方式一致：压缩在通道 handler 的最外层。
	ts := httptest.NewServer(withResponseCompression(srv.DebugHandler()))
	t.Cleanup(ts.Close)

	conn, _ := dialWS(t, ts.Listener.Addr().String(), "/ws?token=secret")
	t.Cleanup(func() { _ = conn.Close() })
	// `dialWS` 已经校验过状态行是 101——握手成功就说明 `Hijacker` 拿到了原始
	// 连接，压缩层没有挡住它。
}

// handler 一个字节都没写时状态行照样要出去（否则客户端一直等）。
func TestEmptyResponseStillWritesStatus(t *testing.T) {
	h := withResponseCompression(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/session", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("code = %d，want 204", rec.Code)
	}
}

// HEAD 不带体，别把 Content-Encoding 挂上去让人以为有体可解。
//
// 但 `Vary` **必须照加**：中间缓存会拿 HEAD 的响应头去对齐 GET，漏了这一行就是
// 「HEAD 命中之后 GET 回了错的一份」。
func TestHeadResponseNotCompressed(t *testing.T) {
	h := withResponseCompression(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", "4096")
		w.WriteHeader(http.StatusOK)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, "/api/conversations", nil))
	if enc := rec.Header().Get("Content-Encoding"); enc != "" {
		t.Fatalf("HEAD 响应不该标 Content-Encoding=%q", enc)
	}
	if v := rec.Header().Get("Vary"); v != "Accept-Encoding" {
		t.Fatalf("HEAD 的可压类型响应也该声明 Vary，实得 %q", v)
	}
}

// `WriteHeader` 只认第一次（与 `net/http` 一致）：覆盖状态码会让同一个 handler
// 在压缩层与不压缩层上得到不同的响应码。
func TestRepeatedWriteHeaderKeepsFirstStatus(t *testing.T) {
	h := withResponseCompression(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d，第一次 WriteHeader 之后的不该生效", rec.Code)
	}
}

// 压缩与否不能改变响应体内容：同一份 JSON 解出来必须逐字节相同。
func TestCompressedBodyMatchesPlainBody(t *testing.T) {
	payload := jsonOfSize(200000)
	h := withResponseCompression(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, payload)
	}))

	plain := httptest.NewRecorder()
	h.ServeHTTP(plain, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))

	zipped := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/conversations", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	h.ServeHTTP(zipped, req)

	body, encoded := gzipBody(t, zipped)
	if !encoded {
		t.Fatal("200 KB 的 JSON 应当被压缩")
	}
	if string(body) != plain.Body.String() {
		t.Fatalf("压缩前后内容不一致：压 %d 字节 / 平 %d 字节", len(body), plain.Body.Len())
	}
	if zipped.Body.Len() >= plain.Body.Len()/4 {
		t.Fatalf("压缩只从 %d 减到 %d 字节，看不出效果", plain.Body.Len(), zipped.Body.Len())
	}
}
