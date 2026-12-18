// 群聊消息与群文件的本地归档（供 IM 机器人对话里的模型按需查询）。
//
// 存储刻意用最朴素的形态（本项目零第三方依赖）：每个群一份 JSONL（追加写），
// 附件原文件单独放 files/<群哈希>/；索引按需线性扫描——群记录规模在几千条量级，
// 比引入 SQLite 驱动划算得多。保留期默认 14 天，查询时按消息时间过滤。
package grouphistory

import (
	"bufio"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// DefaultRetention 是群记录的滚动保留时长（与 dsh-im 默认 14 天一致）。
const DefaultRetention = 14 * 24 * time.Hour

// MaxQueryMessages 是单页返回上限。
const MaxQueryMessages = 100

// Attachment 是消息里的一个附件（图片 / 文件 / 语音 / 视频）。
type Attachment struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	MediaType string `json:"media_type,omitempty"`
	Size      int    `json:"size,omitempty"`
	Stored    bool   `json:"stored"`
	// StoredName 是 files/<群哈希>/ 下的文件名（不含目录）；未下载为空。
	StoredName string `json:"stored_name,omitempty"`
}

// Message 是一条归档的群消息。
type Message struct {
	ID          string       `json:"id"`
	Channel     string       `json:"channel"`
	GroupID     string       `json:"group_id"`
	SenderID    string       `json:"sender_id,omitempty"`
	Text        string       `json:"text,omitempty"`
	At          time.Time    `json:"at"`
	Attachments []Attachment `json:"attachments,omitempty"`
}

// Incoming 是待写入的一条消息；Blobs 与 Attachments 按下标对齐（nil 表示没取到）。
type Incoming struct {
	Message
	Blobs [][]byte
}

// QueryOptions 是查询条件。
type QueryOptions struct {
	Since     time.Time
	Until     time.Time
	Keyword   string
	FilesOnly bool
	Offset    int
	Limit     int
}

// QueryResult 是一页查询结果。
type QueryResult struct {
	Messages   []Message `json:"messages"`
	Total      int       `json:"total"`
	NextOffset int       `json:"next_offset"`
	Truncated  bool      `json:"truncated,omitempty"`
}

// Store 是一个按群分文件的归档存储。
type Store struct {
	dir       string
	retention time.Duration
	now       func() time.Time
	mu        sync.Mutex
	// lastPrune 记录每个群上次物理清理的（Store 时钟）时刻，避免每条消息全量重写。
	lastPrune map[string]time.Time
}

// pruneInterval 是物理清理的最小间隔（查询仍会实时过滤过期记录）。
var pruneInterval = time.Hour

// New 在 dir 下创建归档存储（目录在首次写入时创建）。
func New(dir string) *Store {
	return &Store{dir: dir, retention: DefaultRetention, now: time.Now, lastPrune: map[string]time.Time{}}
}

// SetRetention 调整滚动保留时长（<=0 恢复默认）。
func (s *Store) SetRetention(d time.Duration) {
	if d <= 0 {
		d = DefaultRetention
	}
	s.mu.Lock()
	s.retention = d
	s.lastPrune = map[string]time.Time{}
	s.mu.Unlock()
}

// Key 构造群记录的唯一键：平台 + 范围（QQ 应用 AppID，其它留空）+ 群聊 id。
func Key(channel, scope, groupID string) string {
	return channel + "\x1f" + scope + "\x1f" + groupID
}

func hashKey(key string) string {
	h := sha1.Sum([]byte(key))
	return hex.EncodeToString(h[:])
}

func (s *Store) groupPath(key string) string {
	return filepath.Join(s.dir, "groups", hashKey(key)+".jsonl")
}

func (s *Store) filesDir(key string) string {
	return filepath.Join(s.dir, "files", hashKey(key))
}

func safeExt(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if len(ext) < 2 || len(ext) > 10 {
		return ""
	}
	for _, r := range ext[1:] {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')) {
			return ""
		}
	}
	return ext
}

func (s *Store) attachmentPath(key string, a Attachment) string {
	if a.StoredName == "" {
		return ""
	}
	return filepath.Join(s.filesDir(key), filepath.Base(a.StoredName))
}

// Append 追加一条群消息；附件字节（若有）写入 files/<群哈希>/。
func (s *Store) Append(key string, in Incoming) error {
	if strings.TrimSpace(key) == "" {
		return errors.New("grouphistory: 空的群键")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.groupPath(key)), 0o700); err != nil {
		return err
	}
	s.pruneLocked(key, s.now())
	msg := in.Message
	if msg.At.IsZero() {
		msg.At = s.now()
	}
	if strings.TrimSpace(msg.ID) == "" {
		msg.ID = fmt.Sprintf("%d", msg.At.UnixNano())
	}
	for i := range msg.Attachments {
		if msg.Attachments[i].ID == "" {
			msg.Attachments[i].ID = msg.ID + ":" + fmt.Sprintf("%d", i)
		}
		var blob []byte
		if i < len(in.Blobs) {
			blob = in.Blobs[i]
		}
		if len(blob) == 0 {
			continue
		}
		if err := os.MkdirAll(s.filesDir(key), 0o700); err != nil {
			continue
		}
		base := hashKey(msg.Attachments[i].ID) + safeExt(msg.Attachments[i].Name)
		if err := os.WriteFile(filepath.Join(s.filesDir(key), base), blob, 0o600); err != nil {
			continue
		}
		msg.Attachments[i].Stored = true
		msg.Attachments[i].Size = len(blob)
		msg.Attachments[i].StoredName = base
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(s.groupPath(key), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(raw, '\n')); err != nil {
		return err
	}
	return nil
}

// pruneLocked 物理清理过期消息与不再被引用的归档附件（必须在持有 s.mu 时调用）。
// 每个群至少间隔 pruneInterval 才真正扫描 / 重写一次；过期判断用 Store 的时钟。
func (s *Store) pruneLocked(key string, now time.Time) {
	if last, ok := s.lastPrune[key]; ok && now.Sub(last) < pruneInterval {
		return
	}
	if s.lastPrune == nil {
		s.lastPrune = map[string]time.Time{}
	}
	s.lastPrune[key] = now
	path := s.groupPath(key)
	f, err := os.Open(path)
	if err != nil {
		return // 还没有记录，或打不开：清理失败不影响正常流程
	}
	cutoff := now.Add(-s.retention)
	keepNames := map[string]bool{}
	var kept [][]byte
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 0, 64<<10), 16<<20)
	changed := false
	for scan.Scan() {
		raw := append([]byte(nil), scan.Bytes()...)
		var m Message
		if json.Unmarshal(raw, &m) != nil {
			changed = true
			continue
		}
		if !m.At.IsZero() && m.At.Before(cutoff) {
			changed = true
			continue
		}
		for _, a := range m.Attachments {
			if a.Stored && a.StoredName != "" {
				keepNames[filepath.Base(a.StoredName)] = true
			}
		}
		kept = append(kept, raw)
	}
	scanErr := scan.Err()
	_ = f.Close()
	if scanErr != nil {
		return
	}
	// 即使本群消息都还新，也检查一次附件目录是否有孤儿文件（上次写一半/异常）。
	dir := s.filesDir(key)
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			if !keepNames[e.Name()] {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	if !changed {
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".prune-*.tmp")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	_ = tmp.Chmod(0o600)
	ok := true
	for _, raw := range kept {
		if _, err := tmp.Write(append(raw, '\n')); err != nil {
			ok = false
			break
		}
	}
	if err := tmp.Close(); err != nil {
		ok = false
	}
	if !ok {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
	}
}

// Query 按时间窗口 / 关键词 / 文件过滤分页查询（按消息时间升序）。
func (s *Store) Query(key string, opts QueryOptions) (QueryResult, error) {
	s.mu.Lock()
	now := s.now()
	retention := s.retention
	s.pruneLocked(key, now)
	s.mu.Unlock()
	f, err := os.Open(s.groupPath(key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return QueryResult{Messages: []Message{}}, nil
		}
		return QueryResult{}, err
	}
	defer f.Close()
	cutoff := now.Add(-retention)
	keyword := strings.ToLower(strings.TrimSpace(opts.Keyword))
	var matched []Message
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 0, 64<<10), 16<<20)
	for scan.Scan() {
		line := strings.TrimSpace(scan.Text())
		if line == "" {
			continue
		}
		var m Message
		if json.Unmarshal([]byte(line), &m) != nil {
			continue
		}
		if !m.At.IsZero() && m.At.Before(cutoff) {
			continue
		}
		if !opts.Since.IsZero() && m.At.Before(opts.Since) {
			continue
		}
		if !opts.Until.IsZero() && m.At.After(opts.Until) {
			continue
		}
		if opts.FilesOnly && len(m.Attachments) == 0 {
			continue
		}
		if keyword != "" && !messageMatches(m, keyword) {
			continue
		}
		matched = append(matched, m)
	}
	if err := scan.Err(); err != nil {
		return QueryResult{}, err
	}
	sort.SliceStable(matched, func(i, j int) bool {
		if matched[i].At.Equal(matched[j].At) {
			return matched[i].ID < matched[j].ID
		}
		return matched[i].At.Before(matched[j].At)
	})
	total := len(matched)
	offset := opts.Offset
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > MaxQueryMessages {
		limit = MaxQueryMessages
	}
	end := offset + limit
	if end > total {
		end = total
	}
	page := matched[offset:end]
	// 结果体积闸：避免一次把几万字记录塞满模型上下文；超出时截断并让模型翻页。
	const budget = 32000
	var out []Message
	used := 0
	truncated := false
	for _, m := range page {
		raw, _ := json.Marshal(m)
		if len(out) > 0 && used+len(raw) > budget {
			truncated = true
			break
		}
		used += len(raw)
		out = append(out, m)
	}
	next := offset + len(out)
	res := QueryResult{Messages: out, Total: total, NextOffset: next, Truncated: truncated || next < total}
	if res.Messages == nil {
		res.Messages = []Message{}
	}
	return res, nil
}

func messageMatches(m Message, keyword string) bool {
	if strings.Contains(strings.ToLower(m.Text), keyword) || strings.Contains(strings.ToLower(m.SenderID), keyword) {
		return true
	}
	for _, a := range m.Attachments {
		if strings.Contains(strings.ToLower(a.Name), keyword) {
			return true
		}
	}
	return false
}

// CopyAttachment 把一条归档附件复制到 destDir（会话工作区），返回副本路径。
func (s *Store) CopyAttachment(key, attachmentID, destDir string) (string, error) {
	if strings.TrimSpace(key) == "" || strings.TrimSpace(attachmentID) == "" {
		return "", errors.New("缺少群标识或附件 id")
	}
	if strings.TrimSpace(destDir) == "" {
		return "", errors.New("缺少会话工作目录")
	}
	f, err := os.Open(s.groupPath(key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errors.New("这个群还没有聊天记录")
		}
		return "", err
	}
	defer f.Close()
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 0, 64<<10), 16<<20)
	for scan.Scan() {
		var m Message
		if json.Unmarshal(scan.Bytes(), &m) != nil {
			continue
		}
		for _, a := range m.Attachments {
			if a.ID != attachmentID {
				continue
			}
			if !a.Stored {
				return "", errors.New("该附件未下载或已过期，无法读取")
			}
			src := s.attachmentPath(key, a)
			in, err := os.Open(src)
			if err != nil {
				return "", errors.New("该附件的归档文件已不存在")
			}
			defer in.Close()
			if err := os.MkdirAll(destDir, 0o755); err != nil {
				return "", err
			}
			name := filepath.Base(strings.TrimSpace(a.Name))
			name = strings.Map(func(r rune) rune {
				if r == '/' || r == '\\' || r == 0 || r < 0x20 {
					return '_'
				}
				return r
			}, name)
			if name == "" || name == "." {
				name = "attachment"
			}
			dst := filepath.Join(destDir, ".ccweb-group-files", hashKey(attachmentID)[:12]+"-"+name)
			if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
				return "", err
			}
			out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
			if err != nil {
				return "", err
			}
			if _, err := io.Copy(out, in); err != nil {
				_ = out.Close()
				return "", err
			}
			if err := out.Close(); err != nil {
				return "", err
			}
			return dst, nil
		}
	}
	return "", errors.New("没有找到这个附件 id")
}
