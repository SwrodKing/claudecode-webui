// Package sessionsearch 在当前工作区的 Claude 转录里做只读搜索与上下文读取。
//
// 它只服务内置增强 MCP 的 session_search / session_read：
//   - 只搜主转录（projectsDir/<project>/<id>.jsonl），不碰 subagents；
//   - 工作区按规范化后的 cwd 严格相等判断，默认排除当前对话与 /clear 墓碑；
//   - 语义文本由 history 的过滤口径提取后落到 CCWEB_DATA_DIR/session-search/ 的
//     会话侧缓存（mtime+size+inode+ctime 身份校验），原始 jsonl 不重复解析；
//   - 匹配用大小写不敏感的字面子串（空白分隔的多个词按 AND），兼容中文。
package sessionsearch

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/history"
)

const (
	DefaultLimit         = 5
	MaxLimit             = 10
	maxMatchesPerSession = 2
	snippetRunes         = 220
	readDefaultLimit     = 6
	readMaxLimit         = 20
	readMessageRunes     = 3000
)

type Options struct {
	ProjectsDir   string
	CacheDir      string
	Workspace     string
	ExcludeIDs    []string
	Conversations *conversation.Store
}

type Searcher struct {
	opts      Options
	workspace string
	exclude   map[string]bool
}

type Match struct {
	Line    int
	Role    string
	Time    time.Time
	Snippet string
}

type SessionHit struct {
	ID        string
	Title     string
	Cwd       string
	UpdatedAt time.Time
	Matches   []Match
}

type SearchResult struct {
	Sessions []SessionHit
	Capped   bool
}

type ReadMessage struct {
	Line      int
	Role      string
	Time      time.Time
	Text      string
	Truncated bool
}

type ReadResult struct {
	SessionID string
	Title     string
	Messages  []ReadMessage
}

type transcriptFile struct {
	id   string
	path string
}

func New(opts Options) (*Searcher, error) {
	if strings.TrimSpace(opts.ProjectsDir) == "" {
		return nil, errors.New("无法确定会话转录目录")
	}
	ws := canonicalPath(opts.Workspace)
	if ws == "" {
		return nil, errors.New("无法确定当前工作区路径（缺少 CCWEB_SESSION_CWD）")
	}
	exclude := make(map[string]bool, len(opts.ExcludeIDs))
	for _, id := range opts.ExcludeIDs {
		if id = strings.TrimSpace(id); id != "" {
			exclude[id] = true
		}
	}
	return &Searcher{opts: opts, workspace: ws, exclude: exclude}, nil
}

func (s *Searcher) Search(query, sessionID string, limit int) (SearchResult, error) {
	terms, err := parseQuery(query)
	if err != nil {
		return SearchResult{}, err
	}
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		limit = MaxLimit
	}
	sessionID = strings.TrimSpace(sessionID)
	if sessionID != "" {
		return s.searchOne(sessionID, terms, limit)
	}

	files, err := s.listTranscripts()
	if err != nil {
		return SearchResult{}, fmt.Errorf("读取会话转录目录失败: %w", err)
	}
	var all []sessionScore
	for _, tf := range files {
		if s.hiddenForSearch(tf.id) {
			continue
		}
		meta, docs, ok := s.loadSession(tf, true)
		if !ok || !s.inWorkspace(meta.Cwd) {
			continue
		}
		matches, score, matchedCount := matchDocs(docs, terms, maxMatchesPerSession)
		if len(matches) == 0 {
			continue
		}
		all = append(all, sessionScore{
			hit: SessionHit{
				ID:        tf.id,
				Title:     s.title(meta),
				Cwd:       meta.Cwd,
				UpdatedAt: metaTime(meta, matches),
				Matches:   matches,
			},
			score:     score,
			truncated: matchedCount > len(matches),
			sessionID: tf.id,
			updatedAt: metaTime(meta, matches),
		})
	}
	sort.SliceStable(all, func(i, j int) bool {
		if all[i].score != all[j].score {
			return all[i].score > all[j].score
		}
		if !all[i].updatedAt.Equal(all[j].updatedAt) {
			return all[i].updatedAt.After(all[j].updatedAt)
		}
		return all[i].sessionID < all[j].sessionID
	})
	res := SearchResult{Capped: len(all) > limit}
	if len(all) > limit {
		all = all[:limit]
	}
	for _, item := range all {
		if item.truncated {
			res.Capped = true
		}
		res.Sessions = append(res.Sessions, item.hit)
	}
	return res, nil
}

func (s *Searcher) searchOne(sessionID string, terms []string, limit int) (SearchResult, error) {
	if !validSessionID(sessionID) {
		return SearchResult{}, errors.New("session_id 不是合法会话 id")
	}
	if s.hiddenForSearch(sessionID) {
		return SearchResult{}, errors.New("这条会话不可搜索（当前对话、已删除或已被 /clear 取代）")
	}
	files, err := s.listTranscripts()
	if err != nil {
		return SearchResult{}, fmt.Errorf("读取会话转录目录失败: %w", err)
	}
	var tf *transcriptFile
	for i := range files {
		if files[i].id == sessionID {
			tf = &files[i]
			break
		}
	}
	if tf == nil {
		return SearchResult{}, errors.New("找不到该会话的转录")
	}
	meta, docs, ok := s.loadSession(*tf, false)
	if !ok {
		return SearchResult{}, errors.New("读取该会话转录失败")
	}
	if !s.inWorkspace(meta.Cwd) {
		return SearchResult{}, errors.New("只能搜索当前工作区内的历史会话")
	}
	matches, _, matchedCount := matchDocs(docs, terms, limit)
	if len(matches) == 0 {
		return SearchResult{}, nil
	}
	return SearchResult{
		Sessions: []SessionHit{{
			ID:        sessionID,
			Title:     s.title(meta),
			Cwd:       meta.Cwd,
			UpdatedAt: metaTime(meta, matches),
			Matches:   matches,
		}},
		Capped: matchedCount > len(matches),
	}, nil
}

func (s *Searcher) Read(sessionID string, line int, hasLine bool, limit int) (ReadResult, error) {
	sessionID = strings.TrimSpace(sessionID)
	if !validSessionID(sessionID) {
		return ReadResult{}, errors.New("session_id 不是合法会话 id")
	}
	if s.unavailable(sessionID) {
		return ReadResult{}, errors.New("这条会话已被删除或已被 /clear 取代")
	}
	if limit <= 0 {
		limit = readDefaultLimit
	}
	if limit > readMaxLimit {
		limit = readMaxLimit
	}
	path, err := history.TranscriptPath(s.opts.ProjectsDir, sessionID)
	if err != nil {
		return ReadResult{}, errors.New("找不到该会话的转录")
	}
	meta, docs, ok := s.loadSession(transcriptFile{id: sessionID, path: path}, false)
	if !ok {
		return ReadResult{}, errors.New("读取该会话转录失败")
	}
	if !s.inWorkspace(meta.Cwd) {
		return ReadResult{}, errors.New("只能读取当前工作区内的历史会话")
	}
	res := ReadResult{SessionID: sessionID, Title: s.title(meta)}
	if len(docs) == 0 {
		return res, nil
	}
	idx := len(docs) - 1
	if hasLine && line > 0 {
		idx = nearestDocIndex(docs, line)
	}
	start := idx - limit/2
	if start < 0 {
		start = 0
	}
	end := start + limit
	if end > len(docs) {
		end = len(docs)
		start = end - limit
		if start < 0 {
			start = 0
		}
	}
	for _, d := range docs[start:end] {
		text, truncated := clipReadText(d.Text)
		res.Messages = append(res.Messages, ReadMessage{
			Line:      d.Line,
			Role:      d.Role,
			Time:      d.Time,
			Text:      text,
			Truncated: truncated,
		})
	}
	return res, nil
}

func (s *Searcher) listTranscripts() ([]transcriptFile, error) {
	projects, err := os.ReadDir(s.opts.ProjectsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []transcriptFile
	for _, project := range projects {
		if !project.IsDir() {
			continue
		}
		dir := filepath.Join(s.opts.ProjectsDir, project.Name())
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
				continue
			}
			id := strings.TrimSuffix(e.Name(), ".jsonl")
			if !validSessionID(id) {
				continue
			}
			info, err := e.Info()
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			out = append(out, transcriptFile{id: id, path: filepath.Join(dir, e.Name())})
		}
	}
	return out, nil
}

// loadSession 返回某份转录的缓存元数据与提取后的文档：缓存命中直接读，
// 过期或缺失时重新提取并写回 sidecar。
func (s *Searcher) loadSession(tf transcriptFile, prefilter bool) (cacheMeta, []cacheDoc, bool) {
	abs, err := filepath.Abs(tf.path)
	if err != nil {
		abs = tf.path
	}
	info, err := os.Stat(abs)
	if err != nil || !info.Mode().IsRegular() {
		return cacheMeta{}, nil, false
	}
	inode, ctime := fileIdentity(info)
	var cachePath string
	if s.opts.CacheDir != "" {
		cachePath = cachePathFor(s.opts.CacheDir, abs)
		if meta, docs, ok := readCache(cachePath); ok &&
			meta.matches(abs, info.ModTime(), info.Size(), inode, ctime) {
			return meta, docs, true
		}
	}
	if prefilter {
		if rec, ok := s.record(tf.id); ok {
			if strings.TrimSpace(rec.Cwd) != "" && !s.inWorkspace(rec.Cwd) {
				return cacheMeta{}, nil, false
			}
		} else if cwd := peekCwd(abs); cwd != "" && !s.inWorkspace(cwd) {
			return cacheMeta{}, nil, false
		}
	}
	meta, docs, err := extractTranscript(abs, tf.id)
	if err != nil {
		return cacheMeta{}, nil, false
	}
	meta.Path = abs
	meta.ModTimeNano = info.ModTime().UnixNano()
	meta.Size = info.Size()
	meta.Inode = inode
	meta.Ctime = ctime
	if meta.UpdatedNano == 0 {
		meta.UpdatedNano = info.ModTime().UnixNano()
	}
	if cachePath != "" {
		_ = writeCache(cachePath, meta, docs)
	}
	return meta, docs, true
}

func (s *Searcher) inWorkspace(cwd string) bool {
	if strings.TrimSpace(cwd) == "" {
		return false
	}
	return canonicalPath(cwd) == s.workspace
}

func (s *Searcher) record(id string) (conversation.Record, bool) {
	if s.opts.Conversations == nil {
		return conversation.Record{}, false
	}
	return s.opts.Conversations.Get(id)
}

func (s *Searcher) unavailable(id string) bool {
	rec, ok := s.record(id)
	if !ok {
		return false
	}
	return rec.Deleted || rec.SupersededBy != ""
}

func (s *Searcher) hiddenForSearch(id string) bool {
	return s.exclude[id] || s.unavailable(id)
}

func (s *Searcher) title(meta cacheMeta) string {
	if rec, ok := s.record(meta.SessionID); ok {
		if t := strings.TrimSpace(rec.Title); t != "" {
			return t
		}
	}
	if t := strings.TrimSpace(meta.CLITitle); t != "" {
		return t
	}
	if t := strings.TrimSpace(meta.FirstUser); t != "" {
		return t
	}
	return "未命名"
}

type sessionScore struct {
	hit       SessionHit
	score     int
	truncated bool
	sessionID string
	updatedAt time.Time
}

func matchDocs(docs []cacheDoc, terms []string, max int) ([]Match, int, int) {
	if max <= 0 {
		max = maxMatchesPerSession
	}
	type scored struct {
		doc   cacheDoc
		score int
		snip  string
	}
	var picked []scored
	totalScore := 0
	matchedCount := 0
	for _, d := range docs {
		lower := strings.ToLower(d.Text)
		count := 0
		anchor := -1
		ok := true
		for _, term := range terms {
			n := strings.Count(lower, term)
			if n == 0 {
				ok = false
				break
			}
			count += n
			if idx := strings.Index(lower, term); idx >= 0 && (anchor < 0 || idx < anchor) {
				anchor = idx
			}
		}
		if !ok || anchor < 0 {
			continue
		}
		matchedCount++
		totalScore += count
		picked = append(picked, scored{doc: d, score: count, snip: snippetAround(d.Text, lower, anchor)})
	}
	if len(picked) == 0 {
		return nil, 0, 0
	}
	sort.SliceStable(picked, func(i, j int) bool {
		if picked[i].score != picked[j].score {
			return picked[i].score > picked[j].score
		}
		return picked[i].doc.Time.After(picked[j].doc.Time)
	})
	if len(picked) > max {
		picked = picked[:max]
	}
	out := make([]Match, 0, len(picked))
	for _, p := range picked {
		out = append(out, Match{
			Line:    p.doc.Line,
			Role:    p.doc.Role,
			Time:    p.doc.Time,
			Snippet: p.snip,
		})
	}
	return out, totalScore, matchedCount
}

func snippetAround(text, lower string, byteIdx int) string {
	if byteIdx < 0 {
		byteIdx = 0
	}
	if byteIdx > len(lower) {
		byteIdx = len(lower)
	}
	runeIdx := utf8.RuneCountInString(lower[:byteIdx])
	runes := []rune(text)
	if runeIdx > len(runes) {
		runeIdx = len(runes)
	}
	start := runeIdx - snippetRunes/2
	if start < 0 {
		start = 0
	}
	end := start + snippetRunes
	if end > len(runes) {
		end = len(runes)
		start = end - snippetRunes
		if start < 0 {
			start = 0
		}
	}
	s := strings.Join(strings.Fields(string(runes[start:end])), " ")
	if start > 0 {
		s = "…" + s
	}
	if end < len(runes) {
		s += "…"
	}
	return s
}

func nearestDocIndex(docs []cacheDoc, line int) int {
	best := 0
	bestDist := int(^uint(0) >> 1)
	for i, d := range docs {
		dist := d.Line - line
		if dist < 0 {
			dist = -dist
		}
		if dist < bestDist || (dist == bestDist && d.Line <= line) {
			best = i
			bestDist = dist
		}
		if d.Line > line {
			break
		}
	}
	return best
}

func clipReadText(s string) (string, bool) {
	if utf8.RuneCountInString(s) <= readMessageRunes {
		return s, false
	}
	r := []rune(s)
	return string(r[:readMessageRunes]) + "…", true
}

func metaTime(meta cacheMeta, matches []Match) time.Time {
	if t := nanoTime(meta.UpdatedNano); !t.IsZero() {
		return t
	}
	var latest time.Time
	for _, m := range matches {
		if m.Time.After(latest) {
			latest = m.Time
		}
	}
	return latest
}

func parseQuery(raw string) ([]string, error) {
	if strings.IndexByte(raw, 0) >= 0 {
		return nil, errors.New("query 不能包含 NUL")
	}
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return nil, errors.New("query 不能为空")
	}
	terms := make([]string, 0, len(fields))
	for _, f := range fields {
		terms = append(terms, strings.ToLower(f))
	}
	return terms, nil
}

func canonicalPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	if real, err := filepath.EvalSymlinks(p); err == nil {
		p = real
	}
	return filepath.Clean(p)
}

func validSessionID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}
