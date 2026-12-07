package gateway

import (
	"compress/gzip"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

// 响应体的 gzip 压缩（应用自己这一层）。
//
// **为什么需要它**：打开一条对话要整份下发转录（`GET /api/history/transcript`），
// 实测一条真实对话 6.1 MB、最大的到 17 MB；`GET /api/conversations` 428 条对话是
// 357 KB；入口 JS 是 813 KB。这些以前**全都靠前置网关代劳**——飞牛 nginx 开了
// `gzip on` 且 `gzip_types` 含 `application/json` / `application/javascript`。
//
// 但**端口访问那条通道没有前置网关**（`TCPHandler` 直接挂在 `:3141` 根路径上），
// 同一个应用走局域网点进来时这些字节是裸着过去的——那正是「重进前端白屏等很久」
// 最刺眼的一条路。所以压缩放到应用自己这一层，两条通道一视同仁。
//
// 与前置网关**不叠加**：nginx 转发的请求虽然带着 `Accept-Encoding: gzip`，但我们
// 回的响应已经带 `Content-Encoding: gzip` 时 nginx 不会二次压缩（它按上游响应
// 头判定，`gzip_proxied any` 只影响它自己压不压）。即便哪天叠上了，`compressible`
// 里「已有 Content-Encoding 就不再压」那条也会挡住我们这边。

// minCompressBytes 是启用压缩的最小体积。
//
// 小响应压不动：gzip 头尾 18 字节加块开销，几十字节的 JSON 压完更大。1024 与
// DSH webserver 的 `compressionThresholdBytes` 默认值一致，也正好是「值得一次
// 内容协商」的下界——`/api/info`（1.2 KB）贴着这条线，压不压都无所谓。
const minCompressBytes = 1024

// gzipLevel 是压缩档位。
//
// 实测（同一份 6.1 MB 转录，Go 标准库，本机）：level 1 → 2392 KB / 26 ms，
// level 6 → 2067 KB / 54 ms。差 325 KB（-13%）换 28 ms CPU，而这段 CPU 与
// 「本机读这份转录要 270 ms」是同一量级——NAS 上带宽比 CPU 贵，所以取 6。
// 再往上（level 9）只再省几 KB，不值得。
const gzipLevel = 6

// gzipPool 复用 writer：`gzip.NewWriter` 每次都分配 512 KB 的窗口缓冲。
// 转录这种几 MB 的响应无所谓，但列表 / 状态这类每秒都在打的接口会明显抖。
var gzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzipLevel)
		return w
	},
}

// compressibleTypes 是允许压缩的**媒体类型**白名单。
//
// 比对时先切掉 `; charset=utf-8` 这类参数（见 `compressibleType`），所以这里只写
// 主类型。
//
// **白名单而不是黑名单**：二进制（图片 / 字体 / zip / PDF）本身不可压，硬压是
// 白烧 CPU；而 `http.ServeContent` 那条路还带 Range 与 Content-Length 语义，
// 套一层压缩会同时破坏两者（见 `handleFsRaw` / `handleFsDownload`）。
// 名单里只放文本类：改到别的类型就自动不压，不会有人踩到 Range 那条坑。
var compressibleTypes = []string{
	"application/json",
	"application/javascript",
	"text/javascript",
	"text/css",
	"text/html",
	"image/svg+xml",
	"text/plain",
	"text/xml",
	"application/xml",
}

// acceptsGzip 判断客户端接受 gzip。
//
// 只认 `gzip` 这一个 token：浏览器与 fetch 发的都是 `gzip, deflate, br`，而我们
// 只实现 gzip。**必须排除 `q=0`**——那是明确拒绝，某些代理会因为这个 q 值缓存
// 错一份解不开的响应。
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		enc := strings.TrimSpace(part)
		if enc == "" {
			continue
		}
		name, params, _ := strings.Cut(enc, ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if q := strings.TrimSpace(params); len(q) > 2 && (q[0] == 'q' || q[0] == 'Q') && q[1] == '=' {
			if v, err := strconv.ParseFloat(strings.TrimSpace(q[2:]), 64); err == nil && v == 0 {
				return false
			}
		}
		return true
	}
	return false
}

// compressibleType 判断这次响应的内容类型在不在白名单里。
func compressibleType(h http.Header) bool {
	ct := strings.ToLower(h.Get("Content-Type"))
	if i := strings.IndexByte(ct, ';'); i >= 0 {
		ct = strings.TrimSpace(ct[:i])
	}
	for _, t := range compressibleTypes {
		if ct == t {
			return true
		}
	}
	return false
}

// gzipResponseWriter 在**第一次写之前**才决定压不压。
//
// **为什么要延迟**：判定要看 `Content-Type` 与 `Content-Length`，而它们可能在
// `WriteHeader` 之后才设、也可能早就设好——不延迟就得假设调用顺序，将来有人在
// `WriteHeader` 后面改 `Content-Type` 就静默失效。这里在 `WriteHeader` 只记下状态码，
// 等第一次 `Write`（或 handler 结束时 `Close`）按当时完整的 header 现判现写。
type gzipResponseWriter struct {
	http.ResponseWriter
	req *http.Request

	// status 是待写出的状态码（`WriteHeader` 记下来，真正写出在 commit 里）。
	status int
	// statusSet 表示 handler 已经调过 WriteHeader：`net/http` 的规矩是**只认第一次**，
	// 后面几次会被忽略（并打一条 superfluous 警告）。这里照抄同样的语义——覆盖
	// `status` 的话，一个「先 WriteHeader(200) 再 WriteHeader(500)」的 handler 会
	// 在压缩层与不压缩层上得到不同的状态码。
	statusSet bool
	// committed 表示状态行已经写出、压缩与否已经定了。
	committed bool

	// gz 非空表示这次响应正在压缩；pooled 表示它来自 gzipPool、要归还。
	gz     *gzip.Writer
	pooled bool
}

func newGzipResponseWriter(w http.ResponseWriter, r *http.Request) *gzipResponseWriter {
	return &gzipResponseWriter{ResponseWriter: w, req: r, status: http.StatusOK}
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.committed || g.statusSet {
		return
	}
	g.status = code
	g.statusSet = true
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	g.commit(len(p))
	if g.gz != nil {
		return g.gz.Write(p)
	}
	return g.ResponseWriter.Write(p)
}

// commit 落地「压 / 不压」的决定，并写出状态行。
//
// `firstChunk` 是即将写入的字节数，只用于「长度未知时估体积」这一条：太小就直接
// 放行（错误体、空列表压完更大）。`json.Encoder` 一次性写整份缓冲，所以
// `writeJSON` 的 `firstChunk` 就是整份 JSON 的长度，这条判据对它准确。
func (g *gzipResponseWriter) commit(firstChunk int) {
	if g.committed {
		return
	}
	g.committed = true
	h := g.Header()
	// 类型在白名单里就要声明 Vary——哪怕这次没压（客户端不支持 / 体积太小 / 是 HEAD），
	// 中间缓存也必须知道同一 URL 有两种表示。**放在 HEAD 判断之前**：缓存会拿
	// HEAD 的响应头去对齐 GET，漏了这一行就是「HEAD 命中缓存后 GET 回了错的一份」。
	if compressibleType(h) {
		h.Add("Vary", "Accept-Encoding")
	}
	if g.req.Method == http.MethodHead {
		// HEAD 不写体：压出来也没有接收方，别让它把 Content-Encoding 挂上去。
		g.ResponseWriter.WriteHeader(g.status)
		return
	}
	if h.Get("Content-Encoding") == "" && compressibleType(h) && acceptsGzip(g.req) && aboveThreshold(h, firstChunk) {
		gz := gzipPool.Get().(*gzip.Writer)
		gz.Reset(g.ResponseWriter)
		g.gz = gz
		g.pooled = true
		// 压缩后长度变了，交给 chunked；留着旧的 Content-Length 会让客户端读少。
		h.Del("Content-Length")
		h.Set("Content-Encoding", "gzip")
	}
	g.ResponseWriter.WriteHeader(g.status)
}

// aboveThreshold 判断这份响应是否大到值得压。
func aboveThreshold(h http.Header, firstChunk int) bool {
	if cl := h.Get("Content-Length"); cl != "" {
		if n, err := strconv.Atoi(cl); err == nil {
			return n >= minCompressBytes
		}
	}
	return firstChunk >= minCompressBytes
}

// Close 结束压缩流并归还 writer。
//
// **必须**由包装层在 handler 返回后调用：gzip 的最后一块（CRC + 长度）只有 Close
// 才写出来，漏了就是前端收到一段解不开的半截 gzip。handler 一个字节都没写时也走
// 这里——状态行总得发出去。
func (g *gzipResponseWriter) Close() {
	if !g.committed {
		g.commit(0)
	}
	if g.gz == nil {
		return
	}
	_ = g.gz.Close()
	gz := g.gz
	g.gz = nil
	if g.pooled {
		gz.Reset(io.Discard)
		gzipPool.Put(gz)
		g.pooled = false
	}
}

// Flush 让压缩流也支持分段刷新（会断言 `http.Flusher` 的 handler 不该失效）。
//
// 刷新**之前**必须先 commit：状态行还没出去时刷什么都没意义。这带来一条保守的
// 副作用——先 `Flush` 再写大块的 handler 会因为「首块 0 字节」被判成小响应而
// 不压缩。这是有意的：会分段刷新的响应本来就是流式的，缓冲等待凑够阈值反而
// 破坏它「立刻可见」的语义。目前没有任何端点依赖这条路径（MCP 的 SSE 是去上游的）。
func (g *gzipResponseWriter) Flush() {
	if !g.committed {
		g.commit(0) // 刷新之前必须先定：不然状态行还没出去，刷什么都没意义
	}
	if g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap 让 `http.ResponseController` 能穿到原始 writer（`SetWriteDeadline` 之类）。
//
// 注意：**没有**转发 `Hijack`，这是故意的——WebSocket 升级不该经过压缩层，
// 见 `withResponseCompression` 的跳过规则。只实现 `Unwrap` 不会让
// `w.(http.Hijacker)` 变真，所以那条直接断言的写法在 WS 请求上仍然是原 writer。
func (g *gzipResponseWriter) Unwrap() http.ResponseWriter { return g.ResponseWriter }

// withResponseCompression 包装一条通道的根 handler。
//
// **WS 升级请求整条跳过**：`upgradeWebSocket` 用的是直接类型断言
// `w.(http.Hijacker)`（不经过 `http.ResponseController`），包装层一挡就是 500。
// 判据取 `Upgrade: websocket` 而不是路径——是不是要升级由请求头说了算，将来加
// 别的升级端点也照样覆盖。
func withResponseCompression(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			next.ServeHTTP(w, r)
			return
		}
		g := newGzipResponseWriter(w, r)
		next.ServeHTTP(g, r)
		// **不用 defer**：handler panic 时 `net/http` 会关掉连接，而我们这时如果还把
		// gzip 收尾写出去，客户端拿到的会是一段**看起来完整**、里面却是半截 JSON 的
		// 流（错误更难查）。不写收尾 → chunked 传输中途断开，客户端明确报错。
		// 代价只是这一个 writer 不被归还池子（GC 回收，不影响正确性）。
		g.Close()
	})
}
