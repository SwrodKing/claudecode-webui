package settings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

// ErrTitleInputTooLarge 表示标题请求的输入超过 DSH 同款上限。
//
// 与 DSH 一样不做截断：截掉后半段后模型看到的已经不是整段对话，标题可能
// 指向一个过时的话题。自动生成失败就保留旧标题，等下一次输入回到预算内。
var ErrTitleInputTooLarge = errors.New("settings: title input exceeds limit")

// 标题输出的**兜底字符上限**。模型被要求只产 5 词 / 10 个 CJK 字；真正生效的是
// `TitleMaxBytes`（80 字节，按 UTF-8 算），这里只防一个极端情况：模型吐出一长串
// 单字节字符（纯 ASCII 的 80 字节能装 80 个字，仍然远超「5 个英文词」）。
// 与网关 `normalizeTitle` 的 120 字上限保持一致——那是**用户手动改名**的上限，
// 不该因为自动标题收窄而跟着变小。
const maxTitleRunes = 120

// clampTitle 把标题收到 `TitleMaxBytes` 字节以内，不切断 UTF-8 码点。
//
// 与 DSH 的 `truncateTitleUtf8` 同一条规则（逐码点累加、超预算就停）。顺序是
// **先按字符上限、再按字节上限**：前者防纯 ASCII 的长句，后者防 CJK 的长句。
//
// 为什么不在超预算时返回空（当成失败保留旧标题）：那条路会让「模型多说了半句」
// 变成「标题完全不变」，而用户看到的是「标题没更新」——正是这次要修的现象。
// 截短至少还给出了一个能用的标题，且截短后的内容仍然是这条对话的开头。
func clampTitle(title string) string {
	r := []rune(title)
	if len(r) > maxTitleRunes {
		r = r[:maxTitleRunes]
		title = string(r)
	}
	if len(title) <= TitleMaxBytes {
		return strings.TrimSpace(title)
	}
	// 逐码点累加，超预算就停：`cut` 始终落在码点边界上，所以 title[:cut] 一定是
	// 合法 UTF-8（不能按字节直接切，中文一个字 3 字节，切在中间就是乱码）。
	cut := 0
	for _, ch := range title {
		n := utf8.RuneLen(ch)
		if n < 0 {
			n = utf8.RuneError
		}
		if cut+n > TitleMaxBytes {
			break
		}
		cut += n
	}
	head := title[:cut]
	// 断点：先找标点/空白，找不到就硬切。
	//
	// 中文没有空格，DSH 那种「按词截断」（`fallbackMaxWords: 5`）用不上，只能按
	// 标点断。实测三条问题记录里，最近的标点常常在 40 字节开外——那时宁可硬切，
	// 也不能为了找个标点把标题砍掉一半（标题短到看不出在说什么更糟）。
	// 所以窗口给到 24 字节（约 8 个 CJK 字），仍找不到就接受硬切。
	if at := lastBreak(head, 24); at > 0 {
		head = head[:at]
	}
	// **两条路都要过这一关**：标点断点也可能落在开括号之后
	// （`…甲乙（子丑，` 断在逗号上，括号仍不闭合）。
	head = dropUnclosedBracket(head)
	return strings.TrimSpace(head)
}

// dropUnclosedBracket 把「切在开括号里」的尾部去掉。
//
// 硬切最常见的坏形态是 `…把三项改动（删除状态`：开括号没有对应的收尾括号，
// 看着像渲染坏了。把最后一个未闭合的开括号及其后面全部丢掉即可——标题本来就是
// 从前往后读的，砍掉一个未闭合的分句不影响理解。
//
// 只在**确实没有收尾括号**时才动手；正常闭合的括号原样保留。
func dropUnclosedBracket(head string) string {
	depth := 0
	openAt := -1
	for i, ch := range head {
		switch ch {
		case '（', '(', '【', '[':
			depth++
			openAt = i
		case '）', ')', '】', ']':
			if depth > 0 {
				depth--
			}
		}
	}
	if depth == 0 || openAt <= 0 {
		return head
	}
	return head[:openAt]
}

// lastBreak 在 head 的末尾 window 字节内找一个可断开的边界，返回字节下标。
//
// 找不到返回 0（调用方自己决定怎么硬切）。按 rune 逐个往回退：UTF-8 里按字节
// 回退可能落在某个字的中间，只能以码点为步长。
func lastBreak(head string, window int) int {
	r := []rune(head)
	back := 0
	for i := len(r) - 1; i >= 0; i-- {
		back += utf8.RuneLen(r[i])
		if back > window {
			return 0
		}
		if isTitleBreak(r[i]) {
			// 断在 r[i] **之前**，所以返回前 i 个码点的字节长度。
			return len(string(r[:i]))
		}
	}
	return 0
}

// isTitleBreak 判断一个字符是否适合作为标题的断开点。
//
// 收尾括号之后也算：`…（删除状态灯）` 断在 `）` 之后比断在 `（` 里面好。
func isTitleBreak(ch rune) bool {
	switch ch {
	case ' ', '\t', '，', '。', '、', '；', '：', '！', '？', ',', '.', ';', ':', '!', '?',
		'）', ')', '】', ']', '」', '』':
		return true
	}
	return false
}

// GenerateTitle 向提供商发请求生成会话标题，最多尝试两次。
//
// 不经过 claude CLI：CLI 的标题走 structured outputs，自建中转经常不认；
// 这里只要纯文本，任何能正常对话的 Anthropic 兼容端点都能用。
//
// messages 是按时间顺序的合格人类消息；first-prompt 只传首条，every-prompt
// 传全部。currentTitle 非空时把它一并交给模型，并要求「仍然准确就原样返回」。
//
// **两次尝试的顺序**（理由与实测数据见 `settings.go` 的预算注释）：
//
//  1. `thinking: {type:"disabled"}` + 32 token：推理模型把整个预算留给标题，
//     实测输出 3–9 token，既快又不烧钱；
//  2. 去掉 thinking + 256 token：模型不认这个参数时（忽略它、或 4xx 拒绝）
//     仍有退路。忽略它的时候思考会吃掉 32 token，所以这一档必须放大预算。
//
// 第 2 次只在第 1 次「值得再试」时发生（`titleRetryable`）：输入超预算、
// 鉴权失败这类错误重试也是同样的结果，白等一个 5 秒超时。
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

	title, err := generateTitleOnce(ctx, p, model, input, currentTitle, true, TitleMaxOutputTokens)
	if err == nil || !titleRetryable(err) {
		return title, err
	}
	// **调用方取消**才放弃重试：那说明这条对话已经被关掉/被新 prompt 顶掉了，
	// 再发一次只是白烧 token。注意不能写成「ctx 有错就放弃」——`generateTitleOnce`
	// 内部给每次尝试套了自己的 5 秒超时，超时恰恰是最该退回重试的一类失败。
	if ctx.Err() != nil {
		return "", err
	}
	return generateTitleOnce(ctx, p, model, input, currentTitle, false, TitleRetryOutputTokens)
}

// titleRetryable 判断第一次尝试的失败值不值得换参数再试一次。
//
// 不重试的两类（重试也是同样的结果，只会白等一个 5 秒超时）：
//   - `ErrTitleInputTooLarge`：输入没变，第二次一样超；
//   - 鉴权 / 配额（401/403/429）：换参数救不了。
//
// 其余都重试——尤其是 **200 但被 max_tokens 截断**（模型忽略了 disabled）、
// **4xx 参数不被接受**（`thinking.type: unknown variant`，实测 422）与网络/超时。
//
// `stop_reason` 是 refusal / pause_turn 这类也照重试：第一档带的是 `thinking:
// disabled`，模型在这个参数下拒答、换个参数说不定就正常了，代价只是一次请求。
func titleRetryable(err error) bool {
	if err == nil || errors.Is(err, ErrTitleInputTooLarge) {
		return false
	}
	var statusErr *titleHTTPError
	if errors.As(err, &statusErr) {
		switch statusErr.status {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests:
			return false
		}
	}
	return true
}

// titleHTTPError 带上状态码，供 `titleRetryable` 判定；正文仍然只截 200 字节。
type titleHTTPError struct {
	status int
	body   string
}

func (e *titleHTTPError) Error() string {
	return fmt.Sprintf("settings: title request HTTP %d: %s", e.status, e.body)
}

// generateTitleOnce 发一次请求并解析结果。
//
// disableThinking 为真时带上 `thinking: {type:"disabled"}`；maxTokens 是该次的
// 输出预算（第一次 32，退回时 256）。
func generateTitleOnce(ctx context.Context, p Provider, model, input, currentTitle string, disableThinking bool, maxTokens int) (string, error) {
	fields := map[string]any{
		"model":      model,
		"max_tokens": maxTokens,
		"system":     titleSystemPrompt(currentTitle != ""),
		"messages": []map[string]any{{
			"role":    "user",
			"content": input,
		}},
		"stream": false,
	}
	// 只放 `disabled` 这一种取值：它是 Anthropic 的官方形态，实测被部分端点
	// 接受（同一条输入输出从 50 token 降到 5）。被忽略或被拒绝时由外层那次重试兜底。
	if disableThinking {
		fields["thinking"] = map[string]any{"type": "disabled"}
	}
	payload, err := json.Marshal(fields)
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
		return "", &titleHTTPError{status: status, body: snippet(body)}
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
		// 行首 `#` 是上一轮实测漏掉的一类：它把标题写成 Markdown heading，
		// 而 `#` 还会挡住后面所有基于行首的判定（元描述前缀的 `^` 锚点）。
		"Start the line with the title text itself — do not prefix it with #, -, *, +, 1., > or any other markup.",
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
//  2. **纯文本**：逐行清洗，取第一行洗完后还有正文的。空行、代码围栏、JSON 残片、
//     纯标签行（`新标题建议：`）、纯元描述行（`Claude Code 自动生成会话标题：`）
//     都会在这一步变成空串而被跳过。
//
// 两条路都走 `cleanTitleLine`，最后按字符截断。
func titleFromOutput(text string) string {
	text = cleanTitleText(text)
	line := titleFromJSON(text)
	if line != "" {
		line = cleanTitleLine(line)
	} else {
		for _, item := range strings.Split(text, "\n") {
			item = strings.TrimSpace(item)
			// 代码围栏与 JSON 残片都不是标题：` ```json `、`{`、`"title": "…",`。
			if item == "" || isFenceLine(item) || isJSONFragment(item) {
				continue
			}
			// 逐行清洗后再判断：这样「标签行」「元描述行」「纯 Markdown 行」都自然
			// 洗成空串被跳过，不必在循环里再排一遍判定顺序（排错了就会漏）。
			if candidate := cleanTitleLine(item); candidate != "" {
				line = candidate
				break
			}
		}
	}
	if line == "" {
		return ""
	}
	return clampTitle(line)
}

// cleanTitleLine 是一行原始输出的共用收尾（JSON 路径与纯文本路径都用它）。
//
// **顺序有讲究**：先剥各种标记，再认标签，最后做「还有没有 Markdown 残留」的
// 兜底判定。理由都来自实测：
//
//   - `**标题：** 新闻与天气查询`：行首是 `**` 而不是「标题」，先认标签就认不到，
//     整行连同星号被存成标题。所以必须先剥行内标记（见 stripInlineMarkers）；
//   - `# 会话标题更新`：`#` 是**行首单侧前缀**（不再是成对标记），不剥掉的话
//     连 `titleMetaPrefix` 的 `^` 锚点都匹配不上，元描述判定一起失效。
//     所以再加一层 stripBlockMarkers；
//   - 两者会互相嵌套（`## **标题**：x`），所以要循环剥到稳定。
//
// 洗完仍为空、仍是纯元描述、或**还残留 Markdown 块级语法**时返回空串，
// 调用方按「生成失败」处理、保留旧标题（见 hasResidualMarkup）。
func cleanTitleLine(line string) string {
	line = strings.TrimSpace(line)
	for i := 0; i < 4; i++ {
		next := strings.TrimSpace(stripEmphasis(line))
		next = strings.Join(strings.Fields(next), " ")
		next = stripInlineMarkers(next)
		next = stripBlockMarkers(next)
		if next == line {
			break
		}
		line = next
	}
	line = strings.TrimSpace(stripQuotes(line))
	line = stripTitleLabel(line)
	line = stripMetaPrefix(line)
	line = strings.TrimSpace(line)
	if line == "" || isMetaOnly(line) || hasResidualMarkup(line) {
		return ""
	}
	return line
}

// hasResidualMarkup 报告洗完的一行是否**还带着 Markdown 语法特征**。
//
// 这是「白名单式收尾」：剥完已知前缀后，只要还看得出是标记语法，就判定这次生成
// 失败、保留旧标题，而不是把半截语法塞进侧栏。宁可标题不更新，也不要列表里出现
// `# 会话标题更新` 这种一眼就是格式垃圾的东西。
//
// 只查**残留**（剥完还剩下的），所以不会误伤正常标题：`修复 *.go 的匹配` 里的
// 单个 `*` 不是残留（stripBlockMarkers 只认行首 `*` + 空白），`C# 迁移` 里的
// `#` 不在行首。
func hasResidualMarkup(line string) bool {
	s := strings.TrimSpace(line)
	if s == "" {
		return false
	}
	if titleHeadingPrefix.MatchString(s) || titleBulletPrefix.MatchString(s) ||
		titleOrderedPrefix.MatchString(s) || titleQuotePrefix.MatchString(s) ||
		titleTablePrefix.MatchString(s) {
		return true
	}
	// 未配对的强调/代码标记：成对的已被剥掉，剩下的说明剥不动（`**` 落单）。
	if strings.Contains(s, "**") {
		return true
	}
	return strings.Count(s, "`")%2 != 0
}

// stripBlockMarkers 去掉行首的 Markdown 块级前缀，以及标题式行尾的 `#`：
//
//	# 会话标题更新        ATX 标题
//	- 会话标题更新        无序列表
//	1. 会话标题更新       有序列表
//	> 会话标题更新        引用
//	会话标题更新 #        「闭合式」ATX 标题的行尾标记
//
// 全部要求**标记后面跟空白**，这是 Markdown 自己的规则，也是不误伤的依据：
// `#1 优先级排序`（`#` 后是数字）、`-1 修复`、`1.5 版本兼容`、`C# 项目迁移`
// 都不会被当成标记。
func stripBlockMarkers(line string) string {
	s := strings.TrimSpace(line)
	for i := 0; i < 6; i++ {
		next := titleHeadingPrefix.ReplaceAllString(s, "")
		next = titleBulletPrefix.ReplaceAllString(next, "")
		next = titleOrderedPrefix.ReplaceAllString(next, "")
		next = titleQuotePrefix.ReplaceAllString(next, "")
		next = titleHeadingSuffix.ReplaceAllString(next, "")
		next = strings.TrimSpace(next)
		if next == s {
			break
		}
		s = next
	}
	return s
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
	// Markdown 块级前缀。**标记后必须跟空白或行尾**才算语法（`#1`、`-1`、`1.5`、`C#` 不算）。
	// 行尾也要认：模型有时只回一个 `#`（整行就是标记），那时它洗完应当是空串。
	titleHeadingPrefix = regexp.MustCompile(`^#{1,6}(?:\s+|$)`)
	titleBulletPrefix  = regexp.MustCompile(`^[-*+•](?:\s+|$)`)
	titleOrderedPrefix = regexp.MustCompile(`^\d{1,3}[.)](?:\s+|$)`)
	titleQuotePrefix   = regexp.MustCompile(`^>(?:\s+|$)`)
	// 「闭合式」ATX 标题的行尾标记：`会话标题 #`。
	titleHeadingSuffix = regexp.MustCompile(`\s+#{1,6}$`)
	// 表格行（`| a | b |`）：一旦出现就几乎不可能是标题，直接判残留。
	titleTablePrefix = regexp.MustCompile(`^\|.*\|$`)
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
