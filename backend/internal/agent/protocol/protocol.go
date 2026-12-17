// Package protocol 描述 claude CLI 的 stream-json 双向协议。
//
// 协议形态（v2.1.x 实测）：
//   - 双方各以一行一个 JSON 对象（NDJSON）通信，stdin / stdout 各一条管道。
//   - 客户端必须先发 `control_request{initialize}`，否则 CLI 不产出任何消息。
//   - control_request 的 request_id 在**顶层**；control_response 的 request_id
//     嵌在 `response.request_id` 里，不在顶层。
//
// 本包只做编解码与消息构造，不关心进程与会话生命周期。
package protocol

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// 消息类型常量。
const (
	TypeControlRequest  = "control_request"
	TypeControlResponse = "control_response"
	// TypeControlCancelRequest 是「撤回一条还没回包的控制请求」。
	//
	// CLI 用它撤掉自己先前发出的 can_use_tool（用户中断了整轮、另一台设备已经作答、
	// remote worker 接手等）。语义：发送方**立刻停止等待**，并忽略之后到达的同
	// request_id 的 control_response；收到的一方如果能中止就中止，否则把活干完，
	// **对这条取消本身不回包**。
	TypeControlCancelRequest = "control_cancel_request"
	// TypeKeepAlive 是纯心跳（长时间的控制请求期间 CLI 会周期性发），无载荷、可直接丢弃。
	// 不当成未知类型转给前端：它会进入重放缓冲，把真正需要补发的历史挤掉。
	TypeKeepAlive   = "keep_alive"
	TypeUser        = "user"
	TypeAssistant   = "assistant"
	TypeSystem      = "system"
	TypeResult      = "result"
	TypeStreamEvent = "stream_event"
)

// 控制请求子类型。
const (
	SubtypeInitialize        = "initialize"
	SubtypeInterrupt         = "interrupt"
	SubtypeSetModel          = "set_model"
	SubtypeSetPermissionMode = "set_permission_mode"
	SubtypeCanUseTool        = "can_use_tool"
	// 任务控制：子代理 / 后台命令（2.1.325 实测有这两个控制请求）。
	SubtypeStopTask        = "stop_task"
	SubtypeBackgroundTasks = "background_tasks"
	// 远程 MCP 的 OAuth（2.1.333 实测，SDK 侧是 mcpAuthenticate / mcpClearAuth /
	// mcpSubmitOAuthCallbackUrl / mcpReconnect）。
	//
	// 为什么不自己实现 OAuth ：动态客户端注册、PKCE、资源指示器（RFC 8707）、
	// 授权服务器的元数据发现（RFC 8414）全在 CLI 里，我们只负责把 URL 交给浏览器、
	// 把回调地址交回去。凭据落在 $HOME/.claude/.credentials.json 的 mcpOAuth 下，
	// 与本应用无关——我们既不读也不写那个文件。
	SubtypeMCPAuthenticate = "mcp_authenticate"
	SubtypeMCPCallbackURL  = "mcp_oauth_callback_url"
	SubtypeMCPClearAuth    = "mcp_clear_auth"
	SubtypeMCPReconnect    = "mcp_reconnect"
	SubtypeMCPStatus       = "mcp_status"
)

// InitializeRequestID 是初始化握手的固定 request_id，便于日志与排查。
const InitializeRequestID = "ccweb-init"

// Envelope 是一条已解析的协议消息。
type Envelope struct {
	Type    string
	Subtype string
	// RequestID 是 control_request 顶层的 request_id。
	RequestID string
	// RespRequestID 是 control_response.response.request_id。
	RespRequestID string
	// Raw 是原始 JSON，转发给前端时原样透传（未知字段不丢）。
	Raw json.RawMessage
}

type rawEnvelope struct {
	Type      string `json:"type"`
	Subtype   string `json:"subtype"`
	RequestID string `json:"request_id"`
	// control_request 的 subtype 嵌在 request.subtype 里，不在顶层。
	Request *struct {
		Subtype string `json:"subtype"`
	} `json:"request"`
	Response *struct {
		Subtype   string          `json:"subtype"`
		RequestID string          `json:"request_id"`
		Response  json.RawMessage `json:"response"`
	} `json:"response"`
}

// Decode 解析一行 NDJSON。
func Decode(line []byte) (Envelope, error) {
	var r rawEnvelope
	if err := json.Unmarshal(line, &r); err != nil {
		return Envelope{}, fmt.Errorf("protocol: decode envelope: %w", err)
	}
	env := Envelope{
		Type:      r.Type,
		Subtype:   r.Subtype,
		RequestID: r.RequestID,
		Raw:       append(json.RawMessage(nil), line...),
	}
	if r.Type == TypeControlRequest && r.Request != nil && r.Request.Subtype != "" {
		env.Subtype = r.Request.Subtype
	}
	if r.Response != nil {
		env.RespRequestID = r.Response.RequestID
		if env.Subtype == "" {
			env.Subtype = r.Response.Subtype
		}
	}
	return env, nil
}

// ResponseError 取出 control_response 的 error 子类型里的错误文本。
//
// CLI 拒绝一个控制请求时回的是
// `{"type":"control_response","response":{"subtype":"error","request_id":"r1","error":"..."}}`，
// 此时 `response.response` 是空的；只看载荷会把失败当成成功。
func (e Envelope) ResponseError() string {
	var r struct {
		Response *struct {
			Error string `json:"error"`
		} `json:"response"`
	}
	if err := json.Unmarshal(e.Raw, &r); err != nil || r.Response == nil {
		return ""
	}
	return strings.TrimSpace(r.Response.Error)
}

// CancelTarget 取出 control_cancel_request 要撤回的那个 request_id。
//
// 只对 TypeControlCancelRequest 有意义；它**没有回包**，收到就当「这条审批作废」。
func (e Envelope) CancelTarget() string {
	if e.Type != TypeControlCancelRequest {
		return ""
	}
	var r struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(e.Raw, &r); err != nil {
		return ""
	}
	return r.RequestID
}

// ResponsePayload 取出 control_response 里 `response.response` 的载荷。
// 结构形如：
//
//	{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{...}}}
func (e Envelope) ResponsePayload() json.RawMessage {
	var r rawEnvelope
	if err := json.Unmarshal(e.Raw, &r); err != nil || r.Response == nil {
		return nil
	}
	return r.Response.Response
}

// --- 客户端 → CLI 的消息构造 ---

// Initialize 构造初始化控制请求。必须在进程启动后立刻发送。
//
// `agentProgressSummaries: true` 让 CLI 在 `system/task_progress` 里带上 `summary`
// ——子代理列表那一行唯一会变的文字。**它不可靠，但也没有代价**（实测 2.1.330）：
// 摘要由一次额外的模型请求生成，CLI 会把整份子代理上下文 fork 进去、提示词写死
// "Do not use tools"；自建中转上的模型经常无视这句直接调工具，那一次请求就白花、
// `summary` 一整个子代理跑下来一条都没有（实测 `deepseek-v4.1-flash` 4 次尝试全空）。
// 所以界面**不能只靠它**：`task_progress` 一直带着 `description` + `last_tool_name`
// （CLI 自己的活动描述，随每次工具调用变、不花请求），那条才是兜底。
//
// 它只在 initialize 里声明、没有对应的环境变量，而且必须先于首条消息发出。
func Initialize(requestID string) []byte {
	if requestID == "" {
		requestID = InitializeRequestID
	}
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request": map[string]any{
			"subtype": SubtypeInitialize,
			"hooks":   nil,
			"agents":  nil,
			// 子代理列表的一行进度摘要（见上面的注释：尽力而为）。
			"agentProgressSummaries": true,
		},
	})
}

// Attachment 是一条随用户消息发送的文件。
type Attachment struct {
	Name      string
	MediaType string
	Data      []byte
	// Size 是字节数。`Data` 可能为空（发送时只带内容地址引用、字节留在附件存储里），
	// 那时路径引用文案里的「N bytes」要靠它，不能调 `len(Data)`。
	//
	// 0 表示调用方没给，退回 `len(Data)`（老内联形态）。
	Size int64
	// Path 是这份字节在服务端附件目录里的**可读落盘路径**（`files/<sha>/<原名>`）。
	//
	// 非空时，附件**不再内联内容**，改成给模型一条路径指令（见
	// `fileHandleText`）——模型自己去 `Read`，省下这一次的上下文。
	// 空表示「没有可读副本」，退回内联（老部署、或建别名失败时）。
	//
	// **光栅图片（png/jpeg/gif/webp）不走这条路**：它们走原生 image block，
	// 模型直接看到，比「先 Read 一次」好得多（对齐 dsh 的分工）。
	Path string
}

// UserText 构造一条纯文本用户消息。
func UserText(text string) []byte {
	return UserMessage(text, nil)
}

// UserMessage 构造带附件的用户消息（不带投递语义，CLI 按默认的 next 处理）。
func UserMessage(text string, attachments []Attachment) []byte {
	return UserMessageWith(text, attachments, PromptOptions{})
}

// PromptOptions 是写进 stdin 的用户帧的可选字段；零值表示两个都不写。
type PromptOptions struct {
	// Priority 控制「回合进行中写入的消息」什么时候被读到：
	//   ""      = next：本轮的工具调用结束后就读（同一回合）
	//   "later" = 等本轮结束，作为新的一轮
	//   "now"   = 立刻：能后台化的工具被挪到后台、消息并入本轮（需要 Human）
	Priority string
	// Human 写 origin:{kind:"human"}，告诉 CLI 这是用户亲手打的，而不是 SDK
	// 注入的上下文。它还会让「需要人类提示词」的检查（如 ultracode 关键字）认这条消息。
	Human bool
	// ClientUUID 让这条消息在 CLI 回显时能被认回来（配合 `--replay-user-messages`）。
	//
	// **它是插话回放的唯一依据**：转录里 `priority=now` 与排队投递的消息字段完全
	// 相同（实测 2.1.330），什么都区分不出来；而回显帧带的 `uuid` 与转录里那条
	// user 行的 `uuid` 是**同一个值**（实测）。所以写 stdin 时先自己生成一个，
	// 回显时按它判定「这条是插话」，再记进 interjections.jsonl。
	ClientUUID string
}

// ReplayUserUUID 返回一条**回显**用户消息的 uuid；不是回显帧时返回空串。
//
// `--replay-user-messages` 把客户端写进 stdin 的消息原样回显一遍，帧上带
// `isReplay: true` 与客户端给的 `uuid`（实测 2.1.330）。用的是我们自己生成的
// uuid 而不是 CLI 的 promptId，因为 promptId 只有落盘时才有，写 stdin 那一刻
// 还不知道。
func ReplayUserUUID(raw json.RawMessage) string {
	var m struct {
		Type     string `json:"type"`
		IsReplay bool   `json:"isReplay"`
		UUID     string `json:"uuid"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	if m.Type != TypeUser || !m.IsReplay {
		return ""
	}
	return strings.TrimSpace(m.UUID)
}

// UserMessageWith 构造带附件与投递语义的用户消息。
//
// 图片走 Anthropic 的 image content block，PDF 走 document block；
// 文本文件在服务端解码后作为 text block 附在提示词后面。这样 CLI 与
// 上游 API 都按原生多模态消息处理，不需要把文件塞进 JSON 字符串。
// fileHandleText 是「文本类附件走路径引用」时模型看到的那段文字。
//
// 措辞对齐 dsh 的 `fileHandleText`（`dsh-llm/src/content.ts`），要点四条，缺一条
// 模型就会做错事：
//  1. **名字 + 字节数 + digest 前缀**：让它能判断这份文件是不是自己要的（同一次
//     上传多个同名文件时，靠 digest 区分）。
//  2. **明确说「用你的文件工具去读」**：不写的话模型倾向于「我已经看过这个文件了」
//     直接开始答——而这正是内联时代留下的习惯。
//  3. **明确说「要改就先复制到可写位置」**：附件目录是只读副本，直接改会污染
//     别的对话引用的同一份字节（内容寻址，一份字节可能被多条对话引用）。
//  4. **明确说「没读之前不要声称读过」**：这是 dsh 那句 `never claim to have
//     inspected it before reading` 的直译，实测能明显减少凭空描述文件内容。
func fileHandleText(name string, size int64, path string) string {
	quoted := func(s string) string { return strconv.Quote(s) }
	return fmt.Sprintf(
		"[File %s (%d bytes): a verbatim read-only copy is saved at %s. "+
			"Read that path with your file tools when its contents are needed; "+
			"copy it to a writable location before modifying it. "+
			"Do not claim to have inspected it before reading.]",
		quoted(name), size, quoted(path),
	)
}

// imageHandleText 是「图片原样内联之后」附在它旁边的那条只读路径说明。
//
// 措辞对齐 dsh 的 `normalizedAccessText`（`dsh-llm/src/content.ts`），但有一处
// **刻意的差异**：dsh 会写「may be resized or re-encoded」「Source dimensions,
// format, and byte size may differ」——因为它存的是归一化（重新编码过）的副本。
// 我们存的是**逐字节原样**，所以那句不能抄：抄过来就是让模型怀疑自己看到的图与
// 磁盘上的不是同一张，而实际上一模一样。
//
// 三条信息缺一不可：
//  1. **这是一张已经看到的图**（`an image you can already see above`）：不写的话
//     模型会把这条当「还有一张图要读」，多跑一次 Read 去看自己已经看过的东西；
//  2. **磁盘路径 + 委派时必须写进提示**：模型改图要用它；而**交给子代理时那句
//     「把路径写进委派提示」不能省**——子代理不共享主对话的消息历史，image block
//     它根本看不到，只剩一个孤立路径它就什么都找不到。实测（子代理读这个路径）：
//     路径本身可读、目录也可列，但前提是提示里真的带上了它。
//  3. **要改先复制**：附件目录是只读副本，直接改会污染别的对话引用的同一份字节。
func imageHandleText(name, path, mediaType string) string {
	quoted := func(s string) string { return strconv.Quote(s) }
	return fmt.Sprintf(
		"[Original file for the image above: %s (%s), a verbatim read-only copy saved at %s. "+
			"You can already see the image itself; do not read it again to view it. "+
			"Use that path when you need to modify it (copy it to a writable location first). "+
			"When delegating image work, include this path in the delegation prompt: "+
			"subagents do not see this conversation's images, and only subagents sharing "+
			"this execution environment can read it.]",
		quoted(name), mediaType, quoted(path),
	)
}

func UserMessageWith(text string, attachments []Attachment, opt PromptOptions) []byte {
	content := make([]map[string]any, 0, len(attachments)+1)
	if text != "" {
		content = append(content, map[string]any{"type": "text", "text": text})
	}
	for _, a := range attachments {
		mediaType := strings.ToLower(strings.TrimSpace(a.MediaType))
		size := a.Size
		if size == 0 {
			size = int64(len(a.Data))
		}
		switch {
		case mediaType == "image/png" || mediaType == "image/jpeg" || mediaType == "image/gif" || mediaType == "image/webp":
			// 光栅图片：**原生 image block（模型直接看到）+ 一条只读路径**（对齐 dsh）。
			//
			// 为什么不是「只给路径」：图片有原生 vision 通道，改成一串路径等于让模型
			// 先 Read 一次再看图——多花一轮，而且部分模型的 Read 图片效果还不如原生
			// vision。dsh 的 `dsh-llm/src/content.ts` 把这条写得很明白：文件必须投影
			// 成文本，因为它 *"no provider receives file blocks natively"*；图片相反，
			// 所以它保留 image block，**额外**附一条 `normalizedAccessText`。
			//
			// 加那条路径换来的能力：模型能改图（复制到可写位置再处理）、能把它交给
			// 子代理（子代理共享执行环境，但看不到主对话里的 image block）。
			//
			// **白名单只认这四种**：CLI 的 image block 只接受这四种（`ImageMediaType`），
			// 其余 `image/*`（svg / bmp / tiff…）走下面 default 的路径引用，不塞进原生块。
			content = append(content, map[string]any{
				"type": "image",
				"source": map[string]any{
					"type":       "base64",
					"media_type": mediaType,
					"data":       base64.StdEncoding.EncodeToString(a.Data),
				},
			})
			if a.Path != "" {
				content = append(content, map[string]any{
					"type": "text",
					"text": imageHandleText(a.Name, a.Path, mediaType),
				})
			}
		case mediaType == "application/pdf":
			// PDF：**有可读路径就走路径引用，没有才内联 document block**。
			//
			// 与图片相反的理由是体积：PDF 内联进上下文就是几万 token，而模型多数时候
			// 只需要读其中几页。给路径之后它按需 `Read`（还能只读一段），比一次把整本
			// 塞进去划算得多。
			if a.Path != "" {
				content = append(content, map[string]any{
					"type": "text",
					"text": fileHandleText(a.Name, size, a.Path),
				})
				continue
			}
			content = append(content, map[string]any{
				"type": "document",
				"source": map[string]any{
					"type":       "base64",
					"media_type": mediaType,
					"data":       base64.StdEncoding.EncodeToString(a.Data),
				},
			})
		default:
			// 其余一切（文本、压缩包、二进制、视频…）：有可读落盘路径就给路径，让模型
			// 自己 Read / 用 bash 处理；没有才内联。
			//
			// **这是与 dsh 对齐的那一步**（`dsh-llm/src/content.ts` 的 `fileHandleText`）：
			// 内联把整份文件塞进上下文，一次就占掉几千 token，而模型多数时候只需要
			// 读其中一段。给路径 + 一条明确指令之后，模型按需读。
			//
			// 为什么不是「总是给路径」：老部署的附件目录可能不在 `--add-dir` 里
			// （模型读不到），那时给路径就是给一个必然 ENOENT 的指令——不如内联。
			// 判据由调用方决定（`Path` 为空即内联），这里只认 `Path`。
			if a.Path != "" {
				content = append(content, map[string]any{
					"type": "text",
					"text": fileHandleText(a.Name, size, a.Path),
				})
				continue
			}
			name := strings.NewReplacer("\"", "'", "\n", " ", "\r", " ").Replace(a.Name)
			content = append(content, map[string]any{
				"type": "text",
				"text": fmt.Sprintf("<file name=%q>\n%s\n</file>", name, string(a.Data)),
			})
		}
	}
	if len(content) == 0 {
		content = append(content, map[string]any{"type": "text", "text": text})
	}
	frame := map[string]any{
		"type":       TypeUser,
		"session_id": nil,
		"message": map[string]any{
			"role":    "user",
			"content": content,
		},
		"parent_tool_use_id": nil,
	}
	if opt.Priority != "" {
		frame["priority"] = opt.Priority
	}
	if opt.Human {
		frame["origin"] = map[string]any{"kind": "human"}
	}
	// uuid 由宿主给：CLI 会把它原样写进转录与回显帧（实测 2.1.330）。
	if opt.ClientUUID != "" {
		frame["uuid"] = opt.ClientUUID
	}
	return mustMarshal(frame)
}

// ControlRequest 构造一个无参控制请求（interrupt 等）。
func ControlRequest(requestID, subtype string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request":    map[string]any{"subtype": subtype},
	})
}

// SetModel 构造切换模型的控制请求。
func SetModel(requestID, model string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request":    map[string]any{"subtype": SubtypeSetModel, "model": model},
	})
}

// InitPermissionMode 从 initialize 回包里取会话启动时的权限模式。
//
// 字段名与 system 消息不同：initialize 回包是 snake_case 的
// current_permission_mode，system/status 与 system/init 是 camelCase 的 permissionMode。
func InitPermissionMode(payload []byte) string {
	var init struct {
		CurrentPermissionMode string `json:"current_permission_mode"`
	}
	if err := json.Unmarshal(payload, &init); err != nil {
		return ""
	}
	return init.CurrentPermissionMode
}

// PermissionModeOf 从 CLI 的 system 消息里取当前权限模式。
//
// 两个来源都带这个字段：切模式回包之后的 system/status，以及每个回合的
// system/init。界面上的「当前模式」以它为准，不要自己记一份可能过期的状态。
func PermissionModeOf(raw []byte) (string, bool) {
	var msg struct {
		Type           string `json:"type"`
		PermissionMode string `json:"permissionMode"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return "", false
	}
	if msg.Type != TypeSystem || msg.PermissionMode == "" {
		return "", false
	}
	return msg.PermissionMode, true
}

// SessionIDOf 取出 `system/init` 里的 session_id。
//
// 这是**CLI 当前实际在用的会话 id**。正常运行期间它等于 `--session-id` 传进去的值；
// `/clear` 之后变成另一个（CLI 新开一份转录），上层据此迁移对话元数据。
//
// **不要拿 `conversation_reset.new_conversation_id` 代替它**：实测两者是不同的 UUID，
// 且 new_conversation_id 在磁盘上没有对应转录（2.1.329）。
func SessionIDOf(raw []byte) (string, bool) {
	var msg struct {
		Type      string `json:"type"`
		Subtype   string `json:"subtype"`
		SessionID string `json:"session_id"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return "", false
	}
	if msg.Type != TypeSystem || msg.Subtype != "init" || msg.SessionID == "" {
		return "", false
	}
	return msg.SessionID, true
}

// SessionTitleOf 取出 `system/session_title_changed` 里的会话名。
//
// 这条帧来自**别处改了名字**：终端里的 `/rename`、IDE 插件、`--name` 参数，
// 或者别的客户端发的 rename_session。CLI 的注释写明它「announces the session's
// name, not an AI-generated title」——自动 AI 标题在这条流上根本不会出现
// （实测 2.1.329：`-p` stream-json 模式跑完整轮，既不写 ai-title 行，也不发这条帧）。
//
// 同名的重复帧是正常现象（CLI 明确要求按「没变化」处理），去重由调用方做。
func SessionTitleOf(raw []byte) (string, bool) {
	var msg struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
		Title   string `json:"title"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return "", false
	}
	if msg.Type != TypeSystem || msg.Subtype != "session_title_changed" || msg.Title == "" {
		return "", false
	}
	return msg.Title, true
}

// IsTurnInit 判断一条 system 消息是不是「一轮开始」的 init。
//
// 它不只在进程启动时出现：回合进行中写进 stdin 的用户消息（插话）如果没赶上本轮，
// CLI 会在 result 之后再发一条 init，把那条消息当成新的一轮跑。会话据此把状态重新
// 标成 busy，否则界面会在那一整轮里显示「空闲」。
func IsTurnInit(raw []byte) bool {
	var msg struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	return msg.Type == TypeSystem && msg.Subtype == "init"
}

// QueuedTurnCount 读出 result 里的 `queued_turn_count`：这条 result 收尾时，
// CLI 手上还压着几条**用户发起的**消息等着跑（实测 2.1.337）。
//
// 它是「这一轮完了，但下一轮马上开始」的**唯一**可靠信号，恰好是插话打断当前回合时
// 那条 result 的形状：
//
//	插话落在模型正在写正文/思考时  →  {"is_error":true,
//	                                   "subtype":"error_during_execution",
//	                                   "terminal_reason":"aborted_streaming",
//	                                   "queued_turn_count":1}
//	用户自己按 Esc                  →  同上，但 "queued_turn_count":0
//
// 两者其余字段逐字相同（连 `errors` 里那条 `[ede_diagnostic] result_type=user` 都一样），
// 所以任何按 `is_error` / subtype / 诊断文本做的判定都**必然**把插话的交棒当成用户停手
// （界面先闪一下「已完成」再被紧随其后的 init 推翻，实测约 1 秒）。
//
// 同理适用于 `terminal_reason: aborted_tools`（插话落在工具调用之间、命令被挪到后台）
// 与 `success`（正常收尾但队列里还压着消息）—— 只要是「后面还排着用户的消息」，
// 这一轮就不是终点。
func QueuedTurnCount(raw []byte) int {
	var msg struct {
		Type            string `json:"type"`
		QueuedTurnCount int    `json:"queued_turn_count"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return 0
	}
	if msg.Type != TypeResult || msg.QueuedTurnCount <= 0 {
		return 0
	}
	return msg.QueuedTurnCount
}

// IsTaskEvent 判断一条 system 消息是不是后台任务的生命周期事件。
//
// 这几种 subtype 描述的是「一个后台任务」（子代理、后台命令、MCP 调用），
// 它们和一条普通的 cli 消息走同一条流，但带着 task_id 与状态——会话据此维护
// 「现在还能中止哪些任务」的表（见 Session.LiveTasks）。
func IsTaskEvent(raw []byte) bool {
	var msg struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	if msg.Type != TypeSystem {
		return false
	}
	switch msg.Subtype {
	case "task_started", "task_progress", "task_updated", "task_notification":
		return true
	}
	return false
}

// IsTaskNotificationOf 判断这条 system 消息是不是「某个后台任务已经结束」的通知，
// 且结束状态在给定的那些里。
//
// 为什么会话层需要它：`task_notification` 到来说明 CLI **已经开了一轮新的**去回答
// 那个回报（帧序：notification → background_tasks_changed → 新 init → 正文 → result，
// 实测 2.1.330）。上一轮的 result 早把状态标成 ready，init 又晚几帧——中间那段空档里
// 界面会把唤醒轮已经吐出来的正文当成「收尾」，把思考与工具折起来（截图复现过）。
// 所以这一帧才是「新一轮开始」最早、也最直接的信号。
//
// **「开了一轮」只对 completed / failed 成立**。`stopped` 不是：
//   - 来自 `stop_task`（用户点停止）
//   - 来自「上个会话残留任务」的补发
//
// 实测 2.1.337 两种都只发 task_updated / task_notification / background_tasks_changed，
// 之后**没有新 init、没有正文、没有 result**。调用方若把 stopped 也当成「开了一轮」，
// 状态会推进 busy 后永远等不到收尾。外部 kill 掉进程报的是 failed，那条仍会正常开新轮。
//
// 只认真正结束的状态：`task_progress` 之类进行中的事件不是唤醒。
// 状态缺失时按「不知道」处理，返回 false——宁可晚几帧认 init，也别把进行中的进度帧
// 当成新一轮开始。
func IsTaskNotificationOf(raw []byte, statuses ...string) bool {
	var msg struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
		Status  string `json:"status"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	if msg.Type != TypeSystem || msg.Subtype != "task_notification" || msg.Status == "" {
		return false
	}
	for _, want := range statuses {
		if msg.Status == want {
			return true
		}
	}
	return false
}

// HookRef 是一个正在跑的 hook：`ID` 用于配对 `hook_started` / `hook_response`，
// `Name` 是给人看的名字（`PostToolUse:Read`、`SessionStart`……）。
//
// 两个都要留着：只留 id 的话界面上会显示一串 UUID（`hook 19d74da8-…-ee8e79d1b7e4
// 正在跑`），用户认不出那是哪个 hook；只留名字的话并行跑两个同名 hook 时摘不掉。
type HookRef struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// LocalBusy 是「CLI 在自己的进程里干活、没在等上游」的状态（`system/status` 的压缩态
// 与 hook 的开始/结束）。
//
// 为什么需要它：`system.snapshot` 要回答「现在到底在等谁」。压缩期间 CLI 只发一条
// `status: compacting` 就安静了（实测一次手动压缩 25.3 秒），这段时间既不是「模型在
// 想」也不是「上游没声」。前端只按「最后一条帧」判断沉默，压缩途中刷新页面就完全
// 拿不到这个状态——于是界面照样误报「上游没有响应」。
//
// 只解析结构化字段（都是 bool 与两次 hook id），不涉及日志。
type LocalBusy struct {
	// Status 是 `system/status` 的 status 值（`compacting` / `requesting` / `null`）。
	Compacting bool `json:"compacting"`
	// Hooks 是正在跑的 hook（`hook_started` 之后、`hook_response` 之前）。
	Hooks []HookRef `json:"hooks,omitempty"`
}

// CompactStatusOf 读 `system/status` 的 status 值；不是这条消息时 ok 为 false。
func CompactStatusOf(raw []byte) (status string, null bool, ok bool) {
	var msg struct {
		Type    string          `json:"type"`
		Subtype string          `json:"subtype"`
		Status  json.RawMessage `json:"status"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return "", false, false
	}
	if msg.Type != TypeSystem || msg.Subtype != "status" {
		return "", false, false
	}
	if len(msg.Status) == 0 || string(msg.Status) == "null" {
		return "", true, true
	}
	var s string
	if err := json.Unmarshal(msg.Status, &s); err != nil {
		return "", false, true
	}
	return s, false, true
}

// HookRefOf 读 hook 生命周期帧的 id / 名字与 subtype；不是这类帧时 ok 为 false。
func HookRefOf(raw []byte) (id, name, subtype string, ok bool) {
	var msg struct {
		Type     string `json:"type"`
		Subtype  string `json:"subtype"`
		HookID   string `json:"hook_id"`
		HookName string `json:"hook_name"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return "", "", "", false
	}
	if msg.Type != TypeSystem || (msg.Subtype != "hook_started" && msg.Subtype != "hook_response") {
		return "", "", "", false
	}
	return msg.HookID, msg.HookName, msg.Subtype, true
}

// SetPermissionMode 构造切换权限模式的控制请求。
func SetPermissionMode(requestID, mode string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request":    map[string]any{"subtype": SubtypeSetPermissionMode, "mode": mode},
	})
}

// Allow 回包：允许本次工具调用。updatedInput 为空则使用原始输入。
func Allow(requestID string, updatedInput json.RawMessage) []byte {
	return AllowWith(requestID, updatedInput, nil)
}

// AllowWith 回包：允许本次调用，并可附带 updatedPermissions（把规则/模式写回设置）。
// updatedPermissions 来自 permission_suggestions 里的 addRules / setMode 项，
// 直接透传即可；这是前端「始终允许」「切到自动编辑」两个按钮的实现基础。
func AllowWith(requestID string, updatedInput, updatedPermissions json.RawMessage) []byte {
	resp := map[string]any{"behavior": "allow"}
	if len(updatedInput) > 0 {
		resp["updatedInput"] = updatedInput
	}
	if len(updatedPermissions) > 0 {
		resp["updatedPermissions"] = updatedPermissions
	}
	return controlResponse(requestID, resp)
}

// Deny 回包：拒绝本次工具调用，message 会作为拒绝理由回给模型。
func Deny(requestID, message string) []byte {
	resp := map[string]any{"behavior": "deny"}
	if message != "" {
		resp["message"] = message
	}
	return controlResponse(requestID, resp)
}

// Unsupported 回包：对不认识的子类型统一回错，让 CLI 自行降级而不是干等。
func Unsupported(requestID string) []byte {
	return mustMarshal(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "error",
			"request_id": requestID,
			"error":      "unsupported control request subtype",
			"error_code": "unsupported_request",
		},
	})
}

func controlResponse(requestID string, payload map[string]any) []byte {
	return mustMarshal(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "success",
			"request_id": requestID,
			"response":   payload,
		},
	})
}

func mustMarshal(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		// 这里的输入全部是 map[string]any / 字符串，不会失败；真失败了也没有可恢复路径。
		panic("protocol: marshal: " + err.Error())
	}
	return b
}

// PermissionRequest 是 can_use_tool 控制请求的载荷。
type PermissionRequest struct {
	RequestID   string          `json:"request_id"`
	Subtype     string          `json:"subtype"`
	ToolName    string          `json:"tool_name"`
	DisplayName string          `json:"display_name"`
	Description string          `json:"description"`
	Input       json.RawMessage `json:"input"`
	BlockedPath string          `json:"blocked_path"`
	ToolUseID   string          `json:"tool_use_id"`
	// AgentID 非空表示这次调用发生在子代理内部（实测 2.1.325 带 agent_id，不带 parent_tool_use_id）。
	AgentID string `json:"agent_id"`
	// PermissionSuggestions 原样透传给前端，由前端渲染成「始终允许 / 切模式」等按钮。
	PermissionSuggestions json.RawMessage `json:"permission_suggestions"`
	// Raw 是 control_request 里 `request` 对象的原始载荷：转发给前端时用来保留
	// CLI 新增的未知字段（未知字段一律不丢，见 backend/AGENTS 3.6）。
	Raw json.RawMessage `json:"-"`
}

// ParsePermission 从 control_request 中解析 can_use_tool 载荷。
func ParsePermission(env Envelope) (PermissionRequest, bool) {
	if env.Type != TypeControlRequest {
		return PermissionRequest{}, false
	}
	var wrapper struct {
		Request PermissionRequest `json:"request"`
	}
	if err := json.Unmarshal(env.Raw, &wrapper); err != nil {
		return PermissionRequest{}, false
	}
	p := wrapper.Request
	if p.Subtype != SubtypeCanUseTool {
		return PermissionRequest{}, false
	}
	p.RequestID = env.RequestID
	var rawWrapper struct {
		Request json.RawMessage `json:"request"`
	}
	if err := json.Unmarshal(env.Raw, &rawWrapper); err == nil {
		p.Raw = rawWrapper.Request
	}
	return p, true
}

// StopTask 构造停止一个后台任务的控制请求（子代理、后台命令都用 task_id）。
func StopTask(requestID, taskID string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request": map[string]any{
			"subtype": SubtypeStopTask,
			"task_id": taskID,
		},
	})
}

// BackgroundTasks 构造「转到后台」的控制请求。
//
// toolUseID 为空时针对全部前台任务（等价 Ctrl+B），否则只转那一个。
func BackgroundTasks(requestID, toolUseID string) []byte {
	req := map[string]any{"subtype": SubtypeBackgroundTasks}
	if toolUseID != "" {
		req["tool_use_id"] = toolUseID
	}
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request":    req,
	})
}

// MCPAuthenticate 构造远程 MCP 的 OAuth 授权请求。
//
// redirectURI 是**我们自己**的回调地址（前端 SPA 路由）；只有回调只能由本机收
// （CLI 自己起 localhost 端口那种）时才把 redirectURIToo 置真——NAS 上
// `localhost` 指的是 NAS 本身，浏览器在另一台机器，那条路等于没有。
// 实测（2.1.333）：传了 redirectURI 就原样进 authorize URL，`redirectScheme` 回
// "custom"；不传则 CLI 自己监听一个 localhost 端口并把 `callbackPort` 带回来。
func MCPAuthenticate(requestID, serverName, redirectURI string) []byte {
	req := map[string]any{
		"subtype":    SubtypeMCPAuthenticate,
		"serverName": serverName,
	}
	if redirectURI != "" {
		req["redirectUri"] = redirectURI
		req["redirectUriOnly"] = true
	}
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request":    req,
	})
}

// MCPCallbackURL 把浏览器的回调地址（带 code 与 state）交回 CLI。
//
// 首版实现（见 gateway.mcpAuthCallback 的注释）：CLI 只认完整回调地址，state 的
// 校验在它那边做——我们不解码、不缓存、也不信任里面的任何东西。
func MCPCallbackURL(requestID, serverName, callbackURL string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request": map[string]any{
			"subtype":     SubtypeMCPCallbackURL,
			"serverName":  serverName,
			"callbackUrl": callbackURL,
		},
	})
}

// MCPClearAuth 清除某个远程 MCP 保存的授权（登出）。
func MCPClearAuth(requestID, serverName string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request": map[string]any{
			"subtype":    SubtypeMCPClearAuth,
			"serverName": serverName,
		},
	})
}

// MCPReconnect 让 CLI 重新连接一个 MCP 服务。
//
// 授权成功之后必须调它：`mcp_status` 里的状态是**连接时**算出来的，刚拿到 token
// 不会自动重连（实测 mock 服务：授权后 status 仍是 needs-auth，reconnect 之后才
// 变 connected 并列出工具）。
func MCPReconnect(requestID, serverName string) []byte {
	return mustMarshal(map[string]any{
		"type":       TypeControlRequest,
		"request_id": requestID,
		"request": map[string]any{
			"subtype":    SubtypeMCPReconnect,
			"serverName": serverName,
		},
	})
}

// MCPStatus 查当前会话里每个 MCP 服务的连接状态与工具清单。
func MCPStatus(requestID string) []byte {
	return ControlRequest(requestID, SubtypeMCPStatus)
}
