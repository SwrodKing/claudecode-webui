// 从 claude 读到的每一行的分发（handleLine）。
//
// 这个 switch 是整个协议的唯一入口：新增一种帧类型时只改这里，
// 别在下游各写一遍判断。
package session

import (
	"encoding/json"
	"strings"
	"time"

	"ccweb/backend/internal/agent/protocol"
)

func (s *Session) handleLine(line []byte) {
	select {
	case <-s.done:
		// 已关闭：不再处理缓冲里剩下的行，避免 closed 之后又冒出事件/审批。
		return
	default:
	}
	env, err := protocol.Decode(line)
	if err != nil {
		// CLI 偶尔会在 stdout 上混进非 JSON 行（警告、调试输出）。原样塞进 cli 事件
		// 会因为 json.Marshal 校验失败变成一条「json: error calling MarshalJSON」的
		// 错误提示，用户既看不懂也丢掉了原文。转成 system 文本，前端会当普通输出显示。
		s.emitData(KindCLI, map[string]any{
			"type":    "system",
			"subtype": "stdout",
			"content": string(line),
		})
		return
	}

	switch env.Type {
	case protocol.TypeKeepAlive:
		// 纯心跳，无载荷。**直接丢弃**：走到 default 会被当成一条 cli 事件转给前端
		// 并进入重放缓冲——长时间的控制请求期间 CLI 会周期性发它，几十条垃圾事件足以
		// 把真正需要补发的历史挤出 replayMaxEvents。前端也不该看见它（normalize 会忽略）。
		return

	case protocol.TypeControlCancelRequest:
		// CLI 撤回自己先前发出的控制请求。对我们来说只会是 can_use_tool：
		// 用户中断了整轮、另一台设备已经作答、或者 remote worker 接手了这张卡片。
		// 我们这边必须把卡片撤掉，否则它会永远挂在界面上（多设备时尤其明显）。
		//
		// 语义上**不回包**：撤回是单向的，回一条 control_response 反而会让 CLI
		// 以为有人在回答一条已经作废的请求。
		if id := env.CancelTarget(); id != "" {
			s.forgetPermission(id)
			// 也可能撤回的是我们自己发出的控制请求（拦截/切模型之类）。
			// 不在这里收尾的话，request() 会一直挂到超时才返回，期间读循环虽然没被
			// 阻塞，但调用方（网关的 HTTP 请求）白等一场。回一条 error 让它立刻结束。
			s.pmu.Lock()
			call, pending := s.pending[id]
			if pending {
				delete(s.pending, id)
			}
			s.pmu.Unlock()
			if pending {
				select {
				case call.ch <- controlResponse{subtype: "error", errText: "claude 撤回了这条请求"}:
				case <-call.done:
				}
			}
		}
		return

	case protocol.TypeControlResponse:
		// request_id 在 response.request_id，不在顶层。
		s.pmu.Lock()
		call, ok := s.pending[env.RespRequestID]
		if ok {
			delete(s.pending, env.RespRequestID)
		}
		s.pmu.Unlock()
		if ok {
			select {
			case call.ch <- controlResponse{
				payload: env.ResponsePayload(),
				subtype: env.Subtype,
				errText: env.ResponseError(),
			}:
			case <-call.done:
				// 会话在回包到达前已关闭：丢弃这条回包即可。
				// ch 从不被 close，这个 select 是「不会向已关闭 channel 发送」的唯一保证。
			}
		} else {
			// 无人认领的回包（例如审批回包）转给前端做审计。
			s.emitData(KindCLI, env.Raw)
		}

	case protocol.TypeControlRequest:
		if perm, ok := protocol.ParsePermission(env); ok {
			payload := permPayload(perm)
			if raw, err := json.Marshal(payload); err == nil {
				s.rememberPermission(perm.RequestID, raw)
			}
			s.emitData(KindPermission, payload)
			return
		}
		// 未实现的子类型必须显式回错，否则 CLI 会一直等。
		// 这里在读循环 goroutine 上，只能入队：同步写会让「读 stdout」跟着卡住。
		s.writeAsync(protocol.Unsupported(env.RequestID))

	case protocol.TypeResult:
		s.resultAt.Store(time.Now().UnixNano())
		// 紧跟在插话之后、且这一轮还没再产出任何内容的 result 是**交棒**：CLI 把插话
		// 留到下一轮了，几十毫秒后会来一条 system/init 把状态推回 busy（见下方 TypeSystem）。
		// 这一帧不标 ready：前端的发送键、计时行、收起行、待发送队列全都读这个状态，
		// 标了就会先闪一下「已完成 / 可以发送」，然后被 init 推翻（实测约 1 秒）。
		//
		// 出错 / 被中断的 result 通常是真的停了（用户按 Esc、API 报错）：照常标 ready，
		// 否则界面会一直以为还在跑。**但「插话打断本轮」走的是同一条出错形状**——
		// 见 `protocol.QueuedTurnCount`：两者除 `queued_turn_count` 外逐字相同，
		// 所以这里必须再让那个字段把插话那一支捞回来，否则 `takeInterjected` 的
		// 「插话之后又来了一条 result」豁免会被 `resultStopped` 整条吃掉。
		if !s.takeInterjected() || (resultStopped(env.Raw) && protocol.QueuedTurnCount(env.Raw) == 0) {
			s.setState(StateReady)
		}
		s.emitData(KindCLI, env.Raw)

	case protocol.TypeSystem:
		// 当前权限模式只有 CLI 说了算：切模式的回包之后跟一条 system/status，
		// 每个回合的 system/init 也带着 permissionMode；模型自己 ExitPlanMode
		// 同样会走到这里。界面据此对齐，而不是自己记一份可能过期的状态。
		if mode, ok := protocol.PermissionModeOf(env.Raw); ok {
			mode = s.resolveReportedMode(mode)
			s.setMode(mode)
			s.emitData(KindSessionState, map[string]any{"id": s.CurrentID(), "mode": mode})
		}
		// CLI 换了会话 id（`/clear` 之后会这样）：后续轮次写进另一份转录。
		// 上层要拿它迁移对话元数据，否则重开对话时 --resume 旧 id 会把用户刚刚
		// 清掉的上下文又读回来。
		//
		// **以 system/init 的 session_id 为准，不用 conversation_reset 的
		// new_conversation_id**：实测两者是不同的 UUID，而后者在磁盘上根本
		// 不存在转录（见根 AGENTS.md 坑库 docs/pitfalls/frontend-streaming.md（4.7））。
		//
		// 载荷里的 `from` 用 noteCLISession 交回来的**更新前**那个 id：拿 s.ID 是启动
		// 时的值（连续两次 /clear 之后对不上），事后再读 CLISessionID() 则已经被覆盖。
		// 路由（hub topic / manager 的键）迁完之后，这条会话的后续事件都按新 id 走——
		// 见 CurrentID 与装配层的 id 解析。
		if sid, ok := protocol.SessionIDOf(env.Raw); ok {
			if changed, prev := s.noteCLISession(sid); changed {
				// 这条必须投到**旧** topic：订阅者还没搬（搬订阅是上层处理完这条之后
				// 的事），按新 id 发就没人收得到。
				s.emitTo(prev, KindSessionReplaced, map[string]any{"from": prev, "to": sid})
				// `/clear` 之后新转录里没有上一份会话的 user 行：缓存里的 prompt.echo
				// 留给快照会把旧气泡重新补到新会话里。
				s.clearPromptEchoes()
				// **旧会话的挂起审批随 /clear 一起作废**。
				//
				// 不作废的话：那张卡会随 `session.snapshot` 的 permissions 一直重放
				// （刷新 / 重连都回来），用户点了「允许」也只是往 stdin 写一条 CLI
				// 早已不再等待的 control_response；而 `PendingPermissions()` 恒非空，
				// `GET /api/conversations` 的 pending 与侧栏那行的「等待确认」徽标
				// **永久挂着**，除非用户去中断或关会话。
				//
				// `clearPermissions` 本身已经会逐条广播 `permission.resolved`，前端
				// 正好据此撤卡——所以这里只差这一次调用。
				s.clearPermissions()
			}
		}
		// 别处改了会话名（终端 `/rename`、IDE 插件、`--name`、别的客户端）。
		// 上层据此更新对话列表：丢掉这条，在终端里改过的名字这边看不见，
		// 下一次重命名还会被这边的旧标题覆盖回去。
		//
		// CLI 会重复发同一个名字（它自己也写了「宿主应当把重复当作没变化」），
		// 所以由 noteTitle 去重，只有真的变了才发事件。
		if title, ok := protocol.SessionTitleOf(env.Raw); ok && s.noteTitle(title) {
			s.emitData(KindSessionTitle, map[string]any{"title": title, "session_id": s.CurrentID()})
		}
		// 后台任务的 task_id 只在这条流里出现，记下来随快照发给后来连上的设备
		// （它们靠转录回放拿不到，见 LiveTasks）。
		if protocol.IsTaskEvent(env.Raw) {
			s.noteTaskEvent(env.Raw)
		}
		// 「CLI 自己在干活」的状态（压缩中 / hook 在跑）：同样随快照下发。
		// 压缩途中刷新页面的连接拿不到那条 `status: compacting`，会误报上游无响应。
		s.noteLocalBusy(env.Raw)
		// **后台任务回报 = 新一轮已经开始**，立刻标回 busy。
		//
		// 帧序（实测 2.1.330）：`task_notification` → `background_tasks_changed` →
		// 新的 `system/init` → 唤醒轮的正文 → `result`。上一轮那条 result 早就把状态
		// 标成 ready 了，而 init 要晚好几帧才到；中间这段时间界面上 `running=false`，
		// `turnSpans` 于是把**这一轮已经吐出来的正文当成收尾了**——思考与工具被折进
		// 「已完成」那一行，等 init 到了又铺开，用户看到的就是「子代理回报之后主任务的
		// 思考又被收起了」（截过图）。
		//
		// **只认 completed / failed**：这两种才真的会让 CLI 开一轮去回答那个回报。
		// `stopped` 不能算——它来自 `stop_task`（用户点停止）与「上个会话残留任务」的补发，
		// 实测 2.1.337 两种都只发 `task_updated`/`task_notification`/`background_tasks_changed`，
		// **没有新 init、没有正文、没有 result**。推进 busy 之后没有任何东西来收尾，
		// 状态永久卡在 busy：界面计时器一直走、停止按钮一直在，只能重启进程。
		// （外部 kill 掉进程走的是 `failed`，不是 `stopped`，那种仍会正常开新轮。）
		//
		// 状态已经是 busy 时不动它（自己就是空闲态才需要推回去）。
		if protocol.IsTaskNotificationOf(env.Raw, "completed", "failed") && s.State() == StateReady {
			s.setState(StateBusy)
		}
		// 刚结束一轮又来了一条 init：这是我们写进去的插话没赶上本轮，CLI 把它
		// 当成新的一轮在跑。不认这个信号，界面会在整轮里显示「空闲」（发送按钮
		// 而不是中断按钮），待发送队列也会被提前放出去。
		if protocol.IsTurnInit(env.Raw) && s.State() == StateReady && s.justFinishedTurn() {
			s.setState(StateBusy)
		}
		s.emitData(KindCLI, env.Raw)

	case protocol.TypeUser:
		// `--replay-user-messages` 让我们写进 stdin 的消息被 CLI 回显回来（带
		// `isReplay:true` 与**我们给的那个 uuid**，实测 2.1.330 与转录里那条 user 行的
		// uuid 是同一个值）。这是判断「哪条消息是插话」的唯一可靠依据：转录里
		// `priority=now` 与排队投递的消息字段完全一样，什么都区分不出来。
		//
		// 命中就记一笔，由上层落到 `<session>/interjections.jsonl`，回放时据此标插话。
		// **回显帧本身不再转给前端**：那是我们自己刚写出去的东西，前端已经本地乐观插入
		// 过一条气泡（`appendUser`），再转一遍就是同一条消息出现两次。跨设备气泡靠
		// gateway 的 `prompt.echo` 广播，那条路径不受影响。
		if uuid := protocol.ReplayUserUUID(env.Raw); uuid != "" {
			if s.takeInterjectUUID(uuid) {
				s.emitData(KindInterjection, map[string]any{"uuid": uuid})
			}
			return
		}
		s.emitData(KindCLI, env.Raw)

	default:
		// assistant / stream_event：插话之后又产出了内容，说明这一轮跑起来了（CLI 把
		// 插话并进了当前回合）。记下来，让后续那条 result 不被当成交棒。
		if env.Type == protocol.TypeAssistant || env.Type == protocol.TypeStreamEvent {
			s.noteContent()
		}
		s.emitData(KindCLI, env.Raw)
	}
}

// resultStopped 表示一条 result 是「真的停了」（出错 / 被中断），不是插话交棒。
//
// 判据与前端 `lib/queue.shouldFlushAfter`、`lib/normalize.applyResult` 同一套：
// is_error、中断诊断文本、或者 subtype 带 interrupt/abort/cancel。
func resultStopped(raw []byte) bool {
	var msg struct {
		IsError bool     `json:"is_error"`
		Subtype string   `json:"subtype"`
		Result  string   `json:"result"`
		Errors  []string `json:"errors"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	if msg.IsError {
		return true
	}
	sub := strings.ToLower(msg.Subtype)
	if strings.Contains(sub, "interrupt") || strings.Contains(sub, "abort") || strings.Contains(sub, "cancel") {
		return true
	}
	texts := append([]string{msg.Result}, msg.Errors...)
	for _, t := range texts {
		trimmed := strings.TrimSpace(t)
		if strings.HasPrefix(trimmed, "[ede_diagnostic]") || strings.HasPrefix(trimmed, "[Request interrupted by user") {
			return true
		}
	}
	return false
}
