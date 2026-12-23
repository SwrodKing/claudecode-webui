package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/terminal"
	"ccweb/backend/internal/wsframe"
)

// maxTerminals 是同一进程内最多同时存在的内置终端数（含已退出尚未关闭的终端）。
// 每个终端是一个真实 shell，必须给上限，避免一个页面开几十个把机器拖垮。
//
// 32 是「正常使用根本碰不到」的量级：多设备、分栏、每栏各开几个也远用不满，
// 而单个 shell 常驻内存约几 MB，32 个仍在 NAS 能接受的范围内。真碰到了
// 由前端读 `/api/terminal/slots` 给出「关掉一些」的提示，而不是一个静默的失败。
const maxTerminals = 32

// maxTerminalInputBytes 是一次 WS 输入帧允许的最大 UTF-8 字节数。
const maxTerminalInputBytes = 64 << 10

// maxConcurrentLoginChecks 限制同时进行的 PBKDF2 密码校验数（进程级）。
const maxConcurrentLoginChecks = 2

var terminalConversationPattern = regexp.MustCompile(`^[\w-]{0,128}$`)

// termClientCmd 是终端 WebSocket 的上行命令。
type termClientCmd struct {
	Type string `json:"type"`
	Data string `json:"data,omitempty"`
	// Typed 标记人的键盘 / 粘贴 / 输入法 / 指针等输入（终端协议应答不带）。
	// agent 终端收到第一条 typed 输入时把控制权转给人。
	Typed bool   `json:"typed,omitempty"`
	Cols  uint16 `json:"cols,omitempty"`
	Rows  uint16 `json:"rows,omitempty"`
}

// termEvent 是终端 WebSocket 的文本控制帧；输出走二进制帧。
type termEvent struct {
	Type    string `json:"type"`
	Cwd     string `json:"cwd,omitempty"`
	Shell   string `json:"shell,omitempty"`
	Code    int    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	// Reason 是机器可读的错误原因（如 missing：终端已不存在）。
	Reason string `json:"reason,omitempty"`
}

type termReadyFrame struct {
	Type          string         `json:"type"`
	ID            string         `json:"id"`
	Title         string         `json:"title,omitempty"`
	Cwd           string         `json:"cwd"`
	Shell         string         `json:"shell"`
	Pid           int            `json:"pid"`
	Cols          uint16         `json:"cols"`
	Rows          uint16         `json:"rows"`
	State         terminal.State `json:"state"`
	ExitCode      *int           `json:"exit_code,omitempty"`
	Writable      bool           `json:"writable"`
	Origin        string         `json:"origin,omitempty"`
	Control       string         `json:"control,omitempty"`
	SandboxMode   string         `json:"sandbox_mode,omitempty"`
	AgentReleased bool           `json:"agent_released,omitempty"`
}

type termStateFrame struct {
	Type          string         `json:"type"`
	Writable      bool           `json:"writable"`
	Cols          uint16         `json:"cols"`
	Rows          uint16         `json:"rows"`
	State         terminal.State `json:"state"`
	ExitCode      *int           `json:"exit_code,omitempty"`
	Origin        string         `json:"origin,omitempty"`
	Control       string         `json:"control,omitempty"`
	SandboxMode   string         `json:"sandbox_mode,omitempty"`
	AgentReleased bool           `json:"agent_released,omitempty"`
}

type terminalCreateRequest struct {
	Cwd          string `json:"cwd"`
	Cols         int    `json:"cols"`
	Rows         int    `json:"rows"`
	Conversation string `json:"conversation"`
	Title        string `json:"title"`
}

// handleCreateTerminal 创建一个服务端持有的终端；终端不计入任何 WS 连接的寿命。
func (s *Server) handleCreateTerminal(w http.ResponseWriter, r *http.Request) {
	var req terminalCreateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	title := strings.TrimSpace(req.Title)
	if len(title) > 120 {
		writeErr(w, "终端名称不能超过 120 个字符", http.StatusBadRequest)
		return
	}
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	conversation := strings.TrimSpace(req.Conversation)
	if !terminalConversationPattern.MatchString(conversation) {
		writeErr(w, "conversation 不是合法的对话标识", http.StatusBadRequest)
		return
	}
	shell, err := terminal.FindShell(s.d.TerminalShell)
	if err != nil {
		writeErr(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	info, err := s.terminals.Spawn(terminal.CreateRequest{
		Shell:        shell,
		Cwd:          cwd,
		Cols:         clampDimension(req.Cols, terminal.MaxCols),
		Rows:         clampDimension(req.Rows, terminal.MaxRows),
		Conversation: conversation,
		Title:        title,
		Origin:       terminal.OriginUser,
		Control:      terminal.ControlUser,
	})
	if err != nil {
		writeTerminalError(w, err)
		return
	}
	writeJSON(w, info)
}

// handleListTerminals 列出当前进程保留的终端；可用 cwd / conversation 过滤。
// 每条结果仍会校验 cwd 授权，避免列出已撤销工作区的终端。
func (s *Server) handleListTerminals(w http.ResponseWriter, r *http.Request) {
	cwdFilter := ""
	if raw := strings.TrimSpace(r.URL.Query().Get("cwd")); raw != "" {
		cwd, err := s.authorizedCwd(raw)
		if err != nil {
			s.writeCwdError(w, err)
			return
		}
		cwdFilter = cwd
	}
	conversation := strings.TrimSpace(r.URL.Query().Get("conversation"))
	out := make([]terminal.Info, 0)
	for _, info := range s.terminals.List() {
		if cwdFilter != "" && info.Cwd != cwdFilter {
			continue
		}
		if conversation != "" && info.Conversation != conversation {
			continue
		}
		if _, err := s.authorizedCwd(info.Cwd); err != nil {
			continue
		}
		out = append(out, info)
	}
	writeJSON(w, out)
}

// handleGetTerminal 返回一个终端的元数据。
func (s *Server) handleGetTerminal(w http.ResponseWriter, r *http.Request) {
	info, ok := s.terminals.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, "终端不存在", http.StatusNotFound)
		return
	}
	if _, err := s.authorizedCwd(info.Cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	writeJSON(w, info)
}

// handleDeleteTerminal 关闭终端并等待进程清理；关闭标签页走这里。
func (s *Server) handleDeleteTerminal(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	info, ok := s.terminals.Get(id)
	if !ok {
		writeErr(w, "终端不存在", http.StatusNotFound)
		return
	}
	if _, err := s.authorizedCwd(info.Cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	if err := s.terminals.Close(id); err != nil && !errors.Is(err, terminal.ErrNotFound) {
		writeTerminalError(w, err)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// handleSetTerminalConversation 更新终端所属对话（新对话页落地 / `/clear` 迁移用）。
func (s *Server) handleSetTerminalConversation(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Conversation string `json:"conversation"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conversation := strings.TrimSpace(body.Conversation)
	if !terminalConversationPattern.MatchString(conversation) {
		writeErr(w, "conversation 不是合法的对话标识", http.StatusBadRequest)
		return
	}
	id := r.PathValue("id")
	info, ok := s.terminals.Get(id)
	if !ok {
		writeErr(w, "终端不存在", http.StatusNotFound)
		return
	}
	if _, err := s.authorizedCwd(info.Cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	s.terminals.SetConversation(id, conversation)
	updated, ok := s.terminals.Get(id)
	if !ok {
		writeErr(w, "终端不存在", http.StatusNotFound)
		return
	}
	writeJSON(w, updated)
}

func writeTerminalError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, terminal.ErrLimit):
		writeErr(w, fmt.Sprintf("内置终端数量已达上限（%d），请先关闭不再使用的终端", maxTerminals), http.StatusTooManyRequests)
	case errors.Is(err, terminal.ErrUnsupported):
		writeErr(w, err.Error(), http.StatusServiceUnavailable)
	default:
		writeErr(w, err.Error(), http.StatusInternalServerError)
	}
}

func clampDimension(v, max int) uint16 {
	if v <= 0 {
		return 0
	}
	if v > max {
		v = max
	}
	return uint16(v)
}

// handleTerminalWS 附着到一个持久终端。
//
// 新协议：`/ws/terminal?id=<终端 id>&token=...`，先经 HTTP 创建 / 读取元数据，
// 再附着到这个终端。断开 WS 只解除附着，不结束进程；关闭标签页才 DELETE。
// 兼容旧入口 `?cwd=&cols=&rows=`：一次建连内创建并附着，连接关闭即结束，保持
// 老前端的行为不变。
func (s *Server) handleTerminalWS(w http.ResponseWriter, r *http.Request) {
	if !s.d.Guard.Check(channelOf(r), r.Header.Get("Authorization"), r.URL.Query().Get("token")) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	q := r.URL.Query()
	id := strings.TrimSpace(q.Get("id"))
	legacy := id == ""
	if legacy {
		cwd, err := s.authorizedCwd(q.Get("cwd"))
		if err != nil {
			s.writeCwdError(w, err)
			return
		}
		shell, err := terminal.FindShell(s.d.TerminalShell)
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		cols, _ := strconv.Atoi(q.Get("cols"))
		rows, _ := strconv.Atoi(q.Get("rows"))
		conversation := strings.TrimSpace(q.Get("conversation"))
		if !terminalConversationPattern.MatchString(conversation) {
			conversation = ""
		}
		info, err := s.terminals.Create(shell, cwd,
			clampDimension(cols, terminal.MaxCols), clampDimension(rows, terminal.MaxRows), conversation)
		if err != nil {
			if errors.Is(err, terminal.ErrLimit) {
				http.Error(w, fmt.Sprintf("内置终端数量已达上限（%d），请先关闭其它终端", maxTerminals), http.StatusTooManyRequests)
				return
			}
			writeTerminalError(w, err)
			return
		}
		id = info.ID
		// 旧入口保持「连接与会话同生命周期」的原行为；升级失败也要清掉刚建的终端。
		defer func() { _ = s.terminals.Close(id) }()
	} else {
		info, ok := s.terminals.Get(id)
		if !ok {
			rejectTerminalWS(w, r, "missing", "此终端已不存在")
			return
		}
		if _, err := s.authorizedCwd(info.Cwd); err != nil {
			msg := err.Error()
			if errors.Is(err, errCwdForbidden) {
				msg = "目录未授权：请先在左侧「工作区」里添加该目录"
			}
			rejectTerminalWS(w, r, "forbidden", msg)
			return
		}
	}

	conn, reader, err := upgradeWebSocket(w, r)
	if err != nil {
		return
	}
	c := newWSClient(conn, reader, "")
	defer c.close()

	att, err := s.terminals.Attach(id)
	if err != nil {
		_ = c.SendJSON(termEvent{Type: "error", Reason: "missing", Message: "此终端已不存在"})
		waitClientClose(c)
		return
	}
	defer att.Detach()

	if err := c.SendJSON(termReadyFrame{
		Type:          "ready",
		ID:            att.ID,
		Title:         att.Info.Title,
		Cwd:           att.Info.Cwd,
		Shell:         att.Info.Shell,
		Pid:           att.Info.Pid,
		Cols:          att.Info.Cols,
		Rows:          att.Info.Rows,
		State:         att.Info.State,
		ExitCode:      att.Info.ExitCode,
		Writable:      att.Writable,
		Origin:        att.Info.Origin,
		Control:       att.Info.Control,
		SandboxMode:   att.Info.SandboxMode,
		AgentReleased: att.Info.AgentReleased,
	}); err != nil {
		return
	}
	if err := c.SendJSON(map[string]any{"type": "snapshot"}); err != nil {
		return
	}
	for off := 0; off < len(att.Replay); {
		end := off + 32<<10
		if end > len(att.Replay) {
			end = len(att.Replay)
		}
		if err := c.writeFrame(wsframe.OpBinary, att.Replay[off:end]); err != nil {
			return
		}
		off = end
	}

	clientDone := make(chan struct{})
	go func() {
		defer close(clientDone)
		for {
			// 前端每 25 秒发一次 ping；两分钟没有上行帧视为连接已死。
			_ = c.conn.SetReadDeadline(time.Now().Add(readIdleTimeout))
			op, payload, err := wsframe.ReadMessage(c.r, 1<<20)
			if err != nil {
				return
			}
			switch op {
			case wsframe.OpClose:
				return
			case wsframe.OpPing:
				if err := c.writeFrame(wsframe.OpPong, payload); err != nil {
					return
				}
			case wsframe.OpText, wsframe.OpBinary:
				var cmd termClientCmd
				if err := json.Unmarshal(payload, &cmd); err != nil {
					_ = c.SendJSON(termEvent{Type: "error", Message: "命令解析失败"})
					continue
				}
				switch cmd.Type {
				case "input":
					if len(cmd.Data) == 0 {
						continue
					}
					if len(cmd.Data) > maxTerminalInputBytes {
						_ = c.SendJSON(termEvent{Type: "error", Message: "单次输入超过 64KB"})
						continue
					}
					// 只读连接发来的输入直接丢弃；状态帧已经告诉前端不可写。
					_ = att.Input([]byte(cmd.Data), cmd.Typed)
				case "resize":
					_ = att.Resize(cmd.Cols, cmd.Rows)
				case "takeover":
					att.Takeover()
				case "ping":
					_ = c.SendJSON(termEvent{Type: "pong"})
				default:
					_ = c.SendJSON(termEvent{Type: "error", Message: "未知终端命令: " + cmd.Type})
				}
			}
		}
	}()

	for {
		select {
		case <-clientDone:
			return
		case ev, ok := <-att.Events:
			if !ok {
				return
			}
			switch ev.Kind {
			case terminal.EventOutput:
				if err := c.writeFrame(wsframe.OpBinary, ev.Data); err != nil {
					return
				}
			case terminal.EventState:
				if err := c.SendJSON(termStateFrame{
					Type:          "state",
					Writable:      ev.Writable,
					Cols:          ev.Info.Cols,
					Rows:          ev.Info.Rows,
					State:         ev.Info.State,
					ExitCode:      ev.Info.ExitCode,
					Origin:        ev.Info.Origin,
					Control:       ev.Info.Control,
					SandboxMode:   ev.Info.SandboxMode,
					AgentReleased: ev.Info.AgentReleased,
				}); err != nil {
					return
				}
			case terminal.EventExit:
				_ = c.SendJSON(termEvent{Type: "exit", Code: ev.Code})
				// 等客户端读完退出帧再关连接（客户端收到 exit 会先关自己的 WS）。
				select {
				case <-clientDone:
				case <-time.After(2 * time.Second):
				}
				return
			}
		}
	}
}

// rejectTerminalWS 在已通过鉴权后升级连接并发一条错误帧：浏览器拿不到 WS 握手
// 失败的响应体，升级后发错误帧才能让前端显示「已不存在 / 目录未授权」并停止重连。
func rejectTerminalWS(w http.ResponseWriter, r *http.Request, reason, message string) {
	conn, reader, err := upgradeWebSocket(w, r)
	if err != nil {
		return
	}
	c := newWSClient(conn, reader, "")
	defer c.close()
	_ = c.SendJSON(termEvent{Type: "error", Reason: reason, Message: message})
	waitClientClose(c)
}

// waitClientClose 在读循环未启动时短暂等待客户端关闭，给最后一条错误帧留出
// 出队写出的时间（wsClient.close 会立刻关 socket，不等发送队列排空）。
func waitClientClose(c *wsClient) {
	_ = c.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		op, payload, err := wsframe.ReadMessage(c.r, 1<<20)
		if err != nil {
			return
		}
		switch op {
		case wsframe.OpClose:
			return
		case wsframe.OpPing:
			_ = c.writeFrame(wsframe.OpPong, payload)
		}
	}
}

// handleTerminalSlots 返回内置终端的占用情况。
//
// 为什么要这一条接口：终端是一条 WebSocket，而浏览器在握手被拒（429）时拿不到
// 响应体——`onerror` / `onclose` 只有通用失败，用户看到的就是「终端错误」，完全
// 不知道是名额满了。前端因此在建连**之前**先问一次这里，满了就直接给出可读提示，
// 不为它去开一条注定失败的连接（那条还会在服务端多打一行 429）。
func (s *Server) handleTerminalSlots(w http.ResponseWriter, r *http.Request) {
	used := s.terminals.Count()
	writeJSON(w, map[string]any{
		"used":  used,
		"limit": maxTerminals,
		"full":  used >= maxTerminals,
	})
}
