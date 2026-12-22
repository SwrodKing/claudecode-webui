package sessionsearch

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"time"

	"ccweb/backend/internal/history"
)

const (
	roleUser       = "user"
	roleAssistant  = "assistant"
	roleToolUse    = "tool_use"
	roleToolResult = "tool_result"

	// maxIndexLineBytes 单行上限：带 base64 图片的行可以上 MB，超过就整行跳过。
	maxIndexLineBytes = 8 << 20
	// maxDocRunes 单条消息进入索引的正文上限；工具回包可能很大，只保留前一段。
	maxDocRunes = 12000
)

type transcriptRow struct {
	Type        string `json:"type"`
	SessionID   string `json:"sessionId"`
	Cwd         string `json:"cwd"`
	Timestamp   string `json:"timestamp"`
	IsSidechain bool   `json:"isSidechain"`
	IsMeta      bool   `json:"isMeta"`
	// 上下文压缩后塞回上下文的续接提示（与 history 的过滤口径一致）。
	IsCompactSummary          bool   `json:"isCompactSummary"`
	IsVisibleInTranscriptOnly bool   `json:"isVisibleInTranscriptOnly"`
	CustomTitle               string `json:"customTitle"`
	AiTitle                   string `json:"aiTitle"`
	Message                   struct {
		Role    string          `json:"role"`
		Model   string          `json:"model"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

type contentBlock struct {
	Type    string          `json:"type"`
	Text    string          `json:"text"`
	Name    string          `json:"name"`
	Input   json.RawMessage `json:"input"`
	Content json.RawMessage `json:"content"`
}

func extractTranscript(path, id string) (cacheMeta, []cacheDoc, error) {
	f, err := os.Open(path)
	if err != nil {
		return cacheMeta{}, nil, err
	}
	defer f.Close()

	meta := cacheMeta{SessionID: id}
	var docs []cacheDoc
	var cliCustom, cliAI string
	var updated time.Time
	var firstUser string

	addDoc := func(role, text string, line int, ts time.Time) {
		text = clipDoc(text)
		if text == "" {
			return
		}
		docs = append(docs, cacheDoc{Line: line, Time: ts, Role: role, Text: text})
		if firstUser == "" && role == roleUser {
			firstUser = clipTitle(text)
		}
	}

	err = scanTranscriptLines(f, maxIndexLineBytes, func(lineNo int, line []byte) {
		var row transcriptRow
		if err := json.Unmarshal(line, &row); err != nil {
			return
		}
		if row.CustomTitle != "" {
			cliCustom = row.CustomTitle
		}
		if row.AiTitle != "" {
			cliAI = row.AiTitle
		}
		var ts time.Time
		if row.Timestamp != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, row.Timestamp); err == nil {
				ts = parsed
				if ts.After(updated) {
					updated = ts
				}
			}
		}
		if row.IsSidechain || row.IsMeta {
			return
		}
		if meta.Cwd == "" && row.Cwd != "" {
			meta.Cwd = row.Cwd
		}
		switch row.Type {
		case "user":
			if text := history.CleanUserSearchText(row.IsCompactSummary, row.IsVisibleInTranscriptOnly, row.Message.Content); text != "" {
				addDoc(roleUser, text, lineNo, ts)
			}
			if row.IsCompactSummary || row.IsVisibleInTranscriptOnly {
				return
			}
			for _, b := range parseBlocks(row.Message.Content) {
				if b.Type != "tool_result" {
					continue
				}
				if text := toolResultText(b.Content); text != "" {
					addDoc(roleToolResult, text, lineNo, ts)
				}
			}
		case "assistant":
			if history.IsSyntheticAssistantMessage(row.Message.Model, row.Message.Content) {
				return
			}
			var assistantText []string
			for _, b := range parseBlocks(row.Message.Content) {
				switch b.Type {
				case "text":
					if strings.TrimSpace(b.Text) != "" {
						assistantText = append(assistantText, b.Text)
					}
				case "tool_use":
					if text := toolUseText(b.Name, b.Input); text != "" {
						addDoc(roleToolUse, text, lineNo, ts)
					}
				}
			}
			if len(assistantText) > 0 {
				addDoc(roleAssistant, strings.Join(assistantText, "\n"), lineNo, ts)
			}
		}
	})
	if err != nil {
		return cacheMeta{}, nil, err
	}
	if cliCustom != "" {
		meta.CLITitle = cliCustom
	} else if cliAI != "" {
		meta.CLITitle = cliAI
	}
	meta.CLITitle = clipTitle(meta.CLITitle)
	meta.FirstUser = firstUser
	meta.UpdatedNano = timeNano(updated)
	return meta, docs, nil
}

func parseBlocks(raw json.RawMessage) []contentBlock {
	if len(raw) == 0 {
		return nil
	}
	var blocks []contentBlock
	if err := json.Unmarshal(raw, &blocks); err == nil {
		return blocks
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil && s != "" {
		return []contentBlock{{Type: "text", Text: s}}
	}
	return nil
}

func toolResultText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var blocks []contentBlock
	if err := json.Unmarshal(raw, &blocks); err == nil {
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func toolUseText(name string, input json.RawMessage) string {
	name = strings.TrimSpace(name)
	if len(bytes.TrimSpace(input)) > 0 {
		var compact bytes.Buffer
		if err := json.Compact(&compact, input); err == nil {
			text := compact.String()
			if name != "" {
				return name + "\n" + text
			}
			return text
		}
	}
	return name
}

func clipDoc(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	r := []rune(s)
	if len(r) <= maxDocRunes {
		return s
	}
	return string(r[:maxDocRunes]) + "…"
}

func clipTitle(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) <= 80 {
		return s
	}
	return string(r[:80]) + "…"
}

// peekCwd 只读转录头部少量行，用来在提取整份转录之前判断它属于哪个工作区。
func peekCwd(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	cwd := ""
	lines := 0
	_ = scanTranscriptLines(io.LimitReader(f, 256<<10), 1<<20, func(_ int, line []byte) {
		lines++
		if lines > 200 {
			return
		}
		var row transcriptRow
		if err := json.Unmarshal(line, &row); err != nil {
			return
		}
		if row.IsSidechain || row.IsMeta {
			return
		}
		if row.Cwd != "" {
			cwd = row.Cwd
		}
	})
	return cwd
}

// scanTranscriptLines 逐行回调并保留物理行号；超长行整行丢弃但行号仍然递增。
func scanTranscriptLines(r io.Reader, limit int, fn func(lineNo int, line []byte)) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var buf []byte
	dropping := false
	lineNo := 0
	for {
		chunk, err := br.ReadSlice('\n')
		if len(chunk) > 0 {
			switch {
			case dropping:
			case len(buf)+len(chunk) > limit:
				buf = nil
				dropping = true
			default:
				buf = append(buf, chunk...)
			}
		}
		switch {
		case err == nil:
			lineNo++
			if !dropping {
				if line := bytes.TrimRight(buf, "\r\n"); len(line) > 0 {
					fn(lineNo, line)
				}
			}
			buf = nil
			dropping = false
		case errors.Is(err, bufio.ErrBufferFull):
		case errors.Is(err, io.EOF):
			if len(buf) > 0 || dropping {
				lineNo++
				if !dropping {
					if line := bytes.TrimRight(buf, "\r\n"); len(line) > 0 {
						fn(lineNo, line)
					}
				}
			}
			return nil
		default:
			return err
		}
	}
}
