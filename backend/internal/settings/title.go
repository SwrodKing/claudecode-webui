package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// ErrTitleInputTooLarge 表示标题请求的输入超过 DSH 同款上限。
//
// 与 DSH 一样不做截断：截掉后半段后模型看到的已经不是整段对话，标题可能
// 指向一个过时的话题。自动生成失败就保留旧标题，等下一次输入回到预算内。
var ErrTitleInputTooLarge = errors.New("settings: title input exceeds limit")

// 标题输出接受的最大长度（按字符算）。模型被要求只产 5 词 / 10 个 CJK 字，
// 这里只是防御性上限，与网关的 normalizeTitle 保持一致。
const maxTitleRunes = 120

// GenerateTitle 直接向提供商发一次 Anthropic Messages 请求，生成会话标题。
//
// 不经过 claude CLI：CLI 的标题走 structured outputs，自建中转经常不认；
// 这里只要纯文本，任何能正常对话的 Anthropic 兼容端点都能用。
//
// messages 是按时间顺序的合格人类消息；first-prompt 只传首条，every-prompt
// 传全部。currentTitle 非空时把它一并交给模型，并要求「仍然准确就原样返回」。
func GenerateTitle(ctx context.Context, p Provider, model string, messages []string, currentTitle string) (string, error) {
	if strings.TrimSpace(model) == "" {
		return "", errors.New("settings: title model is empty")
	}
	if len(messages) == 0 {
		return "", errors.New("settings: title input is empty")
	}

	input := frameTitleInput(messages, currentTitle)
	if len(input) > TitleMaxInputBytes {
		return "", ErrTitleInputTooLarge
	}

	payload, err := json.Marshal(map[string]any{
		"model":      model,
		"max_tokens": TitleMaxOutputTokens,
		"system":     titleSystemPrompt(currentTitle != ""),
		"messages": []map[string]any{{
			"role":    "user",
			"content": input,
		}},
		"stream": false,
	})
	if err != nil {
		return "", err
	}

	ctx, cancel := context.WithTimeout(ctx, TitleTimeout)
	defer cancel()
	client := proxyClientWithTimeout(TitleTimeout)
	// 每次标题请求都新建 transport 是为了现取设置里的代理；用完关掉空闲连接，
	// 否则 every-prompt 会按消息数攒下一批没人复用的连接。
	defer client.CloseIdleConnections()
	status, body, _, err := doAuth(ctx, client, http.MethodPost, p.ChatBaseURL()+"/v1/messages", p, payload)
	if err != nil {
		return "", fmt.Errorf("settings: title request: %w", err)
	}
	if status < 200 || status >= 300 {
		return "", fmt.Errorf("settings: title request HTTP %d: %s", status, snippet(body))
	}

	var resp struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		StopReason string `json:"stop_reason"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return "", fmt.Errorf("settings: title response: %w", err)
	}
	switch resp.StopReason {
	case "", "end_turn", "stop", "stop_sequence":
		// 正常结束（部分中转不返回 stop_reason）。
	case "max_tokens":
		return "", errors.New("settings: title output reached max_tokens")
	case "tool_use":
		return "", errors.New("settings: title output must contain text only")
	default:
		// refusal / pause_turn 等：正文即使有字也不是一个可用的标题。
		return "", fmt.Errorf("settings: title output stopped: %s", resp.StopReason)
	}
	var parts []string
	for _, block := range resp.Content {
		if block.Type == "tool_use" {
			return "", errors.New("settings: title output must contain text only")
		}
		if block.Type == "text" && block.Text != "" {
			parts = append(parts, block.Text)
		}
	}
	title := titleFromOutput(strings.Join(parts, " "))
	if title == "" {
		return "", errors.New("settings: title model produced no text")
	}
	return title, nil
}

// titleSystemPrompt 与 DSH first-prompt/all-prompts 的指令同义：
// 单行纯文本、跟随消息语言、目标长度，并要求已有标题在仍然准确时原样返回。
func titleSystemPrompt(hasCurrentTitle bool) string {
	lines := []string{
		"Create a concise title for an AI coding-assistant session from the supplied human messages.",
		"Return only the title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
		"Use the language of the messages.",
		fmt.Sprintf("Aim for about %d words in non-CJK languages or %d CJK characters.", TitleTargetWords, TitleTargetCJKCharacters),
		"If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.",
	}
	if hasCurrentTitle {
		lines = append(lines,
			"An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.",
			"Follow-up questions, additional details within the same topic, acknowledgements such as \"thanks\", and requests to continue do not by themselves justify a title change.",
			"Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.",
			"Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate.",
		)
	}
	return strings.Join(lines, "\n")
}

// frameTitleInput 把消息 JSON 包装后再交给模型，避免用户正文里的分隔符破坏结构。
// 与 DSH 的输入前缀保持一致。
func frameTitleInput(messages []string, currentTitle string) string {
	type titleMessage struct {
		Text string `json:"text"`
	}
	list := make([]titleMessage, 0, len(messages))
	for _, text := range messages {
		if strings.TrimSpace(text) == "" {
			continue
		}
		list = append(list, titleMessage{Text: text})
	}
	if currentTitle != "" {
		b, _ := json.Marshal(map[string]any{
			"currentTitle": currentTitle,
			"messages":     list,
		})
		return "Update the session title from this JSON object:\n" + string(b)
	}
	b, _ := json.Marshal(list)
	return "Generate the session title from this JSON array of human messages:\n" + string(b)
}

// titleFromOutput 取第一行、去掉整行 ** / * 包裹，并压平空白。
//
// 与 DSH 的 titleFromOutput 同一套规则：模型无视「只输出一行」时，标题在最前面，
// 后面的解释不要。整行星号强调只在内部不包含同一标记时才剥掉。
func titleFromOutput(text string) string {
	line := ""
	for _, item := range strings.Split(text, "\n") {
		if item = strings.TrimSpace(item); item != "" {
			line = item
			break
		}
	}
	line = stripEmphasis(line)
	line = strings.Join(strings.Fields(line), " ")
	if line == "" {
		return ""
	}
	r := []rune(line)
	if len(r) > maxTitleRunes {
		r = r[:maxTitleRunes]
	}
	return strings.TrimSpace(string(r))
}

// stripEmphasis 去掉整行外侧成对的 * / ** / ***（保持内部内容原样）。
func stripEmphasis(line string) string {
	for _, n := range []int{3, 2, 1} {
		marker := strings.Repeat("*", n)
		if len(line) <= 2*n || !strings.HasPrefix(line, marker) || !strings.HasSuffix(line, marker) {
			continue
		}
		inner := strings.TrimSpace(line[n : len(line)-n])
		if inner != "" && !strings.Contains(inner, marker) {
			return inner
		}
	}
	return line
}
