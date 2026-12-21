package gateway

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strings"
	"time"

	"ccweb/backend/internal/webui"
)

// spaFS 返回内嵌的前端产物。抽成变量是为了让网关单测能用内存文件系统
// 覆盖 SPA 回退逻辑，而不依赖构建时是否拷过 frontend/dist。
var spaFS = webui.FS

// handleSPA 提供内嵌的前端产物，并为 index.html 注入运行时 <base href>。
//
// 为什么要注入 base：前端资源用相对路径（vite base:'./'），SPA 路由一旦是
// `/app/ccweb/session/xx` 这种多级路径，`./assets/x.js` 就会解析到
// `/app/ccweb/session/assets/x.js`。注入 <base> 后所有相对路径都以 baseurl 为基准。
//
// TCP 直连通道的 baseurl 是空串（根路径），此时不注入 <base>，相对路径原样生效。
func (s *Server) handleSPA(w http.ResponseWriter, r *http.Request) {
	root, err := spaFS()
	if err != nil {
		http.Error(w, "前端产物缺失", http.StatusInternalServerError)
		return
	}
	base := s.baseOf(r)
	p := strings.TrimPrefix(r.URL.Path, "/")
	if p == "" {
		p = "index.html"
	}
	if b, err := fs.ReadFile(root, p); err == nil {
		if p == "index.html" {
			b = rewriteBase(b, base)
			// 入口文档是唯一能拿到 `?token=` 的地方：在这里把它落成 cookie，
			// 后续子资源（<link>/<script>）才会自动带上，通过飞牛网关的鉴权。
			adoptEntryToken(w, r, base)
		}
		serveBytes(w, p, b)
		return
	}
	// 带扩展名的请求（assets/*.js、favicon.ico 等）找不到就应当 404。
	// 若这里回退到 index.html，浏览器会拿到 200 + text/html 的"JS"，
	// 拒绝按模块执行 → 整页白屏，且原因极难看出（旧缓存 index 引用了已不存在的哈希）。
	if path.Ext(p) != "" {
		http.NotFound(w, r)
		return
	}
	// **`/api/` 前缀同样不回退**：API 路径永远不是 SPA 路由。打错一个字母（或旧版
	// 前端调一个已删除的接口）时，回退成 index.html 会让前端 `apiFetch` 去
	// `res.json()` 解析一段 HTML，报「Unexpected token '<'」——既看不出是 404，
	// 也让「接口不存在」和「服务端出错」混成同一类。
	if strings.HasPrefix(p, "api/") {
		http.NotFound(w, r)
		return
	}

	// 其余（前端路由）才回退到 index.html。
	b, err := fs.ReadFile(root, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveBytes(w, "index.html", rewriteBase(b, base))
}

// tokenCookieName 是「入口 token 转 cookie」用的 Cookie 名。
//
// 飞牛网关（trim_http_cgi）把登录凭据放在入口 URL 的 `?token=` 上打开应用
// iframe。浏览器对 `<link>` / `<script>` 这类子资源**不会**继承入口文档的 query，
// 于是 CSS/JS 请求没有 token，网关回 `200 text/plain "invalid token"`，
// `<link>` 解析失败 → 前端兜底页报「静态资源加载失败（多为 404）」。
//
// 名字必须是网关认的那一个：飞牛网关按 Cookie 名 `token` 取凭据（实测
// `Cookie: token=<v>` 与 `?token=<v>` 等价，`trim_token` / `longToken` 都不认）。
// HttpOnly 且不进 localStorage，避免被 XSS 读走。
const tokenCookieName = "token"

// tokenCookieScope 返回该 cookie 的 Path。
//
// 必须收敛到应用前缀（`/app/<app>`）而不是 `/`：同一台 NAS 上还有别的应用，
// 写 `/` 会让这个应用入口的凭据跟着所有应用的请求一起发出去。
// base 为空（TCP 直连通道）时退回 `/`——那种通道没有网关前缀。
func tokenCookieScope(base string) string {
	b := strings.TrimRight(strings.TrimSpace(base), "/")
	if b == "" {
		return "/"
	}
	return b
}

// adoptEntryToken 把入口 URL 上的 token 落成 cookie（有就写，没有就什么也不做）。
//
// 为什么只在有 token 时写：子资源、API 轮询、WS 都会走 handleSPA 之外的 handler，
// 这里不覆盖也不删除既有 cookie，避免把一次「带 token 的入口访问」误伤成
// 「把用户的登录态清掉」。SameSite=Lax：飞牛桌面是 iframe 同站引用，Lax 足够，
// 同时挡住跨站发起。HttpOnly：前端从不需要读它（它只给网关看）。
func adoptEntryToken(w http.ResponseWriter, r *http.Request, base string) {
	tok := r.URL.Query().Get("token")
	if tok == "" {
		return
	}
	// 值必须能安全进 Set-Cookie：换行/分号会截断头部（响应拆分）。
	// 网关的 token 是 base64，但这里不假设来源，一律拒绝非法字符。
	if strings.ContainsAny(tok, ";\r\n\"\\,") {
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     tokenCookieName,
		Value:    tok,
		Path:     tokenCookieScope(base),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

// rewriteBase 把 index.html 里的相对资源改成带 base 前缀的绝对路径，并插入 <base>。
//
// **空 base（TCP 直连通道）也必须注入 `<base href="/">`**：资源是 `./assets/…` 这种
// 相对路径，而 SPA 路由可能不止一级（`/oauth/mcp/callback`）。没有 <base> 时浏览器
// 按**文档地址**解析相对路径，于是那个请求会去找 `/oauth/mcp/assets/index-xxx.js`，
// 全部 404、整页白屏。以前只有根路由，所以「空 base 直接返回原文」看不出问题。
func rewriteBase(body []byte, base string) []byte {
	base = strings.TrimRight(base, "/")
	href := base + "/"
	if base != "" {
		// 有前缀时把相对资源改写成绝对路径（少一次 <base> 解析，也便于排查）。
		s := string(body)
		s = strings.ReplaceAll(s, `src="./assets/`, `src="`+base+`/assets/`)
		s = strings.ReplaceAll(s, `href="./assets/`, `href="`+base+`/assets/`)
		body = []byte(s)
	}
	s := stampAssetVersion(stampServedTag(stripCrossOrigin(string(body))), assetVersion(body), base)
	tag := `<base href="` + href + `">` + entryTokenScript
	if i := strings.Index(strings.ToLower(s), "<head"); i >= 0 {
		if j := strings.Index(s[i:], ">"); j >= 0 {
			pos := i + j + 1
			return []byte(s[:pos] + tag + s[pos:])
		}
	}
	return []byte(tag + s)
}

// stripCrossOrigin 去掉产物里 `crossorigin` 属性。
//
// **为什么非去不可**：Vite 给 `type="module"` 的 script 与 stylesheet 注入
// `crossorigin`（无值时等价于 `anonymous`）。它的语义是「按 CORS 取，且
// **不带凭据**」——浏览器会以 `credentials: omit` 发请求，**故意不送 Cookie**。
//
// 本应用挂在飞牛网关下，子资源的凭据只能靠 Cookie（URL 上的 `?token=` 不会被子
// 资源继承，见 entryTokenScript 的说明）。`omit` 一开，css/js 就全是裸请求，
// 网关回 `200 text/plain "invalid token"`，`<link>` 解析失败 → 兜底页报
// 「静态资源加载失败（多为 404）」。文档本身是导航请求、带 Cookie，所以能开，
// 表现成「页面出来了，样式和脚本全没」。
//
// 去掉之后是同源普通请求，Cookie 照常发送；产物本身就在同源前缀下，
// 不跨源，无需 CORS 许可。
func stripCrossOrigin(s string) string {
	// 同时覆盖无值（`crossorigin`）、`crossorigin=""`、`crossorigin="anonymous"`：
	// 只删单词会留下 `="anonymous"` 这样的残片，HTML 解析器会把它并进上一个属性值。
	return crossOriginRe.ReplaceAllString(s, "")
}

// crossOriginRe 匹配 `crossorigin` 及其可选取值，连同前面的空白一起吃掉。
// 只认前面有空白的形式，避免误伤 `data-crossorigin` 这类属性名的一部分。
var crossOriginRe = regexp.MustCompile(`(?i)\s+crossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?`)

// assetVersion 给资源 URL 打一个随「入口 HTML 内容」变化的版本号。
//
// **为什么需要**：资源文件名带内容哈希（`index-DH4onYdH.js`），那本该让
// `immutable` 缓存天然失效——但**入口 HTML 本身**被下游缓存住时，浏览器会照着
// **旧 HTML** 去要旧名字的资源，而那些名字在服务端已经不存在（或反过来：旧
// HTML 带 `crossorigin`，新后端早已不发它）。用户的症状正是「改了没用，还是
// 老样子」。
//
// 把入口 HTML 的摘要拼进资源查询串，旧 HTML 就在**每一次**它自己的 URL 上失效：
// 只要入口变了，它引用的资源地址也跟着变，任何缓存层都无法把两者错配。
//
// 摘要取整个 HTML（含内联脚本），改动任何一处都会变；这比版本号常量可靠
// ——后者需要人记得改。
func assetVersion(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:6]) // 12 位十六进制，够避碰且不啰嗦
}

// stampAssetVersion 在每个 assets 资源 URL 后追加 `?v=<版本>`。
//
// 只改 `href`/`src` 里指向 `<base>/assets/` 的那些；`?` 已存在的用 `&` 续接
// （产物里目前没有，但别埋一个「再加一个参数就拼错」的坑）。
func stampAssetVersion(s, ver, base string) string {
	prefix := strings.TrimRight(base, "/") + "/assets/"
	if strings.TrimRight(base, "/") == "" {
		prefix = "/assets/"
	}
	for _, attr := range []string{"src", "href"} {
		old := attr + `="` + prefix
		var b strings.Builder
		rest := s
		for {
			i := strings.Index(rest, old)
			if i < 0 {
				b.WriteString(rest)
				break
			}
			b.WriteString(rest[:i])
			b.WriteString(old)
			rest = rest[i+len(old):]
			// 找到这个属性值的结尾引号，在它前面插入版本参数。
			if j := strings.IndexByte(rest, '"'); j >= 0 {
				v := rest[:j]
				sep := "?"
				if strings.Contains(v, "?") {
					sep = "&"
				}
				b.WriteString(v + sep + "v=" + ver)
				rest = rest[j:]
			}
		}
		s = b.String()
	}
	return s
}

// tokenStorageKey 是前端存访问令牌的键名（与 frontend/src/lib/runtime.ts 的
// TOKEN_KEY 必须一致）。
const tokenStorageKey = "ccweb-token"

// entryTokenScript 把入口 URL 上的 `?token=` 落进 localStorage。
//
// **为什么非它不可**：本应用自己不要令牌（`auth_required:false`），但前置的飞牛
// 网关要。前端 `apiFetch` 把令牌放在 `Authorization: Bearer` 头里——那是自定义头，
// 会触发 CORS 预检；网关不答预检，浏览器于是直接报「跨源请求被拒绝」，请求根本
// 发不出去。WS 的令牌走 query（不带自定义头、不触发预检），所以表现成「页面能开、
// 一发消息就失败」。
//
// 入口文档是唯一能拿到 `?token=` 的地点，必须在模块脚本之前写进去，
// 否则首轮 bootstrap 就已经带着空令牌打过去了。
const entryTokenScript = `<script>(function(){try{` +
	`var m=/[?&]token=([^&#]*)/.exec(location.search);` +
	`if(m&&m[1]){localStorage.setItem("` + tokenStorageKey + `",decodeURIComponent(m[1]));}` +
	`}catch(e){}})();</script>`

// cacheControlFor 返回静态资源的缓存策略。
// index.html 绝不能缓存：它在响应时才注入 <base>，且引用的资源名带内容哈希。
func cacheControlFor(name string) string {
	switch {
	case strings.HasSuffix(name, ".html"):
		// 必须 no-store：index.html 在响应时才注入 <base>，且它引用的资源名带
		// 内容哈希——一旦被浏览器或中间层存住，下次构建后旧哈希资源已不存在，
		// 页面会直接白屏。no-cache 仍允许"存下来再问我"，no-store 更彻底。
		return "no-store, must-revalidate"
	case strings.HasPrefix(path.Clean(name), "assets/"):
		return "public, max-age=31536000, immutable"
	default:
		return "public, max-age=86400"
	}
}

var contentTypes = map[string]string{
	".html":  "text/html; charset=utf-8",
	".js":    "application/javascript; charset=utf-8",
	".mjs":   "application/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".json":  "application/json; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".webp":  "image/webp",
	".ico":   "image/x-icon",
	".woff2": "font/woff2",
	".map":   "application/json; charset=utf-8",
}

func serveBytes(w http.ResponseWriter, name string, b []byte) {
	ct := "text/plain; charset=utf-8"
	if v, ok := contentTypes[path.Ext(name)]; ok {
		ct = v
	}
	w.Header().Set("Cache-Control", cacheControlFor(name))
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

// servedTag 是本次进程启动时打的时间戳，用于区分「这份 HTML 是哪次下发的」。
//
// 为什么需要：产物里的 BUILD_TAG 是构建期常量，构建没换它就永远不变，
// 于是「诊断卡显示旧构建」无法区分是缓存命中还是构建本身——实测卡了很久。
// 改成进程启动时刻之后，诊断卡那一行就直接说明这份 HTML 是谁发的。
var servedTag = "served+" + time.Now().Format("2006-01-02 15:04:05")

// stampServedTag 把 HTML 里 `var BUILD_TAG = "..."` 的值换成 servedTag。
// 找不到就原样返回，不做猜测性改写。
func stampServedTag(s string) string {
	const marker = `var BUILD_TAG = "`
	i := strings.Index(s, marker)
	if i < 0 {
		return s
	}
	start := i + len(marker)
	j := strings.Index(s[start:], `"`)
	if j < 0 {
		return s
	}
	return s[:start] + servedTag + s[start+j:]
}
