// 持久终端的模型入口：`ccweb mcp-terminal`。
//
// 协议与其它 `ccweb mcp-*` 子命令一致：stdio 上换行分隔的 JSON-RPC 2.0，
// stdout 只能放协议帧。真正的终端（PTY / 输出缓冲 / 沙箱 / 侧栏标签）都在主进程；
// 本子进程只通过本机 unix socket 调主进程的内部 RPC。
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ccweb/backend/internal/config"
)

const terminalInstructions = "持久终端工具（terminal_open / terminal_send / terminal_read / terminal_list / terminal_close）在用户侧栏里打开可见的持久终端。" +
	"只在需要跨工具调用保留终端状态或交互式 stdin 时使用（开发服务器、watcher、REPL、调试器）；短命令与一次性操作继续使用 Bash / 文件工具。" +
	"terminal_open 打开后会在用户右侧栏出现标签页，用户可旁观并键入接管；用户接管后 terminal_send / terminal_close 会失败而 terminal_read 仍可读，用户交还后才能继续发送（交还后先 terminal_read 再 send）。" +
	"terminal_send 返回的 inferred_idle / timeout 不证明前台命令已经退出，不要把 sid 丢掉；及时 terminal_close 不再需要的会话。" +
	"绝不在终端里输入密码、一次性验证码等机密；需要提权的命令改用 Bash（可申请审批）。"

// terminalRPC 是 mcp-terminal 调主进程内部 RPC 的客户端。
type terminalRPC struct {
	basePath     string
	token        string
	client       *http.Client
	conversation string
	sessionCwd   string
}

func newTerminalRPC() *terminalRPC {
	cfg := config.Load(version)
	base := "http://unix" + strings.TrimRight(cfg.BaseURL, "/")
	transport := &http.Transport{
		// 只走本机 unix socket：主进程内部终端接口拒绝 TCP 通道。
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			d := &net.Dialer{Timeout: 5 * time.Second}
			return d.DialContext(ctx, "unix", cfg.AdminSock)
		},
		Proxy: nil,
	}
	return &terminalRPC{
		basePath:     base,
		token:        cfg.AuthToken,
		client:       &http.Client{Transport: transport, Timeout: 120 * time.Second},
		conversation: followSuperseded(currentConversationID()),
		sessionCwd:   strings.TrimSpace(os.Getenv(envSessionCWD)),
	}
}

func (c *terminalRPC) post(ctx context.Context, path string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.basePath+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return fmt.Errorf("连接主进程失败: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		var payload struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &payload)
		if payload.Error != "" {
			return errors.New(payload.Error)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("解析响应失败: %w", err)
		}
	}
	return nil
}

func (c *terminalRPC) requireConversation() error {
	if c.conversation == "" {
		return errors.New("当前会话没有可用的对话 id，无法使用持久终端")
	}
	return nil
}

func runMCPTerminal() int {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	defer func() { _ = out.Flush() }()

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeRPC(out, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析失败: " + err.Error()}})
			continue
		}
		if resp, ok := handleTerminalRPC(req); ok {
			writeRPC(out, resp)
		}
	}
	if err := in.Err(); err != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-terminal: 读取 stdin: %v\n", err)
		return 1
	}
	return 0
}

func handleTerminalRPC(req rpcRequest) (rpcResponse, bool) {
	id := req.ID
	isNotification := len(req.ID) == 0
	switch req.Method {
	case "initialize":
		return rpcResponse{ID: id, Result: map[string]any{
			"protocolVersion": "2025-06-18",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "ccweb-terminal", "version": version},
			"instructions":    terminalInstructions,
		}}, true
	case "notifications/initialized", "initialized", "notifications/cancelled":
		return rpcResponse{}, false
	case "ping":
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Result: map[string]any{}}, true
	case "tools/list":
		return rpcResponse{ID: id, Result: map[string]any{"tools": terminalToolDefs()}}, true
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return rpcResponse{ID: id, Result: errResult("参数解析失败: " + err.Error())}, true
		}
		return rpcResponse{ID: id, Result: callTerminalTool(params.Name, params.Arguments)}, true
	default:
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}}, true
	}
}

func terminalToolDefs() []map[string]any {
	sessionID := map[string]any{
		"type":        "string",
		"description": "Terminal session id returned by terminal_open or terminal_list.",
	}
	return []map[string]any{
		{
			"name": "terminal_open",
			"description": "Open a persistent terminal in the user's side panel. Use it only for long-running or interactive work that must survive across tool calls (dev servers, watchers, REPLs, debuggers). " +
				"Short one-shot commands should keep using Bash.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"cwd":  map[string]any{"type": "string", "description": "Initial working directory; relative paths resolve against the session working directory. Defaults to the session working directory."},
					"name": map[string]any{"type": "string", "description": "Optional display title (at most 120 characters), e.g. \"dev server\" or \"gdb\"."},
				},
				"additionalProperties": false,
			},
		},
		{
			"name": "terminal_send",
			"description": "Send text to a persistent terminal. By default Enter is submitted and the call waits for a prompt/stdin wait, output silence, timeout, or session exit. " +
				"An inferred_idle or timeout result does not prove the foreground command exited. Fails while the user controls the terminal.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId": sessionID,
					"text":      map[string]any{"type": "string", "description": "UTF-8 text to write to the terminal."},
					"submit":    map[string]any{"type": "boolean", "description": "Submit Enter after text (default true). Set false for partial REPL input or control sequences."},
				},
				"required":             []string{"sessionId", "text"},
				"additionalProperties": false,
			},
		},
		{
			"name":        "terminal_read",
			"description": "Read a bounded page of rendered plain-text output from a persistent terminal without sending input. Works even after the user takes over the terminal.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId": sessionID,
					"offset":    map[string]any{"type": "number", "description": "Newest-relative line offset (default 0)."},
					"count":     map[string]any{"type": "number", "description": "Requested line count (default 500)."},
				},
				"required":             []string{"sessionId"},
				"additionalProperties": false,
			},
		},
		{
			"name":        "terminal_list",
			"description": "List persistent terminal sessions owned by this conversation. Lines end with control=agent or control=user.",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "terminal_close",
			"description": "Close a persistent terminal owned by this conversation. If the agent still controls it the shell is ended; if the user has taken over, only the agent's ownership is released and the terminal keeps running for the user.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId": sessionID,
				},
				"required":             []string{"sessionId"},
				"additionalProperties": false,
			},
		},
	}
}

type terminalInfoWire struct {
	ID            string `json:"id"`
	Title         string `json:"title,omitempty"`
	Cwd           string `json:"cwd"`
	Shell         string `json:"shell"`
	Pid           int    `json:"pid"`
	Cols          uint16 `json:"cols"`
	Rows          uint16 `json:"rows"`
	State         string `json:"state"`
	ExitCode      *int   `json:"exit_code,omitempty"`
	Origin        string `json:"origin,omitempty"`
	Control       string `json:"control,omitempty"`
	SandboxMode   string `json:"sandbox_mode,omitempty"`
	AgentReleased bool   `json:"agent_released,omitempty"`
}

type terminalSendWire struct {
	Text       string `json:"text"`
	WaitReason string `json:"wait_reason"`
	State      string `json:"state"`
	ExitCode   *int   `json:"exit_code,omitempty"`
	Truncated  bool   `json:"truncated"`
}

type terminalPageWire struct {
	Text       string `json:"text"`
	TotalLines int    `json:"total_lines"`
	LineBegin  int    `json:"line_begin"`
	LineEnd    int    `json:"line_end"`
	Truncated  bool   `json:"truncated"`
}

func callTerminalTool(name string, rawArgs json.RawMessage) toolContent {
	args := bytes.TrimSpace(rawArgs)
	if len(args) == 0 {
		args = []byte("{}")
	}
	rpc := newTerminalRPC()
	if err := rpc.requireConversation(); err != nil {
		return errResult(err.Error())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	switch name {
	case "terminal_open":
		var in struct {
			Cwd  string `json:"cwd"`
			Name string `json:"name"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
		cwd := strings.TrimSpace(in.Cwd)
		if cwd != "" && !filepath.IsAbs(cwd) && rpc.sessionCwd != "" {
			cwd = filepath.Join(rpc.sessionCwd, cwd)
		}
		if cwd == "" {
			cwd = rpc.sessionCwd
		}
		var info terminalInfoWire
		err := rpc.post(ctx, "/api/internal/terminals/open", map[string]any{
			"conversation": rpc.conversation,
			"cwd":          cwd,
			"title":        strings.TrimSpace(in.Name),
		}, &info)
		if err != nil {
			return errResult(err.Error())
		}
		return okResult(formatTerminalInfo(info, true))

	case "terminal_send":
		var in struct {
			SessionID string `json:"sessionId"`
			Text      string `json:"text"`
			Submit    *bool  `json:"submit"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
		id := strings.TrimSpace(in.SessionID)
		if id == "" {
			return errResult("sessionId 不能为空")
		}
		submit := true
		if in.Submit != nil {
			submit = *in.Submit
		}
		var result terminalSendWire
		err := rpc.post(ctx, "/api/internal/terminals/send", map[string]any{
			"conversation": rpc.conversation,
			"id":           id,
			"text":         in.Text,
			"submit":       submit,
		}, &result)
		if err != nil {
			return errResult(err.Error())
		}
		return okResult(formatTerminalSend(result))

	case "terminal_read":
		var in struct {
			SessionID string `json:"sessionId"`
			Offset    int    `json:"offset"`
			Count     int    `json:"count"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
		id := strings.TrimSpace(in.SessionID)
		if id == "" {
			return errResult("sessionId 不能为空")
		}
		var page terminalPageWire
		err := rpc.post(ctx, "/api/internal/terminals/read", map[string]any{
			"conversation": rpc.conversation,
			"id":           id,
			"offset":       in.Offset,
			"count":        in.Count,
		}, &page)
		if err != nil {
			return errResult(err.Error())
		}
		return okResult(formatTerminalPage(page))

	case "terminal_list":
		var list []terminalInfoWire
		if err := rpc.post(ctx, "/api/internal/terminals/list", map[string]any{
			"conversation": rpc.conversation,
		}, &list); err != nil {
			return errResult(err.Error())
		}
		return okResult(formatTerminalList(list))

	case "terminal_close":
		var in struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
		id := strings.TrimSpace(in.SessionID)
		if id == "" {
			return errResult("sessionId 不能为空")
		}
		var result struct {
			Outcome string `json:"outcome"`
		}
		if err := rpc.post(ctx, "/api/internal/terminals/close", map[string]any{
			"conversation": rpc.conversation,
			"id":           id,
		}, &result); err != nil {
			return errResult(err.Error())
		}
		if result.Outcome == "released" {
			return okResult(fmt.Sprintf("released terminal session %s (the user keeps it running)", id))
		}
		return okResult(fmt.Sprintf("closed terminal session %s", id))

	default:
		return errResult("未知工具: " + name)
	}
}

func formatTerminalInfo(info terminalInfoWire, opened bool) string {
	label := info.ID
	if info.Title != "" {
		label += " (" + info.Title + ")"
	}
	kind := "shell"
	if info.SandboxMode != "" {
		kind += ", sandbox: " + info.SandboxMode
	}
	if opened {
		return fmt.Sprintf("started terminal session %s [type: %s]\ncwd: %s\npid: %d\nstate: %s\ncontrol: %s",
			label, kind, info.Cwd, info.Pid, info.State, info.Control)
	}
	return fmt.Sprintf("%s [type: %s] %s%s cwd=%s control=%s",
		label, kind, info.State, pidSuffix(info.Pid), info.Cwd, info.Control)
}

func pidSuffix(pid int) string {
	if pid > 0 {
		return fmt.Sprintf(" pid=%d", pid)
	}
	return ""
}

func formatTerminalSend(result terminalSendWire) string {
	output := result.Text
	if output == "" {
		output = "(no new output)"
	}
	status := result.State
	if status == "exited" {
		code := "null"
		if result.ExitCode != nil {
			code = fmt.Sprint(*result.ExitCode)
		}
		status = "exited code=" + code
	}
	out := output + "\n[wait: " + result.WaitReason + "]\n[session: " + status + "]"
	if result.Truncated {
		out += "\n[output truncated]"
	}
	return out
}

func formatTerminalPage(page terminalPageWire) string {
	text := page.Text
	if text == "" {
		text = "(no retained output)"
	}
	out := fmt.Sprintf("%s\n[lines: %d-%d of %d]", text, page.LineBegin, page.LineEnd, page.TotalLines)
	if page.Truncated {
		out += "\n[output truncated]"
	}
	return out
}

func formatTerminalList(list []terminalInfoWire) string {
	if len(list) == 0 {
		return "(no terminal sessions)"
	}
	lines := make([]string, 0, len(list))
	for _, info := range list {
		lines = append(lines, formatTerminalInfo(info, false))
	}
	return strings.Join(lines, "\n")
}
