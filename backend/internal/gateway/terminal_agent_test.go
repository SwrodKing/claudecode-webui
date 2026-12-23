package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/sandboxbin"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/terminal"
)

type recordingHubClient struct {
	mu     sync.Mutex
	events []WireEvent
}

func (c *recordingHubClient) SendJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var ev WireEvent
	if err := json.Unmarshal(raw, &ev); err != nil {
		return err
	}
	c.mu.Lock()
	c.events = append(c.events, ev)
	c.mu.Unlock()
	return nil
}

func (c *recordingHubClient) snapshot() []WireEvent {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]WireEvent(nil), c.events...)
}

func TestTerminalToolsPreAllowedHybridPolicy(t *testing.T) {
	cases := []struct {
		mode      string
		sandbox   bool
		bwrap     bool
		wantAllow bool
	}{
		{manager.ModeWorkspaceEdit, true, true, true},
		{manager.ModeReadOnly, true, true, true},
		{manager.ModeWorkspaceEdit, false, true, false},
		{manager.ModeWorkspaceEdit, true, false, false},
		{"default", true, true, false},
		{"acceptEdits", true, true, false},
		{"bypassPermissions", true, true, false},
		{manager.ModeReadOnly, true, false, false},
	}
	for _, tc := range cases {
		if got := TerminalToolsPreAllowed(tc.mode, tc.sandbox, tc.bwrap); got != tc.wantAllow {
			t.Fatalf("TerminalToolsPreAllowed(%q, %v, %v) = %v, want %v", tc.mode, tc.sandbox, tc.bwrap, got, tc.wantAllow)
		}
	}
	rules := TerminalToolRules()
	if len(rules) != 5 {
		t.Fatalf("TerminalToolRules = %v", rules)
	}
	for _, want := range []string{
		"mcp__ccweb-terminal__terminal_open",
		"mcp__ccweb-terminal__terminal_send",
		"mcp__ccweb-terminal__terminal_read",
		"mcp__ccweb-terminal__terminal_list",
		"mcp__ccweb-terminal__terminal_close",
	} {
		found := false
		for _, got := range rules {
			if got == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("缺少 %s: %v", want, rules)
		}
	}
}

func TestEnsureTerminalMCPDefaultOffAndToggle(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)

	if err := srv.EnsureTerminalMCP(); err != nil {
		t.Fatalf("默认 EnsureTerminalMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err == nil {
		t.Fatal("默认关闭时不应注册 ccweb-terminal")
	}

	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TerminalEnabled: &on}); err != nil {
		t.Fatalf("开启设置: %v", err)
	}
	if err := srv.EnsureTerminalMCP(); err != nil {
		t.Fatalf("开启后 EnsureTerminalMCP: %v", err)
	}
	got, err := srv.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer)
	if err != nil {
		t.Fatalf("开启后应注册: %v", err)
	}
	if got.Type != mcp.TypeStdio || len(got.Args) != 1 || got.Args[0] != "mcp-terminal" {
		t.Fatalf("配置不对: %+v", got)
	}
	if !got.AlwaysLoad {
		t.Fatal("持久终端服务必须 alwaysLoad")
	}
	if got.Env["CCWEB_DATA_DIR"] != srv.d.Cfg.DataDir {
		t.Fatalf("env = %v", got.Env)
	}
	if _, ok := got.Env["CCWEB_AUTH_TOKEN"]; ok {
		t.Fatalf("MCP 配置不应写入访问令牌: %v", got.Env)
	}
	if !isBuiltinMcp(mcp.ScopeUser, TerminalMCPServer) {
		t.Fatal("持久终端应算内置服务")
	}
	if !TerminalMCPServerRegistered([]mcp.Server{{Name: TerminalMCPServer, Scope: mcp.ScopeUser}}) {
		t.Fatal("未停用的用户级服务应算已注册")
	}
	if TerminalMCPServerRegistered([]mcp.Server{{Name: TerminalMCPServer, Scope: mcp.ScopeUser, Disabled: true}}) {
		t.Fatal("停用暂存不算已注册")
	}
	if TerminalMCPServerRegistered([]mcp.Server{{Name: TerminalMCPServer, Scope: mcp.ScopeProject}}) {
		t.Fatal("项目级同名服务不算")
	}

	off := false
	if _, err := srv.d.Settings.Apply(settings.Patch{TerminalEnabled: &off}); err != nil {
		t.Fatalf("关闭设置: %v", err)
	}
	if err := srv.EnsureTerminalMCP(); err != nil {
		t.Fatalf("关闭后 EnsureTerminalMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err == nil {
		t.Fatal("关闭后不应残留 ccweb-terminal")
	}
}

func TestPutSettingsSyncsTerminalMCP(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)
	rec := mcpReq(t, srv, http.MethodPut, "/api/settings", "secret", `{"terminal_enabled":true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/settings = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err != nil {
		t.Fatalf("保存后应立刻注册: %v", err)
	}
	rec = mcpReq(t, srv, http.MethodPut, "/api/settings", "secret", `{"terminal_enabled":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭 PUT = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err == nil {
		t.Fatal("关闭后应立刻摘除")
	}
}

func TestBuildBwrapArgvModes(t *testing.T) {
	write := buildBwrapArgv("/usr/bin/bwrap", "/bin/bash", "/work/app", terminal.SandboxWorkspaceWrite)
	joined := strings.Join(write, " ")
	for _, want := range []string{
		"--die-with-parent", "--unshare-all", "--share-net",
		"--ro-bind / /", "--dev /dev", "--proc /proc",
		"--bind /work/app /work/app", "--bind /tmp /tmp", "--bind /dev/shm /dev/shm",
		"--chdir /work/app", "-- /bin/bash",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("workspace-write argv 缺少 %q: %v", want, write)
		}
	}
	ro := strings.Join(buildBwrapArgv("/usr/bin/bwrap", "/bin/bash", "/work/app", terminal.SandboxReadOnly), " ")
	if strings.Contains(ro, "--bind /work/app /work/app") || strings.Contains(ro, "--bind /tmp") {
		t.Fatalf("read-only 不应挂可写目录: %v", ro)
	}
	if !strings.Contains(ro, "--chdir /work/app -- /bin/bash") {
		t.Fatalf("read-only argv 不完整: %v", ro)
	}
}

func TestInternalTerminalAPIAuthChannelAndLifecycle(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	root := srv.d.ProjectsRoot

	// 未带令牌：401。
	req := httptest.NewRequest(http.MethodPost, "/api/internal/terminals/open", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，得到 %d", rec.Code)
	}

	// 内部接口只认 unix 通道：TCP 通道即使通过鉴权也拒绝。
	body := `{"conversation":"conv-1","cwd":` + quoteJSON(root) + `}`
	req = httptest.NewRequest(http.MethodPost, "/api/internal/terminals/open", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("TCP 通道访问内部终端接口应 403，得到 %d: %s", rec.Code, rec.Body.String())
	}

	// 设置关闭时拒绝创建。
	req = httptest.NewRequest(http.MethodPost, "/api/internal/terminals/open", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("开关关闭时应 403，得到 %d: %s", rec.Code, rec.Body.String())
	}

	shell, err := terminal.FindShell("")
	if err != nil {
		t.Skipf("没有可用 shell: %v", err)
	}
	if probe, err := terminal.Start(shell, root, 80, 24); err != nil {
		t.Skipf("无法启动 PTY: %v", err)
	} else {
		_ = probe.Close()
	}

	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TerminalEnabled: &on}); err != nil {
		t.Fatal(err)
	}
	// 这个用例测内部 RPC 生命周期，不测沙箱；关掉沙箱开关让默认权限档位回落到
	// native default（否则 workspaceEdit 档在缺少 sandboxbin 时会 fail-closed）。
	off := false
	if _, err := srv.d.Settings.Apply(settings.Patch{SandboxEnabled: &off}); err != nil {
		t.Fatal(err)
	}
	// 订阅对话事件：agent 终端创建应广播 terminal.open。
	sub := &recordingHubClient{}
	srv.d.Hub.Subscribe("conv-1", sub)

	req = httptest.NewRequest(http.MethodPost, "/api/internal/terminals/open", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建 code = %d: %s", rec.Code, rec.Body.String())
	}
	var created terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ID == "" || created.Origin != terminal.OriginAgent || created.Control != terminal.ControlAgent {
		t.Fatalf("created = %+v", created)
	}
	// 广播的 terminal.open 带上同一个 id。
	foundEvent := false
	for _, ev := range sub.snapshot() {
		if ev.Kind != "terminal.open" || ev.SID != "conv-1" {
			continue
		}
		var info terminal.Info
		if err := json.Unmarshal(ev.Data, &info); err == nil && info.ID == created.ID {
			foundEvent = true
		}
	}
	if !foundEvent {
		t.Fatalf("没有广播 terminal.open: %+v", sub.snapshot())
	}

	call := func(path, payload string) (*httptest.ResponseRecorder, string) {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(payload))
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec, rec.Body.String()
	}
	// list 只列出当前对话的 agent 终端。
	rec, text := call("/api/internal/terminals/list", `{"conversation":"conv-1"}`)
	if rec.Code != http.StatusOK || !strings.Contains(text, created.ID) {
		t.Fatalf("list = %d %s", rec.Code, text)
	}
	rec, text = call("/api/internal/terminals/list", `{"conversation":"other"}`)
	if rec.Code != http.StatusOK || strings.Contains(text, created.ID) {
		t.Fatalf("外对话 list 不应包含该终端: %d %s", rec.Code, text)
	}
	// send + read。
	rec, text = call("/api/internal/terminals/send", `{"conversation":"conv-1","id":`+quoteJSON(created.ID)+`,"text":"echo ccweb-agent-ok"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("send = %d %s", rec.Code, text)
	}
	rec, text = call("/api/internal/terminals/read", `{"conversation":"conv-1","id":`+quoteJSON(created.ID)+`,"count":100}`)
	if rec.Code != http.StatusOK || !strings.Contains(text, "ccweb-agent-ok") {
		t.Fatalf("read = %d %s", rec.Code, text)
	}
	// 外对话不能 send/read/close。
	rec, _ = call("/api/internal/terminals/send", `{"conversation":"other","id":`+quoteJSON(created.ID)+`,"text":"x"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("外对话 send 应 404，得到 %d", rec.Code)
	}
	// handback 对仍由 agent 控制的终端直接 returned。
	req = httptest.NewRequest(http.MethodPost, "/api/terminals/"+created.ID+"/handback", strings.NewReader(`{"confirmed":false}`))
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"returned"`) {
		t.Fatalf("handback = %d %s", rec.Code, rec.Body.String())
	}
	// close 结束终端。
	rec, text = call("/api/internal/terminals/close", `{"conversation":"conv-1","id":`+quoteJSON(created.ID)+`}`)
	if rec.Code != http.StatusOK || !strings.Contains(text, `"closed"`) {
		t.Fatalf("close = %d %s", rec.Code, text)
	}
	if _, ok := srv.terminals.Get(created.ID); ok {
		t.Fatal("close 后终端应移除")
	}
}

func TestInternalTerminalOpenFailsClosedWithoutSandbox(t *testing.T) {
	srv, mgr := newTestServer(t, "secret")
	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TerminalEnabled: &on}); err != nil {
		t.Fatal(err)
	}
	// 这条会话按 readOnly 启动（会被预放行），但服务器没有可用的 sandboxbin：
	// 不能悄悄退回无沙箱启动。
	mgr.listed = []manager.Info{{
		ID:             "conv-ro",
		Cwd:            srv.d.ProjectsRoot,
		State:          "ready",
		PermissionMode: manager.ModeReadOnly,
	}}
	body := `{"conversation":"conv-ro","cwd":` + quoteJSON(srv.d.ProjectsRoot) + `}`
	req := httptest.NewRequest(http.MethodPost, "/api/internal/terminals/open", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("沙箱不可用时 open = %d，期望 409: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "沙箱") {
		t.Fatalf("错误应说明沙箱不可用: %s", rec.Body.String())
	}
}

func TestInternalTerminalSandboxedBwrapEndToEnd(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bwrap 沙箱仅支持 Linux")
	}
	if _, err := exec.LookPath("bwrap"); err != nil {
		t.Skipf("没有可用 bwrap: %v", err)
	}
	srv, _ := newTestServer(t, "secret")
	srv.d.Sandbox = sandboxbin.New(filepath.Join(t.TempDir(), "sandbox"))
	root := srv.d.ProjectsRoot
	// 对话记录里的档位与存活会话启动档位故意不同：沙箱应按**会话启动档位**决定
	// （预放行也是按它算的），不能让热切换后的记录把沙箱换掉。
	store := withConversationStore(t, srv)
	if err := store.Touch("conv-ro", root); err != nil {
		t.Fatal(err)
	}
	if err := store.SetPermissionMode("conv-ro", manager.ModeWorkspaceEdit); err != nil {
		t.Fatal(err)
	}
	srv.d.Manager.(*fakeMgr).listed = []manager.Info{
		{ID: "conv-sbx", Cwd: root, State: "ready", PermissionMode: manager.ModeWorkspaceEdit},
		{ID: "conv-ro", Cwd: root, State: "ready", PermissionMode: manager.ModeReadOnly},
	}
	shell, err := terminal.FindShell("")
	if err != nil {
		t.Skipf("没有可用 shell: %v", err)
	}
	if probe, err := terminal.Start(shell, root, 80, 24); err != nil {
		t.Skipf("无法启动 PTY: %v", err)
	} else {
		_ = probe.Close()
	}
	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TerminalEnabled: &on}); err != nil {
		t.Fatal(err)
	}
	post := func(path, payload string) (*httptest.ResponseRecorder, string) {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(payload))
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec, rec.Body.String()
	}
	rec, text := post("/api/internal/terminals/open", `{"conversation":"conv-sbx","cwd":`+quoteJSON(root)+`,"title":"sandbox"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("open = %d %s", rec.Code, text)
	}
	var created terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.SandboxMode != terminal.SandboxWorkspaceWrite {
		t.Fatalf("默认 workspaceEdit 下应套 workspace-write 沙箱，得到 %q", created.SandboxMode)
	}
	// 沙箱内：工作区可写、根只读。
	rec, text = post("/api/internal/terminals/send",
		`{"conversation":"conv-sbx","id":`+quoteJSON(created.ID)+`,"text":"echo sbx-ok; touch sbx-write-ok; touch /etc/ccweb-nope 2>/dev/null || echo root-ro-ok"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("send = %d %s", rec.Code, text)
	}
	var sent terminal.AgentSendResult
	if err := json.Unmarshal(rec.Body.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sent.Text, "sbx-ok") || !strings.Contains(sent.Text, "root-ro-ok") {
		t.Fatalf("沙箱命令输出 = %q", sent.Text)
	}
	if sent.WaitReason != "stdin_read" {
		t.Fatalf("回提示符后应以 stdin_read 结算（前台 shell 检测），得到 %q / %q", sent.WaitReason, sent.Text)
	}
	if _, err := os.Stat(filepath.Join(root, "sbx-write-ok")); err != nil {
		t.Fatalf("工作区应可写: %v", err)
	}
	if _, err := os.Stat("/etc/ccweb-nope"); err == nil {
		t.Fatal("沙箱内不应能写 /etc")
	}
	post("/api/internal/terminals/close", `{"conversation":"conv-sbx","id":`+quoteJSON(created.ID)+`}`)

	// 存活会话按 readOnly 启动时，即使记录里写着 workspaceEdit 也必须用 read-only 沙箱。
	rec, text = post("/api/internal/terminals/open", `{"conversation":"conv-ro","cwd":`+quoteJSON(root)+`}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("readOnly open = %d %s", rec.Code, text)
	}
	var ro terminal.Info
	if err := json.Unmarshal(rec.Body.Bytes(), &ro); err != nil {
		t.Fatal(err)
	}
	if ro.SandboxMode != terminal.SandboxReadOnly {
		t.Fatalf("会话启动档为 readOnly 时应套 read-only 沙箱，得到 %q", ro.SandboxMode)
	}
	post("/api/internal/terminals/close", `{"conversation":"conv-ro","id":`+quoteJSON(ro.ID)+`}`)
}
