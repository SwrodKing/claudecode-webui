package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTerminalMCPInitializeAndTools(t *testing.T) {
	req := rpcRequest{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "initialize"}
	resp, ok := handleTerminalRPC(req)
	if !ok {
		t.Fatal("initialize 应返回响应")
	}
	result := resp.Result.(map[string]any)
	info := result["serverInfo"].(map[string]any)
	if info["name"] != "ccweb-terminal" {
		t.Fatalf("serverInfo = %v", info)
	}
	if !strings.Contains(result["instructions"].(string), "terminal_open") {
		t.Fatalf("instructions = %v", result["instructions"])
	}

	req = rpcRequest{JSONRPC: "2.0", ID: json.RawMessage(`2`), Method: "tools/list"}
	resp, _ = handleTerminalRPC(req)
	tools := resp.Result.(map[string]any)["tools"].([]map[string]any)
	names := map[string]bool{}
	for _, tool := range tools {
		names[tool["name"].(string)] = true
	}
	for _, want := range []string{"terminal_open", "terminal_send", "terminal_read", "terminal_list", "terminal_close"} {
		if !names[want] {
			t.Fatalf("缺少工具 %s: %v", want, names)
		}
	}
	if len(tools) != 5 {
		t.Fatalf("工具数量 = %d", len(tools))
	}
}

func TestTerminalMCPFormatHelpers(t *testing.T) {
	info := terminalInfoWire{
		ID: "t-1", Title: "dev", Cwd: "/work", Pid: 12, State: "running",
		Control: "agent", SandboxMode: "workspace-write",
	}
	opened := formatTerminalInfo(info, true)
	for _, want := range []string{"started terminal session t-1 (dev)", "sandbox: workspace-write", "cwd: /work", "control: agent"} {
		if !strings.Contains(opened, want) {
			t.Fatalf("opened = %q 缺少 %q", opened, want)
		}
	}
	list := formatTerminalList([]terminalInfoWire{info})
	if !strings.Contains(list, "t-1 (dev)") || !strings.Contains(list, "pid=12") || !strings.Contains(list, "control=agent") {
		t.Fatalf("list = %q", list)
	}
	if formatTerminalList(nil) != "(no terminal sessions)" {
		t.Fatalf("empty list = %q", formatTerminalList(nil))
	}
	code := 3
	send := formatTerminalSend(terminalSendWire{Text: "ok", WaitReason: "timeout", State: "exited", ExitCode: &code, Truncated: true})
	for _, want := range []string{"ok\n[wait: timeout]", "[session: exited code=3]", "[output truncated]"} {
		if !strings.Contains(send, want) {
			t.Fatalf("send = %q 缺少 %q", send, want)
		}
	}
	page := formatTerminalPage(terminalPageWire{Text: "line", TotalLines: 4, LineBegin: 1, LineEnd: 2})
	if page != "line\n[lines: 1-2 of 4]" {
		t.Fatalf("page = %q", page)
	}
}

func TestTerminalRPCPostUsesAuthHeader(t *testing.T) {
	var gotAuth, gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()
	c := &terminalRPC{basePath: srv.URL, token: "tok", client: srv.Client()}
	var out struct {
		OK bool `json:"ok"`
	}
	if err := c.post(context.Background(), "/api/internal/terminals/list", map[string]any{"conversation": "c1"}, &out); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer tok" || gotPath != "/api/internal/terminals/list" || gotBody["conversation"] != "c1" || !out.OK {
		t.Fatalf("auth=%q path=%q body=%v out=%+v", gotAuth, gotPath, gotBody, out)
	}
}
