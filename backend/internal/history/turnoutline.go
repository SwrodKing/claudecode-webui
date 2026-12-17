package history

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf8"
)

// 整份对话的轮清单（对齐 DSH 的 `turnOutline`）。
//
// ## 为什么要它
//
// 分页之后 `Transcript.Lines` 只是尾部窗口，而刻度条、轮号、跳转都还在。没有一份
// **整份**的轮清单，用户只能看见已加载的那几轮——更早的对话在界面上等于不存在，
// 而它明明还在磁盘上。
//
// ## 判据与前端同口径
//
// 「哪些行是轮首」有三份实现必须对齐（后端摘要扫描、后端轮清单、前端 `isPromptRow`）：
// **工具回包、压缩续接提示、sidechain、CLI 注入行都不算新一轮**。判据用错的表现是
// 「有工具调用的那一轮被切成好几段」，界面上一轮变成多轮、用量也分摊错。
//
// 这里刻意**不复用** `injectionScanner` 的 `turnStart` 计数：那个只在「该收这一轮」
// 时推进 `sets`，而轮清单要**所有**轮（含更早的）。两份逻辑都从同一个
// `isTurnStartRow` 出发，口径只有一份。

// 预览的长度上限。
//
// 与 DSH 同一个量级（它那边是提问 50 / 回答 120 字符）：刻度条的悬停卡片就那么宽，
// 再长也读不完，而清单是**随每次回放都下发**的东西，长度直接乘轮数。
const (
	turnPromptMax = 50
	turnReplyMax  = 120
)

// turnCollector 跟着一次扫描累积轮清单。
//
// 它**不吃正文**：只留每轮提问的首行与最后一条助手正文的首行，正文用完就丢——
// 一份转录里正文有几十 MB，留一份等于把外置图片省下的又还回去。
type turnCollector struct {
	turns []TurnOutline
	// cur 是当前这一轮在 turns 里的下标；-1 表示还没见到任何轮首。
	cur int
	// pendingReply 是这一轮**最新**一条助手正文的预览（轮到结尾时落定）。
	//
	// 为什么是「最新」而不是「第一条」：一轮里模型可能先说一句过渡话再干活，
	// 用户想从清单里认出来的是**它到底答了什么**。DSH 的 `turnOutline` 也是
	// `findLast` 语义，两边一致。
	pendingReply string
}

func newTurnCollector() *turnCollector {
	return &turnCollector{cur: -1}
}

// turnStart 在一条轮首行上开一轮。`seq` / `row` 是这一轮在整份回放坐标系里的位置。
//
// `seq` 用的是**回放序号**（`Lines` 在全量扫描里的下标），不是物理行号：前端拿它
// 减去窗口起点就能定位，而物理行号里夹着被过滤的行，两者差 2 倍以上（见
// `Transcript.Rows` 的注释）。
func (c *turnCollector) turnStart(seq, row int) {
	c.settleReply()
	c.turns = append(c.turns, TurnOutline{Index: len(c.turns), Seq: seq, Row: row})
	c.cur = len(c.turns) - 1
}

// setPrompt 记下这一轮的提问预览；只认第一条（同轮后续的用户消息是插话）。
func (c *turnCollector) setPrompt(text string) {
	if c.cur < 0 {
		return
	}
	if c.turns[c.cur].Prompt != "" {
		return
	}
	c.turns[c.cur].Prompt = truncatePreview(text, turnPromptMax)
}

// noteTool 记一次工具调用（`tool_use` 块）。
//
// `agent` 为真时同时算一个子代理（`Agent` / `Task` 调用，与前端 `subagentsOnly`
// 同一判据）。这两个计数是**整份扫描**的副产物，与回放窗口无关——分页之后窗口外
// 那几轮一条行都没有，前端算不出它们，界面上就变成「3 次工具 · 3 个子代理」但
// 步骤列不出来（用户截图报的正是这个）。
func (c *turnCollector) noteTool(agent bool) {
	if c.cur < 0 {
		return
	}
	c.turns[c.cur].Tools++
	if agent {
		c.turns[c.cur].Subagents++
	}
}

// countTools 从一条 assistant 行里数出 `tool_use` 块（顺带认出 Agent 调用）。
//
// 解析失败或没有 tool_use 就什么都不做——这条路径每行都会走，不能因为一行坏 JSON
// 就中断整份扫描。
func (c *turnCollector) countTools(line []byte) {
	if c.cur < 0 {
		return
	}
	// 粗筛：绝大多数 assistant 行是纯正文。
	if !bytes.Contains(line, []byte(`"tool_use"`)) {
		return
	}
	var probe struct {
		Message struct {
			Content []struct {
				Type string `json:"type"`
				Name string `json:"name"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &probe) != nil {
		return
	}
	for _, b := range probe.Message.Content {
		if b.Type != "tool_use" {
			continue
		}
		// `Agent` / `Task` 是子代理工具（与前端 `isAgentToolName` 同一份口径）。
		c.noteTool(b.Name == "Agent" || b.Name == "Task")
	}
}

// agentCalls 收集整份转录里与子代理有关的**两个事实**：谁发起了、最后到底怎么了。
//
// 为什么要单独收集：`subagentStates` 按 `subagents/*.jsonl` 枚举，而**启动失败**的
// 那次调用根本没有转录目录（CLI 直接回 is_error），于是它永远不在那份清单里。
// 分页又常常把它翻出窗口——两头都够不着，页头的子代理列表就少一条（用户截图报的
// 「子代理列表还是会缺东西」）。
//
// 为什么要**结论**（`agentOutcome`）：子代理的成败只写在 `<task-notification>` 那条
// user 行里（见 `applyTaskNotification`），而它落在哪一页是随机的。翻出窗口之后，
// 前端只能靠 `subagentStates` 的 `finished`，而那是**收尾 ≠ 成功**的保守值——三个
// 早就跑完的子代理全都显示成「已停止」（用户截图：状态灯不是绿的）。与用量、轮清单
// 同一个道理：**结论是整份文件的投影，不该随分页漂移**。
//
// 两者都只在这一趟全扫里顺手收（`scanTranscript` 本来就要读完整份文件）。
type agentCalls struct {
	calls []agentCallRef
	// outcomes 是每个子代理**最后一条**通知的结论，键是 task-id（= agentId）。
	//
	// 后到的覆盖先到的：同一个子代理可以失败一次、被 `SendMessage` 续上之后再成功
	// （实测 a543aa… 08:01 failed → 08:06 completed），两条通知都要认，最后一条才算。
	outcomes map[string]agentOutcome
	// skillCalls 缓存 `Skill` 工具的 tool_use（id → 技能名与发起时刻）。
	//
	// `context: fork` 的技能由 CLI 跑成一个真正的子代理（`task_type: local_agent`）
	// 并把转录写进 `subagents/agent-<id>.jsonl`，但它的 **meta.json 不带 toolUseId /
	// description**，主转录里也没有 Agent 工具调用——能把 `agentId` 对回那张 `Skill`
	// 卡片的唯一线索是 tool_result 上的 `toolUseResult`（`status: "forked"`,
	// `agentId`）。先记下 tool_use，等 tool_result 来时按 `tool_use_id` 认领。
	skillCalls map[string]skillCallRef
}

type skillCallRef struct {
	skill     string
	startedAt int64
}

type agentCallRef struct {
	toolUseID   string
	description string
	// agentID 只有 forked skill 才有：tool_result 的 `toolUseResult` 直接给了
	// agentId（= task_id），而 meta.json 里没有 tool_use_id，匹配只能靠它。
	agentID string
	// forkedSkill 表示这是 `Skill`（context: fork）跑出来的子代理。没有转录目录时
	// 不能按「启动失败」造一条失败卡——CLI 明明跑完了，只是转录文件不在。
	forkedSkill bool
	// startedAt 是那条 `tool_use` 所在行的时刻（unix 毫秒）。
	//
	// 前端的占位卡以前拿「这一页最后一行」当发起时刻，于是运行时长算成 0 秒
	// （截图里的 `41.7M/0s`）。真实时刻只在主转录的这条行上。
	startedAt int64
}

// agentOutcome 是一条 `<task-notification>` 给出的结论。
type agentOutcome struct {
	toolUseID string
	// status 是通知里的原词：completed / failed / stopped / killed …
	// 归一化交给前端（`NOTIFY_STATUS` 那张表在那边，实时与回放共用）。
	status string
}

func (a *agentCalls) observe(line []byte) {
	// 通知的**结论**：整条消息就是一段扁平 XML（见 isTaskNotification）。
	//
	// 粗筛放在最前面：绝大多数行不含这个子串，省掉一次整行 JSON 解码。
	if bytes.Contains(line, []byte("<task-notification>")) {
		a.observeNotification(line)
	}
	// forked skill 的 tool_result：结构化字段 `toolUseResult` 带着 status/agentId。
	// 粗筛只认这个键名，绝大多数行（tool_result 的普通回包）不触发解码。
	if bytes.Contains(line, []byte(`"toolUseResult"`)) || bytes.Contains(line, []byte(`"tool_use_result"`)) {
		a.observeToolResult(line)
	}
	if !bytes.Contains(line, []byte(`"tool_use"`)) {
		return
	}
	var probe struct {
		Type      string `json:"type"`
		Timestamp string `json:"timestamp"`
		Message   struct {
			Content []struct {
				Type  string `json:"type"`
				Name  string `json:"name"`
				ID    string `json:"id"`
				Input struct {
					Description string `json:"description"`
					Skill       string `json:"skill"`
					Command     string `json:"command"`
				} `json:"input"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &probe) != nil || probe.Type != "assistant" {
		return
	}
	var at int64
	if ts, err := time.Parse(time.RFC3339Nano, probe.Timestamp); err == nil {
		at = ts.UnixMilli()
	}
	for _, b := range probe.Message.Content {
		if b.Type != "tool_use" {
			continue
		}
		switch b.Name {
		case "Agent", "Task":
			a.calls = append(a.calls, agentCallRef{
				toolUseID:   b.ID,
				description: b.Input.Description,
				startedAt:   at,
			})
		case "Skill":
			if a.skillCalls == nil {
				a.skillCalls = make(map[string]skillCallRef)
			}
			name := b.Input.Skill
			if name == "" {
				name = b.Input.Command
			}
			a.skillCalls[b.ID] = skillCallRef{skill: name, startedAt: at}
		}
	}
}

// observeToolResult 从 tool_result 的结构化 `toolUseResult` 里认出 forked skill 子代理。
//
// CLI 2.1.351+ 对 `context: fork` 的技能会回一条：
//
//	{"status":"forked","agentId":"a386…","commandName":"code-review","success":true}
//
// 它不写 meta.json 的 toolUseId/description，主转录里也没有 Agent 调用，所以这是
// 唯一能把 `subagents/agent-<agentId>.jsonl` 挂回 `Skill` 卡片的线索。漏掉它的
// 表现是：刷新之后那张卡片没有子代理信息，`seedMissingSubagents` 又补出一张
// 假 Agent 卡（标题「创建子智能体 子代理」、状态「已停止」、耗时 00:00）。
func (a *agentCalls) observeToolResult(line []byte) {
	var probe struct {
		Type             string          `json:"type"`
		Timestamp        string          `json:"timestamp"`
		ToolUseResult    json.RawMessage `json:"toolUseResult"`
		ToolUseResultAlt json.RawMessage `json:"tool_use_result"`
		Message          struct {
			Content []struct {
				Type      string          `json:"type"`
				ToolUseID string          `json:"tool_use_id"`
				IsError   bool            `json:"is_error"`
				Content   json.RawMessage `json:"content"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &probe) != nil || probe.Type != "user" {
		return
	}
	raw := probe.ToolUseResult
	if len(raw) == 0 {
		raw = probe.ToolUseResultAlt
	}
	if len(raw) == 0 {
		return
	}
	var res struct {
		Status      string `json:"status"`
		AgentID     string `json:"agentId"`
		CommandName string `json:"commandName"`
		Success     *bool  `json:"success"`
	}
	if json.Unmarshal(raw, &res) != nil || res.Status != "forked" || res.AgentID == "" {
		return
	}
	toolUseID := ""
	isError := false
	resultText := ""
	for _, b := range probe.Message.Content {
		if b.Type == "tool_result" {
			toolUseID = b.ToolUseID
			isError = b.IsError
			resultText = extractText(b.Content)
			break
		}
	}
	call := a.skillCalls[toolUseID]
	startedAt := call.startedAt
	if startedAt == 0 {
		if ts, err := time.Parse(time.RFC3339Nano, probe.Timestamp); err == nil {
			startedAt = ts.UnixMilli()
		}
	}
	name := res.CommandName
	if name == "" {
		name = call.skill
	}
	description := ""
	if name != "" {
		description = "/" + strings.TrimPrefix(name, "/")
	}
	// 状态：失败优先；后台启动（fork 默认后台）只是「已启动」，不是完成；
	// 其余（前台 fork 完成才回 tool_result）记 completed。
	status := "completed"
	if isError || (res.Success != nil && !*res.Success) {
		status = "failed"
	} else if strings.Contains(strings.ToLower(resultText), "running in the background") {
		status = "running"
	}
	if a.outcomes == nil {
		a.outcomes = make(map[string]agentOutcome)
	}
	a.outcomes[res.AgentID] = agentOutcome{toolUseID: toolUseID, status: status}
	a.calls = append(a.calls, agentCallRef{
		toolUseID:   toolUseID,
		agentID:     res.AgentID,
		description: description,
		forkedSkill: true,
		startedAt:   startedAt,
	})
}

// observeNotification 从一条 `<task-notification>` user 行里读出这次任务的结论。
//
// **只认 user 行里「整条消息就是这一个块」的那种**（`isTaskNotification` 同一份判据）：
// 同一种 XML 也会以 `attachment/queued_command` 的形态出现在被 `absorbed_mid_turn`
// 吸收的通知里，那是同一条通知的**没开轮**副本、结论相同，多认一遍也无害；但用户
// 正文里顺口贴了这段 XML 时绝不能当成结论——判据里的「整条消息」限定挡的正是它。
func (a *agentCalls) observeNotification(line []byte) {
	var l transcriptLine
	if json.Unmarshal(line, &l) != nil {
		return
	}
	var text string
	if l.Type == "user" {
		text = extractText(l.Message.Content)
	} else if l.Type == "attachment" {
		var att struct {
			Attachment struct {
				Type   string          `json:"type"`
				Prompt json.RawMessage `json:"prompt"`
			} `json:"attachment"`
		}
		if json.Unmarshal(line, &att) != nil || att.Attachment.Type != "queued_command" {
			return
		}
		text = extractText(att.Attachment.Prompt)
	}
	if !isTaskNotification(text) {
		return
	}
	taskID := tagText(text, "task-id")
	if taskID == "" {
		return
	}
	if a.outcomes == nil {
		a.outcomes = make(map[string]agentOutcome)
	}
	// 后到的覆盖先到的：同一个子代理可以失败一次、被 `SendMessage` 续上之后再成功。
	a.outcomes[taskID] = agentOutcome{
		toolUseID: tagText(text, "tool-use-id"),
		status:    tagText(text, "status"),
	}
}

// tagText 取 `<tag>…</tag>` 里的文本（任务通知是一份扁平 XML，不需要通用解析器）。
//
// 与前端 `lib/normalize/task.ts` 的 `tagValue` 同一份口径。
func tagText(text, tag string) string {
	open := "<" + tag + ">"
	i := strings.Index(text, open)
	if i < 0 {
		return ""
	}
	rest := text[i+len(open):]
	j := strings.Index(rest, "</"+tag+">")
	if j < 0 {
		return ""
	}
	return strings.TrimSpace(rest[:j])
}

// turnPromptOf 取一条轮首行的**可读提问预览**。
//
// 不能直接用 `lineText`（那是原始正文）：轮首行不一定是人说的话——后台任务结束时
// CLI 会往对话里写一条 `<task-notification>` **普通 user 行**，它同样算一轮的开头。
// 直接取原文的话，轨迹与「还有 N 轮」的悬停卡片里就出现一整段 XML
// （用户截图报过：`<task-notification> <task-id>a9de4b09…`）。
//
// 判据必须与列表摘要 / 前端 `applyUser` 同一份：`userRowText` 已经挡了
// task-notification / 本地命令回显 / 中断标记 / 图片注解，并把 `/goal <条件>`
// 还原成用户敲的那句。这里只是把它套到原始行上。
func turnPromptOf(line []byte) string {
	var l transcriptLine
	if json.Unmarshal(line, &l) != nil {
		return lineText(line)
	}
	if text, ok := userRowText(l); ok {
		return text
	}
	return ""
}

// setReply 记下这一轮**最新**一条助手正文的预览（轮到结尾才落定）。
func (c *turnCollector) setReply(text string) {
	if c.cur < 0 || strings.TrimSpace(text) == "" {
		return
	}
	c.pendingReply = truncatePreview(text, turnReplyMax)
}

// settleReply 把这一轮攒着的回答预览写进清单（开下一轮 / 扫描结束时都调）。
func (c *turnCollector) settleReply() {
	if c.cur < 0 || c.pendingReply == "" {
		return
	}
	c.turns[c.cur].Reply = c.pendingReply
	c.pendingReply = ""
}

// finish 在扫描结束时收尾，返回整份清单。
func (c *turnCollector) finish() []TurnOutline {
	c.settleReply()
	if len(c.turns) == 0 {
		return nil
	}
	return c.turns
}

// truncatePreview 把一段正文压成一行预览：折叠空白、按字符（不是字节）截断。
//
// **按字符截**：中文一个字 3 字节，按字节切会切出半个字（`utf8` 层面就是坏码点，
// 界面上是一个方块）。`strings.Fields` 顺手把换行与连续空格折叠成一个空格。
func truncatePreview(text string, limit int) string {
	flat := strings.Join(strings.Fields(text), " ")
	if flat == "" {
		return ""
	}
	// 按符文数截：中文与 emoji 都算一个。
	if utf8.RuneCountInString(flat) <= limit {
		return flat
	}
	runes := []rune(flat)
	return string(runes[:limit]) + "…"
}

// lineText 从一行 jsonl 的 `message.content` 里取纯文本（字符串或 text 块）。
//
// 与 `extractText` 的区别：那个取的是**完整正文**（列表摘要要全量用于标题），这个
// 只要预览、且容忍任何形态。工具回包里没有 text 块，返回空串——那一轮的回答预览
// 由助手行提供。
func lineText(line []byte) string {
	var probe struct {
		Message struct {
			Content json.RawMessage `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(line, &probe); err != nil {
		return ""
	}
	raw := probe.Message.Content
	if len(raw) == 0 {
		return ""
	}
	// 字符串形态（老格式）。
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return ""
	}
	var b strings.Builder
	for _, block := range blocks {
		if block.Type == "text" {
			b.WriteString(block.Text)
		}
	}
	return b.String()
}
