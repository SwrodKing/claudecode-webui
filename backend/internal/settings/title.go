package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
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
//
// **元描述前缀是这一节最要紧的一条**。实测中转模型会输出
// 「Claude Code 自动生成会话标题：动态更新实现与设置项调整」——前半截是它自己
// 在说「我要给你起个名」，不是标题；截断规则也不会碰它（它本身在长度以内、
// 也不在标签名单里）。所以提示词里显式禁掉「<产品名>的会话标题：」这种自指，
// 并给出正例/反例；后处理 `stripMetaPrefix` 再兜一层。
func titleSystemPrompt(hasCurrentTitle bool) string {
	lines := []string{
		"Create a concise title for an AI coding-assistant session from the supplied human messages.",
		// 返回格式：输入是 JSON，但**输出必须是纯文本标题**——回 JSON、代码围栏、
		// 粗体、反引号、项目符号都是同一类错误（实测逐个出现过：
		// ` ```json {"title":…} `、`**标题：** \`新闻与天气查询\``）。
		"Return only the title text and nothing else: plain text on one line, in plain language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
		"Use plain text only: no JSON, no code fences, no backticks, no bold or italic markers, no bullet points, no headings, no labels.",
		// 标签行：「新标题建议：」单独一行、标题在下一行。
		"Do not write a label such as \"Title:\", \"New title:\" or \"新标题建议：\" before the title, and do not put the title on a second line.",
		// 元描述前缀：这里说「会话标题」本身而不是内容，是模型最容易犯的一类。
		"The title must describe the conversation's subject or task. Never describe the act of titling: do not start with phrases like \"Claude Code session title:\", \"Session title:\", \"New title:\", \"标题建议：\", \"会话标题：\" or \"Claude Code ... 会话标题：\", and do not name the product or the assistant unless it is the actual subject.",
		"Bad: \"Claude Code session title: Fix the login crash\". Good: \"Fix the login crash\".",
		"Use the language of the messages.",
		fmt.Sprintf("Aim for about %d words in non-CJK languages or %d CJK characters; never exceed that by much — a title that needs a comma or a colon is usually two titles.", TitleTargetWords, TitleTargetCJKCharacters),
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

// titleFromOutput 从模型输出里取出标题。
//
// 输出不可信：提示词只是降低概率，真正的保证在这里。按顺序试两条路：
//
//  1. **JSON**：提示词把输入用 JSON 包装，模型经常照同样格式回
//     `{"title":"…"}`，还会套一层 ```json 围栏。直接解析它——不解析的话
//     逐行取到的第一行就是 ` ```json `（实测存成了这个标题）。
//     完整 JSON 解析失败时（被 max_tokens 截断）再用正则从残缺文本里捞 `"title": "…"`。
//  2. **纯文本**：逐行跳过空行、代码围栏行、纯标签行（`新标题建议：`）、
//     纯元描述行（`Claude Code 自动生成会话标题：`），取第一行有正文的。
//
// 两条路的产物都走同一套 `cleanTitleLine`：压空白 → 剥星号强调/引号 →
// 剥行首标签 → 剥元描述前缀。最后按字符截断。
func titleFromOutput(text string) string {
	text = cleanTitleText(text)
	line := titleFromJSON(text)
	if line == "" {
		for _, item := range strings.Split(text, "\n") {
			item = strings.TrimSpace(item)
			// 代码围栏与 JSON 残片都不是标题：` ```json `、`{`、`"title": "…",`。
			if item == "" || isFenceLine(item) || isJSONFragment(item) {
				continue
			}
			item = strings.TrimSpace(stripEmphasis(item))
			if item == "" || isTitleLabel(item) || isMetaOnly(item) {
				continue
			}
			line = item
			break
		}
	}
	line = cleanTitleLine(line)
	if line == "" {
		return ""
	}
	r := []rune(line)
	if len(r) > maxTitleRunes {
		r = r[:maxTitleRunes]
	}
	return strings.TrimSpace(string(r))
}

// cleanTitleLine 是一行原始输出的共用收尾（JSON 路径与纯文本路径都用它）。
//
// 顺序有讲究：**先剥行内标记，再认标签**。实测模型会输出
// `**标题：** 新闻与天气查询`（标签被局部加粗、标题被反引号包住，
// 见 `stripInlineMarkers`）。先认标签的话，行首是 `**` 而不是「标题」，
// `titleLabelPrefix` 匹配不到，整行就被当成标题存了下去（侧栏里显示成一串星号）。
// 剥完标记再认，这一行变成 `标题： 新闻与天气查询`，标签与反引号都按预期去掉。
func cleanTitleLine(line string) string {
	line = strings.TrimSpace(stripEmphasis(strings.TrimSpace(line)))
	line = strings.Join(strings.Fields(line), " ")
	line = stripInlineMarkers(line)
	line = stripQuotes(line)
	line = stripTitleLabel(line)
	line = stripMetaPrefix(line)
	return strings.TrimSpace(line)
}

// stripInlineMarkers 去掉行内的成对强调与代码标记：`**粗体**`、“ `代码` “。
//
// 只认**成对**的：单个 `*` 可能是通配符（`修复 *.go`），不能动；下划线同理
// 不碰（`foo_bar` 是标识符）。反复剥几轮是因为它们会嵌套（`**`标题`**`）。
func stripInlineMarkers(line string) string {
	for i := 0; i < 4; i++ {
		next := titleBoldStar.ReplaceAllString(line, "$1")
		next = titleBoldUnder.ReplaceAllString(next, "$1")
		next = titleCodeSpan.ReplaceAllString(next, "$1")
		if next == line {
			break
		}
		line = next
	}
	return strings.TrimSpace(line)
}

// titleFromJSON 从模型输出里取 JSON 的 title 字段；不是 JSON 时返回空串。
//
// 先按完整 JSON 解（前后可能包着 ```json 围栏或说明文字，所以先切出 `{…}`），
// 失败再用正则从残缺文本里捞——被 max_tokens 截断的 JSON 是最常见的形态。
func titleFromJSON(text string) string {
	isTitleKey := func(key string) bool {
		switch strings.ToLower(strings.ReplaceAll(key, "_", "")) {
		case "title", "newtitle", "sessiontitle", "suggestedtitle":
			return true
		}
		return false
	}
	start := strings.Index(text, "{")
	end := strings.LastIndex(text, "}")
	if start >= 0 && end > start {
		var obj map[string]any
		if json.Unmarshal([]byte(text[start:end+1]), &obj) == nil {
			for key, value := range obj {
				if !isTitleKey(key) {
					continue
				}
				if s, ok := value.(string); ok && strings.TrimSpace(s) != "" {
					return s
				}
			}
		}
	}
	// 残缺 JSON（截断 / 后面跟了解释）：直接把 title 字段的字符串捞出来。
	if m := titleJSONField.FindStringSubmatch(text); m != nil {
		var s string
		if json.Unmarshal([]byte(`"`+m[1]+`"`), &s) == nil && strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

// isFenceLine 判断一行是否只是 Markdown 代码围栏（` ``` ` / ` ```json ` / `~~~`）。
func isFenceLine(line string) bool {
	s := strings.TrimSpace(line)
	if s == "" {
		return false
	}
	quote := s[0] == '`' || s[0] == '~'
	if !quote {
		return false
	}
	// 围栏至少三个同字符，后面最多跟语言标记（json / json5 / text）。
	n := 0
	for n < len(s) && s[n] == s[0] {
		n++
	}
	return n >= 3
}

// isJSONFragment 判断一行是否只是 JSON 残片（`{`、`}`、`{"reason": "…"}`、`"title": "…",`）。
//
// 完整 JSON 已经优先解析过；走到这里说明它要么没有 title 字段、要么坏了，
// 这一行本身没有正文可留。
func isJSONFragment(line string) bool {
	s := strings.TrimSpace(line)
	if s == "" {
		return false
	}
	switch strings.TrimRight(s, ",;") {
	case "{", "}", "[", "]":
		return true
	}
	// 整行是一个 JSON 对象/数组（合法或明显是 JSON 的样子）：不是标题。
	if s[0] == '{' || s[0] == '[' {
		return json.Valid([]byte(s)) || strings.Contains(s, `":`)
	}
	if titleJSONField.MatchString(s) {
		return true
	}
	// 键值片段：`"title": value` 之类（值不是字符串时 JSON 解析拿不到，别把它当标题）。
	return strings.HasPrefix(s, `"`) && strings.Contains(s, `":`)
}

// cleanTitleText 去掉终端控制序列、控制字符与零宽/方向性字符。
//
// 与 DSH `session-title/src/normalize.ts` 同一份规则（那边是 JS 正则，这里是 Go）：
// 模型偶尔会把 SGR 颜色码或 U+202E 之类的东西写进标题，前者会污染侧栏那一行，
// 后者能让标题的显示顺序与真实内容不同。
var (
	// OSC：`ESC ]` 到 BEL 或 ST 结尾（也包含未终止的尾巴）。
	titleOSC = regexp.MustCompile("\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\|$)")
	// CSI：`ESC [` + 参数 + 终止符（SGR 颜色码就在这一类）。
	titleCSI = regexp.MustCompile("\x1b\\[[0-?]*[ -/]*[@-~]")
	// 其余两字节 ESC 序列。
	titleESC = regexp.MustCompile("\x1b[@-_]")
	// 非空白类 C0/C1 控制字符（保留 \t \n \r，后面按空白折成空格）。
	//
	// 必须写成 `\x{...}`：C1 那一段（0x80–0x9F）在 UTF-8 里不是合法的单字节，
	// 用 `\x9f` 这种字节转义会让 regexp 直接 panic（invalid UTF-8）。
	titleControl = regexp.MustCompile(`[\x{0000}-\x{0008}\x{000B}\x{000C}\x{000E}-\x{001F}\x{007F}-\x{009F}]`)
	// 零宽与方向性控制（bidi override 等）。
	titleInvisible = regexp.MustCompile("[\\x{200B}\\x{200E}\\x{200F}\\x{202A}-\\x{202E}\\x{2060}-\\x{2064}\\x{2066}-\\x{206F}\\x{FEFF}]")
	// 纯标签行：`新标题建议：`、`标题:`、`Title:`、`New title:`、`标题建议`。
	//
	// **不包含光秃秃的「新标题」**：那一串本身就是个（虽然不怎么样）标题，把它整行
	// 当标签跳过会让正常输出被丢掉。标签只认明确的「…标题建议 / title / new title」。
	titleLabelOnly = regexp.MustCompile(`^(?i)(?:会话)?(?:标题建议|新标题建议|标题|title|new\s+title|title\s+suggestion|new\s+title\s+suggestion)$`)
	// 行首标签：`标题：xxx`、`新标题建议：xxx`、`Title: xxx`。
	titleLabelPrefix = regexp.MustCompile(`^(?i)(?:new\s+|新)?(?:会话)?(?:标题|title)(?:\s*suggestion)?(?:\s*建议)?\s*[:：\-—]\s*`)
	// JSON 里的标题字段：`"title": "…"`（也认 new_title / session_title / suggested_title）。
	// 用于「JSON 被截断、完整解析失败」时从残缺文本里捞。
	titleJSONField = regexp.MustCompile(`(?is)"(?:title|new[_-]?title|session[_-]?title|suggested[_-]?title)"\s*:\s*"((?:[^"\\]|\\.)*)"`)
	// 行内成对的 `**粗体**` / `__粗体__`（只取内容，不跨行）。分两条正则：
	// 一条里写两个可选分组时 `$1` 对第二个分支不生效（换出来是空串）。
	titleBoldStar  = regexp.MustCompile(`\*\*(.+?)\*\*`)
	titleBoldUnder = regexp.MustCompile(`__(.+?)__`)
	// 行内反引号代码 `` `x` `` / ``` ``x`` ```（只取内容）。
	titleCodeSpan = regexp.MustCompile("`{1,3}([^`]+)`{1,3}")
)

// cleanTitleText 先删控制序列再删控制字符：顺序反了会把 ESC 留下、把后面的正文一起吃掉。
func cleanTitleText(input string) string {
	input = titleOSC.ReplaceAllString(input, "")
	input = titleCSI.ReplaceAllString(input, "")
	input = titleESC.ReplaceAllString(input, "")
	input = titleControl.ReplaceAllString(input, "")
	input = titleInvisible.ReplaceAllString(input, "")
	return input
}

// isTitleLabel 判断一行是否只是「标签」（去掉首尾空白与冒号后什么都不剩）。
func isTitleLabel(line string) bool {
	s := strings.TrimSpace(strings.TrimRight(strings.TrimSpace(line), ":："))
	return s != "" && titleLabelOnly.MatchString(s)
}

// stripTitleLabel 去掉行首标签；没有标签时原样返回。
func stripTitleLabel(line string) string {
	return strings.TrimSpace(titleLabelPrefix.ReplaceAllString(line, ""))
}

// stripQuotes 去掉整行成对的引号（模型不理会「不要引号」时的兜底）。
func stripQuotes(line string) string {
	pairs := [][2]string{{`"`, `"`}, {"'", "'"}, {"“", "”"}, {"‘", "’"}, {"「", "」"}, {"『", "』"}}
	for _, p := range pairs {
		if len(line) > len(p[0])+len(p[1]) && strings.HasPrefix(line, p[0]) && strings.HasSuffix(line, p[1]) {
			inner := strings.TrimSpace(line[len(p[0]) : len(line)-len(p[1])])
			if inner != "" && !strings.ContainsAny(inner, p[0]+p[1]) {
				return inner
			}
		}
	}
	return line
}

// isMetaOnly 判断一行是否只是「元描述 + 冒号」、冒号后没有正文。
//
// `Claude Code 自动生成会话标题：` 这一行本身就是模型的自言自语，不能当标题；
// 但它前面带产品名，titleLabelOnly（只认光秃秃的「标题/title」）匹配不到，
// 所以单独判一次：**匹配到元前缀且后面什么都没剩**。
//
// 不能用 `stripMetaPrefix(line) == ""`：那个函数在「冒号后为空」时故意原样返回
// （否则单行标题会被自己吃成空串），这里的判据必须是「匹配位置正好到行尾」。
func isMetaOnly(line string) bool {
	loc := titleMetaPrefix.FindStringIndex(line)
	if loc == nil {
		return false
	}
	return strings.TrimSpace(line[loc[1]:]) == ""
}

// stripMetaPrefix 去掉「模型在描述自己要起名」这类元描述前缀。
//
// 实测输出：`Claude Code 自动生成会话标题：动态更新实现与设置项调整`。
// 前半截不是标签（它带产品名与「自动生成」），所以 titleLabelOnly 抓不到；
// 它本身也不超长，截断也救不了。这里只认「…会话标题 / 标题建议 / session title」
// 后面紧跟冒号、且冒号后还有正文的情形——**没有正文时不动**，那是「新标题建议：」
// 这种纯标签，交给 isTitleLabel 判失败。
func stripMetaPrefix(line string) string {
	loc := titleMetaPrefix.FindStringIndex(line)
	if loc == nil {
		return line
	}
	rest := strings.TrimSpace(line[loc[1]:])
	if rest == "" {
		return line
	}
	return rest
}

// titleMetaPrefix 匹配「元描述 + 冒号」：`Claude Code 自动生成会话标题：`、
// `Session title:`、`会话标题：`、`拟定标题：`、`建议标题：`。
//
// 只认「标题 / title」作为核心词，且要求冒号前最多一小段修饰（产品名、自动生成、
// 新、建议、拟定），不贪心：否则「标题栏样式：…」这类真标题会被误切。
var titleMetaPrefix = regexp.MustCompile(`^(?i)(?:[A-Za-z][\w .-]{0,20}\s+)?(?:自动生成|自动|新|建议|拟定|生成)?\s*(?:会话标题|标题建议|标题|session\s+title|title)\s*[:：]\s*`)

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
