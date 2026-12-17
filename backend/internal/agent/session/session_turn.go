// 一轮对话的输入侧：prompt / 插话 / 中断 / 切换模型 / 后台任务控制。
package session

import (
	"errors"

	"ccweb/backend/internal/agent/protocol"
)

// Prompt 发送一条用户文本消息。
func (s *Session) Prompt(text string) error {
	return s.PromptWithAttachments(text, nil)
}

// PromptID 同 Prompt，并返回这条消息的 uuid（= CLI 写进转录的 user 行 uuid）。
//
// 网关拿它放进 prompt.echo 的 `id`：迟连上来的订阅者靠它与转录回放去重。
func (s *Session) PromptID(text string) (string, error) {
	return s.PromptWithAttachmentsID(text, nil)
}

// PromptWithAttachments 发送文本 + 文件/图片（图片走原生 image block）。
//
// 帧带 origin:{kind:"human"}：这条消息是用户亲手打的，CLI 需要它来正确归属
// （缺了 origin 会被当成未标明来源，依赖「人类提示词」的检查不认）。
func (s *Session) PromptWithAttachments(text string, attachments []protocol.Attachment) error {
	_, err := s.PromptWithAttachmentsID(text, attachments)
	return err
}

// PromptWithAttachmentsID 同 PromptWithAttachments，并返回这条消息的 uuid。
func (s *Session) PromptWithAttachmentsID(text string, attachments []protocol.Attachment) (string, error) {
	return s.prompt(text, attachments, protocol.PromptOptions{Human: true})
}

// PromptInterject 在回合进行中写入一条「插话」。
//
// priority=now + origin=human（CLI ≥ 2.1.286）：能后台化的工具（shell 命令、
// 子代理、MCP 调用，2.1.287 起还有 WebFetch/WebSearch）被挪到后台，消息**并入
// 当前回合**立刻被读到；挪不动（例如正在写正文或某个不能后台的工具）时 CLI 会
// 中断这一轮，把消息放到下一轮。只写 user 帧、不带这两个字段的话，CLI 只能按
// 默认的 next 处理：本轮收尾后才轮得到，看起来就跟排队一样。
func (s *Session) PromptInterject(text string, attachments []protocol.Attachment) error {
	_, err := s.PromptInterjectID(text, attachments)
	return err
}

// PromptInterjectID 同 PromptInterject，并返回这条消息的 uuid。
func (s *Session) PromptInterjectID(text string, attachments []protocol.Attachment) (string, error) {
	return s.prompt(text, attachments, protocol.PromptOptions{Priority: "now", Human: true})
}

func (s *Session) prompt(text string, attachments []protocol.Attachment, opt protocol.PromptOptions) (string, error) {
	if s.State() == StateClosed {
		return "", errors.New("session: 会话已关闭")
	}
	if text == "" && len(attachments) == 0 {
		return "", errors.New("session: 消息不能为空")
	}
	// 每条用户消息都带一个宿主生成的 uuid：CLI 会把它原样写进转录、并在回显帧里带回来
	// （实测 2.1.330）。普通 prompt 也带，是为了让「回显」这条路对两种消息形状一致；
	// 只有插话会登记进 interjectUUIDs。
	if opt.ClientUUID == "" {
		opt.ClientUUID = newUUIDv4()
	}

	// 串行化整段「登记 → 置忙 → 写 stdin」：多条并发 prompt 不能互相覆盖状态与
	// 插话标记；也保证下面的顺序对每一条都成立。
	s.promptMu.Lock()
	defer s.promptMu.Unlock()
	if s.State() == StateClosed {
		return "", errors.New("session: 会话已关闭")
	}

	if opt.Priority == "now" {
		s.interjectMu.Lock()
		if s.interjectUUIDs == nil {
			s.interjectUUIDs = make(map[string]struct{}, 4)
		}
		s.interjectUUIDs[opt.ClientUUID] = struct{}{}
		s.interjectMu.Unlock()
	}

	// **状态/插话标记必须在写 stdin 之前就位**：写进管道后 CLI 立刻可能回帧，
	// 而读循环在另一个 goroutine。反过来（写成功后才置 busy / 记插话序号）有两个
	// 竞态：① 快速 result 先到，此时状态还是 ready，`setState(ready)` 是 no-op，
	// 随后 busy 覆盖，会话永久卡在 busy；② 插话后 CLI 已产出内容才记序号，最终
	// result 会被误判成交棒，同样永久 busy。
	prevState := s.State()
	var prevInterjected bool
	var prevInterjectSeq uint64
	if opt.Priority == "now" {
		s.interjectMu.Lock()
		prevInterjected, prevInterjectSeq = s.interjected, s.interjectSeq
		s.interjected = true
		s.interjectSeq = s.contentSeq
		s.interjectMu.Unlock()
	}
	if prevState != StateBusy {
		s.setState(StateBusy)
	}

	if err := s.writeLine(protocol.UserMessageWith(text, attachments, opt)); err != nil {
		// 写失败＝这条消息没发出去：撤销登记与插话标记，并把状态还原。
		s.forgetInterject(opt.ClientUUID)
		if opt.Priority == "now" {
			s.interjectMu.Lock()
			s.interjected, s.interjectSeq = prevInterjected, prevInterjectSeq
			s.interjectMu.Unlock()
		}
		if prevState != StateBusy {
			s.setState(prevState)
		}
		return "", err
	}
	// 首条消息一发出，这条进程就不再是「新对话」：空闲回收从这一刻起适用
	// （见 IsBlank / Reclaimable）。写在写成功之后：写失败等于这条消息没发出去。
	s.prompted.Store(true)
	return opt.ClientUUID, nil
}

// takeInterjected 取出「刚写过一条插话、且之后还没产出任何内容」的判定结果。
//
// 调用方是 result 分支：只有紧跟在插话之后、且插话之后还没产出内容的那条 result 才算
// 交棒。判完就地清掉——同一个标记不能被后面第二条 result 再认一次。
func (s *Session) takeInterjected() bool {
	s.interjectMu.Lock()
	defer s.interjectMu.Unlock()
	was := s.interjected && s.contentSeq == s.interjectSeq
	s.interjected = false
	return was
}

// noteContent 记录「读循环又处理了一条内容帧」（assistant / stream_event）。
//
// 插话之后只要产出了内容，就说明这一轮又跑起来了（CLI 把它并进了当前回合）：那时
// 标记必须失效，否则这一轮真正的 result 会被误判成交棒，收起行永远不出现。
func (s *Session) noteContent() {
	s.interjectMu.Lock()
	s.contentSeq += 1
	s.interjectMu.Unlock()
}

// Interrupt 中断当前回合。
//
// 这一轮的审批随回合一起作废：CLI 已经不再需要它们，留着只会让人点到一条失效回包。
// 单设备上界面是本地清掉的，但别的设备看不到这个动作——所以清完还要广播
// permission.resolved，否则那台设备上的卡片永远挂着。
func (s *Session) Interrupt() error {
	err := s.writeLine(protocol.ControlRequest("ccweb-interrupt", protocol.SubtypeInterrupt))
	if err == nil {
		s.clearPermissions()
	}
	return err
}

// SetModel 切换模型。
func (s *Session) SetModel(model string) error {
	if model == "" {
		return errors.New("session: model 为空")
	}
	return s.writeLine(protocol.SetModel("ccweb-model", model))
}

// StopTask 停止一个后台任务（子代理、后台命令）。
//
// 不等回包：停止是单向意图，CLI 会再发 task_notification 告诉我们结果；
// 等回包会让 HTTP 请求挂在这里。
func (s *Session) StopTask(taskID string) error {
	if taskID == "" {
		return errors.New("session: task_id 为空")
	}
	return s.writeLine(protocol.StopTask("ccweb-stop-"+taskID, taskID))
}

// BackgroundTasks 把前台任务转到后台；toolUseID 为空表示全部前台任务。
func (s *Session) BackgroundTasks(toolUseID string) error {
	return s.writeLine(protocol.BackgroundTasks("ccweb-bg-"+toolUseID, toolUseID))
}

// forgetInterject 撤掉一条插话登记（写 stdin 失败时用）。
func (s *Session) forgetInterject(uuid string) {
	if uuid == "" {
		return
	}
	s.interjectMu.Lock()
	delete(s.interjectUUIDs, uuid)
	s.interjectMu.Unlock()
}

// takeInterjectUUID 判断一条回显帧是不是我们写过的插话；是则取走（只认一次）。
func (s *Session) takeInterjectUUID(uuid string) bool {
	if uuid == "" {
		return false
	}
	s.interjectMu.Lock()
	defer s.interjectMu.Unlock()
	if _, ok := s.interjectUUIDs[uuid]; !ok {
		return false
	}
	delete(s.interjectUUIDs, uuid)
	return true
}
