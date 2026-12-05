package gateway

import (
	"context"
	"errors"
	"strings"

	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/settings"
)

// titleJob 是一条对话当前允许提交的标题生成。
//
// 每次新 prompt 都会替换它并取消旧 context；写回前校验指针是否仍是当前 job，
// 这样即使提供商忽略了取消、慢请求晚回来，它也不能覆盖更新的标题。
type titleJob struct {
	cancel context.CancelFunc
}

// maybeGenerateTitle 在一条正常用户消息写进 stdin 后调用。
//
// first=true 表示发这条之前还没有转录（首条消息）。它只做便宜的准入判断，
// 真正的扫描/请求在 goroutine 里，不挡 prompt。
func (s *Server) maybeGenerateTitle(id, providerID, model, text string, first bool) {
	if s.d.Conversations == nil || s.d.Settings == nil || id == "" {
		return
	}
	// 正文为空（只发了图片 / PDF）时不起标题请求：标题只能从文字来，拿附件名让模型
	// 编一个名字反而更差。那种对话在界面上显示「未命名」（见前端 `conversationTitle`），
	// 用户在输入框里补一句话之后标题就会正常生成。
	if strings.TrimSpace(text) == "" || isSlashCommandText(text) {
		return
	}
	rec, ok := s.d.Conversations.Get(id)
	if !ok || rec.Deleted || rec.SupersededBy != "" || conversation.TitlePinned(rec) {
		return
	}
	st := s.d.Settings.Get()
	cadence := st.TitleCadenceValue()
	if cadence == settings.TitleCadenceFirstPrompt && !first {
		return
	}
	// 逐对话的模型以 conversations.json 为准（与重开进程同一条规则）；
	// 记录还没写上的空对话才用进程报的 Info，再退到全局默认。
	if rec.Provider != "" {
		providerID = rec.Provider
	}
	if rec.Model != "" {
		model = rec.Model
	}
	if providerID == "" || model == "" {
		if p, m, ok := st.Active(); ok {
			providerID, model = p.ID, m
		}
	}
	p, ok := st.Provider(providerID)
	if !ok || strings.TrimSpace(model) == "" {
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	s.titleMu.Lock()
	if s.titleJobs == nil {
		s.titleJobs = make(map[string]*titleJob)
	}
	if prev := s.titleJobs[id]; prev != nil {
		prev.cancel()
	}
	job := &titleJob{cancel: cancel}
	s.titleJobs[id] = job
	s.titleMu.Unlock()

	go s.runTitleGeneration(ctx, job, id, p, model, text, cadence)
}

// runTitleGeneration 组装输入、发请求，并在仍是最新 revision 时写回。
func (s *Server) runTitleGeneration(ctx context.Context, job *titleJob, id string, p settings.Provider, model, text, cadence string) {
	defer s.finishTitleJob(id, job)

	rec, ok := s.d.Conversations.Get(id)
	if !ok || rec.Deleted || rec.SupersededBy != "" || conversation.TitlePinned(rec) {
		return
	}

	var messages []string
	if cadence == settings.TitleCadenceEveryPrompt {
		// 转录可能还没写入刚发的那条；先读已有的人类消息，再把当前这条补在末尾。
		if s.d.HistoryDir != "" {
			prior, cliTitle, truncated, err := history.TitleMessages(s.d.HistoryDir, id, settings.TitleMaxInputBytes)
			if err != nil && !errors.Is(err, history.ErrTranscriptNotFound) {
				s.logTitleFailure(id, err)
				return
			}
			// 转录里已经有 CLI 写的名字（终端 /rename、IDE、--name）：那是权威
			// 标题，自动标题不要再盖掉它。
			if cliTitle != "" {
				return
			}
			// 与 DSH 相同：输入超预算就保留旧标题，不拿半段对话重新起名。
			if truncated {
				return
			}
			messages = prior
		}
		if len(messages) == 0 || strings.TrimSpace(messages[len(messages)-1]) != strings.TrimSpace(text) {
			messages = append(messages, text)
		}
	} else {
		messages = []string{text}
	}

	// 只有自动标题才作为 anchor；用户改过的标题已经在上面被 pinned 挡掉，
	// 首条消息兜底标题不该让模型觉得「已有名字、尽量别改」。
	currentTitle := ""
	if rec.TitleSource == conversation.TitleSourceAuto {
		currentTitle = rec.Title
	}

	title, err := settings.GenerateTitle(ctx, p, model, messages, currentTitle)
	if err != nil {
		if ctx.Err() == nil && !errors.Is(err, settings.ErrTitleInputTooLarge) {
			s.logTitleFailure(id, err)
		}
		return
	}

	// 只有最新 revision 能提交；用户在这期间手动改名也会让下面的 pinned 检查失败。
	s.titleMu.Lock()
	current := s.titleJobs[id] == job
	s.titleMu.Unlock()
	if !current || ctx.Err() != nil {
		return
	}

	rec, ok = s.d.Conversations.Get(id)
	if !ok || rec.Deleted || rec.SupersededBy != "" || conversation.TitlePinned(rec) {
		return
	}
	if rec.Title == title {
		return
	}
	changed, err := s.d.Conversations.SetAutoTitle(id, title)
	if err != nil {
		s.logTitleFailure(id, err)
		return
	}
	if changed {
		// 只改一行，别让每个连接重扫全部转录。
		s.BroadcastConversationTitle(id, title)
	}
}

// finishTitleJob 清掉当前 job 占位并释放 context。
func (s *Server) finishTitleJob(id string, job *titleJob) {
	s.titleMu.Lock()
	if s.titleJobs[id] == job {
		delete(s.titleJobs, id)
	}
	s.titleMu.Unlock()
	job.cancel()
}

// isSlashCommandText 判断输入整条是否像一个本地斜杠命令。
//
// 转录里的本地命令回显（`<command-name>…</command-name>`）会被 history 的过滤器
// 挡掉；但这里拿的是用户刚发出的原文，`/model` 这类单 token 命令还没经过 CLI
// 包装。不挡的话，首条消息是 `/model` 的对话会被自动命名成 “Model”。
func isSlashCommandText(text string) bool {
	t := strings.TrimSpace(text)
	return strings.HasPrefix(t, "/") && !strings.ContainsAny(t, " \t\r\n")
}

// logTitleFailure 只记失败；不输出用户消息内容或密钥。
func (s *Server) logTitleFailure(id string, err error) {
	if s.log == nil {
		return
	}
	s.log.Printf("标题生成失败（%s）：%v", id, err)
}
