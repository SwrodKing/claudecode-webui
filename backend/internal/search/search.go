// Package search 是 DeepSeek Search / Fetch API 的客户端。
//
// 接口形状与 DSH 的 deepseek-search-api / deepseek-fetch-api 一致（一次请求，
// 不经过模型回合）：
//
//	POST {base}/search  {"query": "...", "count": 10, "need_content": false}
//	  → {"results": [{"title","url","snippet","summary","date"}]}
//	POST {base}/fetch   {"url": "https://..."}
//	  → {"content": "<页面 Markdown>", "title", "url", "content_length",
//	     "content_type", "status_code", "truncated"}（抓不到内容时 API 回错误状态）
//
// **`/fetch` 回的是 JSON 信封、不是裸 Markdown**（实测 2026-12 / 自建网关）：
// 109 条真实结果里 109 条都是这个对象（`content` 是正文、`title`/`url` 是元数据）。
// 早先注释写的「text/plain 页面 Markdown」只对直连那一路成立，DeepSeek 那一路
// **必须解出 `content`**——以前 `Fetch` 把整个响应体原样返回，模型与卡片拿到的就是
// 一整串 `{"content":"…"}` JSON（卡片把 `\"state\"` 当正文读，读不出来）。
// 老网关 / 别家兼容端点真的回裸 Markdown 时也要认（不是 JSON 就原样返回）。
//
// base 默认是 DeepSeek 官方的 https://api.deepseek.com/v1/tools，可指向自建网关
// （路径前缀要带全，不含 /search、/fetch）。认证用 Authorization: Bearer <key>，
// 与对话用的密钥分开——搜索能力单独计费，不能默认套用对话密钥。
//
// 本包只做 HTTP 客户端，不认识 MCP，也不读设置（由调用方传 base/key 进来）。
package search

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/netproxy"
)

// DefaultBaseURL 是 DeepSeek 官方 Search / Fetch API 的基地址。
const DefaultBaseURL = "https://api.deepseek.com/v1/tools"

// DefaultCount / MinCount / MaxCount 与 API 的限制一致（1..50）。
const (
	DefaultCount = 10
	MinCount     = 1
	MaxCount     = 50
)

// 单次请求的预算：搜索是同步调用，等待过久只会让主对话干等。
const timeout = 20 * time.Second

// 响应体上限：正常结果几十 KB，防的是被网关换成一个巨型页面。
const maxBody = 4 << 20

var (
	// ErrNoKey 表示没有配置搜索密钥。
	ErrNoKey = errors.New("search: 未配置搜索密钥")
	// ErrBadBase 表示基地址不是 http(s)。
	ErrBadBase = errors.New("search: 基地址必须是 http(s)")
)

// Result 是一条搜索结果。
type Result struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet,omitempty"`
	Summary string `json:"summary,omitempty"`
	Date    string `json:"date,omitempty"`
	// Site 是「这条结果来自哪个站点」的显示域名，只有免费引擎会填。
	//
	// 需要它的原因：Bing 新版 SERP 的结果链接是 `bing.com/ck/a?!&&p=…` 的
	// opaque 跳转（实测不再带 `u=a1` 参数，解不出真实地址），所有结果的
	// URL 前缀完全一样。没有域名，模型判断不了来源、也无法按站点去重；
	// 而 `<cite>` 里有 Bing 自己显示的域名，抓出来就是这一条信息。
	Site string `json:"site,omitempty"`
}

// Usage 是响应里可能带的 token 用量（OpenAI 风格的字段）。
//
// 官方 Search / Fetch API 按成功请求计费、不按 token 计费，通常不返回它；自建
// 中转可能带，也可能不带。这里只做尽力解析：有就交给用量统计，没有就不显示，
// 不因为缺它报错。
type Usage struct {
	InputTokens      int64 `json:"input_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
	PromptTokens     int64 `json:"prompt_tokens"`
	CompletionTokens int64 `json:"completion_tokens"`
}

// Normalized 把两种常见命名（input/output 与 prompt/completion）折成统一三项，
// 缺 total 时用输入 + 输出补上。
func (u *Usage) Normalized() (in, out, total int64) {
	if u == nil {
		return 0, 0, 0
	}
	in, out, total = u.InputTokens, u.OutputTokens, u.TotalTokens
	if in == 0 {
		in = u.PromptTokens
	}
	if out == 0 {
		out = u.CompletionTokens
	}
	if total == 0 && (in > 0 || out > 0) {
		total = in + out
	}
	return in, out, total
}

// SearchResponse 是 /search 的返回（只取用得到的字段）。
type SearchResponse struct {
	Results []Result `json:"results"`
	Usage   *Usage   `json:"usage,omitempty"`
}

// SearchOutcome 是一次搜索的结果与（可选的）上游 usage。
type SearchOutcome struct {
	Results []Result
	Usage   *Usage
}

var (
	proxyMu  sync.RWMutex
	proxyNow = func() string { return "" }
)

// SetProxySource 接上「当前代理」的取值函数。
//
// 搜索是面板/内置 MCP 服务自己发出的出站请求，不会自动继承设置里的代理
// （Go 的 http.ProxyFromEnvironment 只读进程启动时的环境变量）。
func SetProxySource(f func() string) {
	if f == nil {
		return
	}
	proxyMu.Lock()
	proxyNow = f
	proxyMu.Unlock()
}

func currentProxy() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	return proxyNow()
}

// sharedClient 复用一份 Transport：每次请求新建 Transport 且 IdleConnTimeout=0
// 时，空闲连接被无引用的 Transport 一直持有到对端关闭，长期运行累积 FD。
var sharedClient = &http.Client{
	Timeout: timeout,
	Transport: &http.Transport{
		Proxy: func(req *http.Request) (*url.URL, error) {
			return netproxy.Func(currentProxy())(req)
		},
		IdleConnTimeout:     90 * time.Second,
		MaxIdleConnsPerHost: 2,
	},
}

func client() *http.Client { return sharedClient }

// NormalizeBase 校验并规范化基地址（去掉尾部斜杠）。
func NormalizeBase(raw string) (string, error) {
	b := strings.TrimSpace(raw)
	if b == "" {
		b = DefaultBaseURL
	}
	u, err := url.Parse(b)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", ErrBadBase
	}
	return strings.TrimRight(b, "/"), nil
}

// ClampCount 把结果数夹到 API 允许的范围。
func ClampCount(n int) int {
	if n <= 0 {
		return DefaultCount
	}
	if n < MinCount {
		return MinCount
	}
	if n > MaxCount {
		return MaxCount
	}
	return n
}

// Search 执行一次搜索。
func Search(ctx context.Context, base, key, query string, count int) ([]Result, error) {
	out, err := SearchDetailed(ctx, base, key, query, count)
	return out.Results, err
}

// SearchDetailed 执行一次搜索，并把响应里可能带的 usage 一并返回。
func SearchDetailed(ctx context.Context, base, key, query string, count int) (SearchOutcome, error) {
	var out SearchOutcome
	norm, err := NormalizeBase(base)
	if err != nil {
		return out, err
	}
	if strings.TrimSpace(key) == "" {
		return out, ErrNoKey
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return out, errors.New("search: 查询不能为空")
	}
	body, _ := json.Marshal(map[string]any{
		"query": q,
		"count": ClampCount(count),
		// 不要正文：正文由 web_fetch 按需取，一次搜索塞满页面会把上下文烧光。
		"need_content": false,
	})
	var resp SearchResponse
	if err := postJSON(ctx, norm+"/search", key, body, &resp); err != nil {
		return out, err
	}
	out.Results = resp.Results
	out.Usage = resp.Usage
	return out, nil
}

// Fetch 抓取一个页面，返回 Markdown 正文。
//
// **DeepSeek 的 `/fetch` 回的是 JSON 信封**（见文件头）：`{"content":"…","title":…,"url":…}`，
// 必须解出 `content` 才是正文。以前这里直接 `return string(b)`，整串 JSON 就到了模型
// 与卡片上（实测转录里 115 条抓取结果有 115 条是这样的 JSON，正文读不出来）。
// 兼容两种响应：解 JSON 成功且 `content` 非空 → 用 `content`；否则当裸 Markdown 原样返回
// （老网关 / 别家兼容端点）。
//
// `truncated` 为 true 时补一句说明（与直连那一路的「已截断」同一口径）。
func Fetch(ctx context.Context, base, key, target string) (string, error) {
	md, _, err := FetchDetailed(ctx, base, key, target)
	return md, err
}

// FetchDetailed 抓取一个页面，并把响应信封里可能带的 usage 一并返回。
func FetchDetailed(ctx context.Context, base, key, target string) (string, *Usage, error) {
	norm, err := NormalizeBase(base)
	if err != nil {
		return "", nil, err
	}
	if strings.TrimSpace(key) == "" {
		return "", nil, ErrNoKey
	}
	t := strings.TrimSpace(target)
	if t == "" {
		return "", nil, errors.New("search: url 不能为空")
	}
	if !strings.HasPrefix(t, "http://") && !strings.HasPrefix(t, "https://") {
		return "", nil, errors.New("search: url 必须是 http(s)")
	}
	body, _ := json.Marshal(map[string]string{"url": t})
	resp, err := do(ctx, norm+"/fetch", key, body)
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", nil, statusError(resp)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if err != nil {
		return "", nil, fmt.Errorf("search: 读取抓取结果: %w", err)
	}
	md, usage := unwrapFetchUsage(string(b))
	return md, usage, nil
}

// fetchEnvelope 是 DeepSeek `/fetch` 的 JSON 信封（只取用得到的字段）。
type fetchEnvelope struct {
	Content   string `json:"content"`
	Title     string `json:"title"`
	URL       string `json:"url"`
	Truncated bool   `json:"truncated"`
	Usage     *Usage `json:"usage,omitempty"`
}

// unwrapFetch 把 `/fetch` 的响应体还原成正文。
//
// 响应是 JSON 信封时解出 `content`（末尾带一句截断说明，与直连那一路一致）；
// 不是 JSON（裸 Markdown）时原样返回。**不能因为 JSON 解析失败就丢掉内容**：
// 老网关 / 别家端点的响应本来就可能是 Markdown 正文，按 `{"content"` 开头猜错
// 就会把整段正文当作错误丢掉。
func unwrapFetch(raw string) string {
	md, _ := unwrapFetchUsage(raw)
	return md
}

// unwrapFetchUsage 在还原正文的同时把信封里的 usage 带出来（没有就是 nil）。
func unwrapFetchUsage(raw string) (string, *Usage) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") {
		return raw, nil
	}
	var env fetchEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		return raw, nil
	}
	if env.Content == "" {
		// 空 content 的 JSON（比如 `{}`）没有可还原的正文：原样返回，让调用方看到。
		return raw, nil
	}
	if env.Truncated {
		return env.Content + "\n\n…（上游已截断，原页面更长）", env.Usage
	}
	return env.Content, env.Usage
}

func postJSON(ctx context.Context, endpoint, key string, body []byte, out any) error {
	resp, err := do(ctx, endpoint, key, body)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return statusError(resp)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if err != nil {
		return fmt.Errorf("search: 读取响应: %w", err)
	}
	if err := json.Unmarshal(b, out); err != nil {
		return fmt.Errorf("search: 解析响应: %w（前 200 字节：%s）", err, snippet(b, 200))
	}
	return nil
}

func do(ctx context.Context, endpoint, key string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("search: 构造请求: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/markdown, text/plain")
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(key))
	resp, err := client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("search: 请求 %s: %w", endpoint, err)
	}
	return resp, nil
}

// statusError 把非 2xx 变成带响应片段的错误：401/403 与「路径不存在」要能区分。
func statusError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	msg := strings.TrimSpace(string(b))
	if msg == "" {
		msg = http.StatusText(resp.StatusCode)
	}
	return fmt.Errorf("search: HTTP %d: %s", resp.StatusCode, snippet([]byte(msg), 500))
}

func snippet(b []byte, n int) string {
	r := []rune(string(b))
	if len(r) > n {
		return string(r[:n]) + "…"
	}
	return string(r)
}
