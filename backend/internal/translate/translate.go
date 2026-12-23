// Package translate 负责思考片段的外部翻译与按对话落盘缓存。
//
// 匿名路线（Bing / Google）在这里直接发请求；模型路线复用 settings 里的
// Provider 配置与 /v1/messages 请求器。缓存按对话 id 分文件落在
// CCWEB_DATA_DIR/thinking-translations 下，键含翻译服务/模型/提示词版本/语言/原文，
// 不写回 claude 转录也不改 conversations.json。
package translate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
	"ccweb/backend/internal/netproxy"
	"ccweb/backend/internal/settings"
)

// 默认端点、超时与单次翻译上限。
const (
	// MaxTextChars 是单次请求提交文本的 UTF-16 代码单元上限。
	MaxTextChars = settings.ThinkingTranslationMaxChars

	DefaultGoogleEndpoint = "https://translate.googleapis.com/translate_a/single"
	DefaultBingEndpoint   = "https://edge.microsoft.com/translate/translatetext"
	DefaultTimeout        = 10 * time.Second

	anonymousResponseLimit = 1 << 20
	maxCacheEntries        = 512
)

// Config 是翻译服务的构造参数。
type Config struct {
	// CacheDir 是落盘缓存目录；空串表示只保留进程内缓存。
	CacheDir string
	// Proxy 每次请求现读当前代理地址（「设置 → 加速」）。
	Proxy func() string
	// GoogleEndpoint / BingEndpoint 可覆盖匿名端点；空串用默认端点。
	GoogleEndpoint string
	BingEndpoint   string
	// Timeout 是单次匿名请求的整体超时；零值用 DefaultTimeout。
	Timeout time.Duration
}

type cacheEntry struct {
	Text string `json:"text"`
	At   int64  `json:"at"`
}

type cacheFile struct {
	Entries map[string]cacheEntry `json:"entries"`
}

// Service 持有匿名翻译客户端与按对话分片的落盘缓存。
type Service struct {
	cfg Config

	mu    sync.Mutex
	files map[string]map[string]cacheEntry
	// saveMu 串行化同一个缓存目录的落盘，避免并发写互相覆盖；写盘时不在 mu 内做 I/O。
	saveMu sync.Mutex
}

// New 构造翻译服务并补齐默认值。
func New(cfg Config) *Service {
	if cfg.GoogleEndpoint == "" {
		cfg.GoogleEndpoint = DefaultGoogleEndpoint
	}
	if cfg.BingEndpoint == "" {
		cfg.BingEndpoint = DefaultBingEndpoint
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = DefaultTimeout
	}
	return &Service{cfg: cfg, files: make(map[string]map[string]cacheEntry)}
}

// UTF16Length 返回字符串的 UTF-16 代码单元数，与前端 string.length 同一口径。
func UTF16Length(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// TargetLanguage 把界面语言与匿名服务映射成目标语言代码：
// 中文统一翻成简体（Google 用 zh-CN，Bing 与模型提示词用 zh-Hans）；英文用 en。
func TargetLanguage(locale, provider string) string {
	if locale == "en" {
		return "en"
	}
	if provider == "google" {
		return "zh-CN"
	}
	return "zh-Hans"
}

// TranslateAnonymous 用 Bing 或 Google 翻译一个片段；缓存命中时直接返回。
func (s *Service) TranslateAnonymous(ctx context.Context, sessionID, provider, text, target string) (string, error) {
	if text == "" {
		return "", nil
	}
	endpoint, err := s.endpointFor(provider)
	if err != nil {
		return "", err
	}
	recipe, err := json.Marshal([]string{provider + "-v1", hashParts(endpoint), "auto", target})
	if err != nil {
		return "", fmt.Errorf("translate: build recipe: %w", err)
	}
	return s.cached(ctx, sessionID, string(recipe), text, func(ctx context.Context) (string, error) {
		return s.translateAnonymous(ctx, provider, text, target)
	})
}

// TranslateModel 用配置里的模型翻译一个片段；缓存键含模型、端点指纹与提示词版本。
func (s *Service) TranslateModel(ctx context.Context, sessionID string, p settings.Provider, model, text, target string) (string, error) {
	if text == "" {
		return "", nil
	}
	recipe, err := json.Marshal([]string{
		"model-v1", p.ID, hashParts(p.ChatBaseURL()), model,
		settings.ThinkingTranslationPromptVersion, "thinking-off",
		fmt.Sprintf("%d/%d", settings.ThinkingTranslationMaxOutputTokens, settings.ThinkingTranslationRetryOutputTokens),
		"auto", target,
	})
	if err != nil {
		return "", fmt.Errorf("translate: build recipe: %w", err)
	}
	return s.cached(ctx, sessionID, string(recipe), text, func(ctx context.Context) (string, error) {
		return settings.TranslateWithModel(ctx, p, model, text, "auto", target)
	})
}

// Purge 删除一条对话的翻译缓存（对话被删除时调用）。
func (s *Service) Purge(sessionID string) {
	s.mu.Lock()
	delete(s.files, sessionID)
	s.mu.Unlock()
	path := s.cachePath(sessionID)
	if path == "" {
		return
	}
	// 缓存是派生数据；删不掉不阻挡对话删除。
	_ = os.Remove(path)
}

func (s *Service) endpointFor(provider string) (string, error) {
	switch provider {
	case "bing":
		return s.cfg.BingEndpoint, nil
	case "google":
		return s.cfg.GoogleEndpoint, nil
	default:
		return "", fmt.Errorf("translate: unsupported provider %q", provider)
	}
}

func (s *Service) cached(ctx context.Context, sessionID, recipe, text string,
	call func(context.Context) (string, error)) (string, error) {
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	key := hashParts(recipe, text)
	if cached, ok := s.lookup(sessionID, key); ok {
		return cached, nil
	}
	translated, err := call(ctx)
	if err != nil {
		return "", err
	}
	s.store(sessionID, key, translated)
	return translated, nil
}

func (s *Service) cachePath(sessionID string) string {
	if s.cfg.CacheDir == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(sessionID))
	return filepath.Join(s.cfg.CacheDir, hex.EncodeToString(sum[:16])+".json")
}

func (s *Service) entriesLocked(sessionID string) map[string]cacheEntry {
	if entries, ok := s.files[sessionID]; ok {
		return entries
	}
	entries := make(map[string]cacheEntry)
	path := s.cachePath(sessionID)
	if path != "" {
		if data, err := os.ReadFile(path); err == nil {
			var file cacheFile
			if json.Unmarshal(data, &file) == nil && file.Entries != nil {
				entries = file.Entries
			}
		}
	}
	s.files[sessionID] = entries
	return entries
}

func (s *Service) lookup(sessionID, key string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entriesLocked(sessionID)[key]
	return entry.Text, ok
}

func (s *Service) store(sessionID, key, text string) {
	s.mu.Lock()
	entries := s.entriesLocked(sessionID)
	entries[key] = cacheEntry{Text: text, At: time.Now().UnixNano()}
	for len(entries) > maxCacheEntries {
		var oldestKey string
		var oldestAt int64
		for k, entry := range entries {
			if oldestKey == "" || entry.At < oldestAt {
				oldestKey, oldestAt = k, entry.At
			}
		}
		if oldestKey == "" {
			break
		}
		delete(entries, oldestKey)
	}
	s.mu.Unlock()
	s.persist(sessionID)
}

func (s *Service) persist(sessionID string) {
	path := s.cachePath(sessionID)
	if path == "" {
		return
	}
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.Lock()
	source := s.files[sessionID]
	snapshot := make(map[string]cacheEntry, len(source))
	for k, v := range source {
		snapshot[k] = v
	}
	s.mu.Unlock()
	_ = atomicfile.WriteJSON(path, cacheFile{Entries: snapshot}, atomicfile.Options{
		Perm:       0o600,
		MkdirPerm:  0o700,
		BestEffort: true,
		Prefix:     ".thinking-translate-",
	})
}

func (s *Service) client() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	proxy := ""
	if s.cfg.Proxy != nil {
		proxy = s.cfg.Proxy()
	}
	tr.Proxy = netproxy.Func(proxy)
	return &http.Client{
		Timeout:   s.cfg.Timeout,
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// 不跟随重定向：避免匿名端点或代理把我们导向别处。
			return http.ErrUseLastResponse
		},
	}
}

func hashParts(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		_, _ = h.Write([]byte(part))
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}
