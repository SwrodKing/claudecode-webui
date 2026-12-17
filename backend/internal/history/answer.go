// 从转录里取「最近一条答案」：给 IM 机器人轮末回消息用。
//
// 为什么不直接复用 history.LoadPreview：预览只读尾部 64KB、且只取**最后一条**
// assistant 文本——而一条回答里工具调用会把 content 切成很多块，最后一块往往是
// 「已完成」这类短句，或者根本没有（结束在工具调用上）。机器人要发的是**这一轮
// 的完整答案**（或至少是最后一段成形的正文）。
//
// 这里从尾部往前扫，收集这一轮里所有 assistant 文本块，拼成一段；遇到 result
// 行（上一轮结束）就停。游标（上次读到第几行）由调用方给，避免每轮都扫整份。
package history

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
)

// ErrNoAnswer 表示这一轮没有可发送的正文（例如模型只调了工具、或转录还没落盘）。
var ErrNoAnswer = errors.New("history: 这一轮没有可发送的答案")

// AnswerTail 是从转录尾部读到的答案与新的游标。
type AnswerTail struct {
	// Text 是本轮 assistant 正文拼接结果。
	Text string
	// Lines 是这份转录的总行数（下一次从这里继续）。
	Lines int
}

// LoadAnswerAfter 读第 afterLine 行之后的转录，返回**最近一轮**的 assistant 正文。
//
// afterLine 为 0 表示从头读；调用方应传上一次的 AnswerTail.Lines。文件被压缩或
// 重写过（行数变少）时自动从头读。
func LoadAnswerAfter(projectsDir, id string, afterLine int) (AnswerTail, error) {
	if !validSessionID(id) {
		return AnswerTail{}, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return AnswerTail{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return AnswerTail{}, err
	}
	defer f.Close()

	// 用与回放/摘要同一套 scanLines：单行超限（带 base64 的 tool_result 实测能到
	// 几 MB）时只丢那一行、继续读后面，而不是像 Scanner 那样整次失败。
	// 游标 `line` 是本函数自己数的行号（同一次解析内一致）。
	var (
		line    int
		blocks  []string
		started bool
	)
	err = scanLines(f, 16<<20, func(row []byte) bool {
		line++
		if line <= afterLine {
			return true
		}
		if len(row) == 0 {
			return true
		}
		var l struct {
			Type                      string `json:"type"`
			IsSidechain               bool   `json:"isSidechain"`
			IsMeta                    bool   `json:"isMeta"`
			IsCompactSummary          bool   `json:"isCompactSummary"`
			IsVisibleInTranscriptOnly bool   `json:"isVisibleInTranscriptOnly"`
			Message                   struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
				Model   string          `json:"model"`
			} `json:"message"`
		}
		if err := json.Unmarshal(row, &l); err != nil {
			return true
		}
		if l.IsSidechain || l.IsMeta || isInjectedUserRow(l.IsCompactSummary, l.IsVisibleInTranscriptOnly) {
			return true
		}
		switch l.Type {
		case "user":
			// 用户又发了一句 = 新一轮开始；上一轮的正文不再需要（这里只取最近一轮）。
			text := extractText(l.Message.Content)
			if text == "" || isLocalCommandEcho(text) || isInterruptMarker(text) || isImageAnnotation(text) || isTaskNotification(text) {
				return true
			}
			blocks = nil
			started = false
		case "assistant":
			if isSyntheticEmptyReply(l.Message.Model, l.Message.Content) {
				return true
			}
			text := strings.TrimSpace(extractText(l.Message.Content))
			if text == "" {
				return true
			}
			started = true
			blocks = append(blocks, text)
		}
		return true
	})
	if err != nil {
		return AnswerTail{}, err
	}
	text := strings.Join(blocks, "\n\n")
	if !started || strings.TrimSpace(text) == "" {
		return AnswerTail{Lines: line}, ErrNoAnswer
	}
	return AnswerTail{Text: text, Lines: line}, nil
}

// LoadAnswerText 一次性读最近一轮答案（不关心游标，给「刚绑定就回复一条」用）。
func LoadAnswerText(projectsDir, id string) (string, error) {
	t, err := LoadAnswerAfter(projectsDir, id, 0)
	if err != nil {
		return "", err
	}
	return t.Text, nil
}
