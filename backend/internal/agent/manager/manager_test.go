package manager

import (
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ccweb/backend/internal/agent/process"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/settings"
)

func TestNewUUIDAndValidation(t *testing.T) {
	id, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	if !validUUID(id) {
		t.Fatalf("newUUID 生成的不是合法 UUID: %q", id)
	}
	if id[14] != '4' {
		t.Fatalf("UUID 版本位 = %c, want 4", id[14])
	}
	for _, bad := range []string{"", "not-a-uuid", "../../etc/passwd", "11111111-2222-3333-4444-55555555555"} {
		if validUUID(bad) {
			t.Fatalf("%q 不应通过校验", bad)
		}
	}
}

// 同一个 key 的并发创建只应真正执行一次，其余调用共享结果。
//
// 这是把 spawn+握手移出 createMu 之后仍然「不多起 claude」的保证。
func TestCreateOnceSharesConcurrentResult(t *testing.T) {
	m := &Manager{creating: make(map[string]*pendingCreate)}
	var calls atomic.Int32
	const n = 5

	start := make(chan struct{})
	infos := make([]Info, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			info, err := m.createOnce("id:same", func() (Info, error) {
				calls.Add(1)
				time.Sleep(30 * time.Millisecond)
				return Info{ID: "same", Cwd: "/tmp/x"}, nil
			})
			if err != nil {
				t.Errorf("createOnce: %v", err)
			}
			infos[i] = info
		}(i)
	}
	close(start)
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("创建执行了 %d 次，want 1", got)
	}
	for i, info := range infos {
		if info.ID != "same" {
			t.Fatalf("第 %d 个调用拿到 %+v", i, info)
		}
	}
	// 完成后登记表要清空，后续调用才能重新创建。
	m.createMu.Lock()
	left := len(m.creating)
	m.createMu.Unlock()
	if left != 0 {
		t.Fatalf("creating 残留 %d 项", left)
	}
}

// Fork 的 id 校验必须在起进程之前完成：非法 id 不能把 claude 拉起来。
func TestForkRejectsInvalidID(t *testing.T) {
	m := &Manager{}
	if _, err := m.Fork("not-a-uuid", "/tmp", "", ""); err == nil {
		t.Fatal("非法 id 应报错")
	}
}

// StartFresh 用同一个 id 新建（对话在 claude 那边没有转录时的退路）：
// 校验同样必须在起进程之前完成，否则会留下一个来路不明的 id。
func TestStartFreshRejectsInvalidInput(t *testing.T) {
	m := &Manager{}
	if _, err := m.StartFresh("not-a-uuid", "/tmp", "", ""); err == nil {
		t.Fatal("非法 id 应报错")
	}
	id, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.StartFresh(id, "/definitely/not/here", "", ""); err == nil {
		t.Fatal("不存在的目录应报错")
	}
}

// 删除某个 claude 版本前，要能列出还跑在这个二进制上的会话，并把它们真正结束。
//
// 用「复制一份 /bin/sh 到版本目录冒充 claude」的方式造两个不同 bin 的进程：
// Proc.bin 就是 Spawn 时传的路径，这样才测得到按二进制路径筛选的逻辑。
func TestSessionsUsingAndClose(t *testing.T) {
	dir := t.TempDir()
	fakeBin := func(name string) string {
		t.Helper()
		src, err := os.ReadFile("/bin/sh")
		if err != nil {
			t.Skipf("没有 /bin/sh，跳过：%v", err)
		}
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, src, 0o755); err != nil {
			t.Fatalf("写测试二进制: %v", err)
		}
		return p
	}
	spawn := func(bin string) *process.Proc {
		t.Helper()
		p, err := process.Spawn(bin, []string{"-c", "sleep 30"}, dir, nil)
		if err != nil {
			t.Fatalf("Spawn(%s): %v", bin, err)
		}
		t.Cleanup(func() { _ = p.Close() })
		return p
	}

	binA, binB := fakeBin("claude-a"), fakeBin("claude-b")
	procA, procB := spawn(binA), spawn(binB)

	m := &Manager{
		sessions:        map[string]*session.Session{},
		procs:           map[string]*process.Proc{},
		metas:           map[string]meta{},
		closingSessions: map[string]chan struct{}{},
	}
	m.sessions["sess-a"] = session.New("sess-a", dir, procA, func(session.Event) {})
	m.procs["sess-a"] = procA
	m.sessions["sess-b"] = session.New("sess-b", dir, procB, func(session.Event) {})
	m.procs["sess-b"] = procB
	// 已关闭但还没被 pruneClosed 摘掉的会话不再持有进程，不算「使用中」。
	_ = m.sessions["sess-b"].Close()

	if got := m.SessionsUsing(binA); len(got) != 1 || got[0] != "sess-a" {
		t.Fatalf("SessionsUsing(binA) = %v, want [sess-a]", got)
	}
	if got := m.SessionsUsing(binB); len(got) != 0 {
		t.Fatalf("已关闭的会话不应算使用中: %v", got)
	}

	if closed := m.CloseSessionsUsing(binA); len(closed) != 1 || closed[0] != "sess-a" {
		t.Fatalf("CloseSessionsUsing = %v, want [sess-a]", closed)
	}
	if got := m.SessionsUsing(binA); len(got) != 0 {
		t.Fatalf("结束后不应再列出: %v", got)
	}

	// 返回时进程必须已经退出：调用方紧接着就要删掉这个二进制。
	gone := make(chan struct{})
	go func() {
		_ = procA.Wait()
		close(gone)
	}()
	select {
	case <-gone:
	case <-time.After(3 * time.Second):
		t.Fatal("CloseSessionsUsing 返回时进程还在跑")
	}
}

// 任务清单工具固定放行，且不能污染装配层交回来的切片（它有富余容量时会被 append 写进底层数组）。
//
// 这里覆盖的是「ccweb MCP 不在」的回退路径（旧行为）：放行 CLI 内置 Task 工具。
func TestSessionToolRulesAlwaysAllowsTaskTools(t *testing.T) {
	allow, deny, mcpTodo := sessionToolRules(nil, "")
	if mcpTodo {
		t.Fatal("没有 ccweb todo_write 时不应走 MCP 任务清单")
	}
	for _, want := range taskToolNames {
		if !slices.Contains(allow, want) {
			t.Fatalf("--allowedTools 缺少 %s：%v", want, allow)
		}
	}
	if len(deny) != 0 {
		t.Fatalf("没有装配规则时不该有禁用项：%v", deny)
	}

	shared := make([]string, 2, 8)
	shared[0], shared[1] = "mcp__a__b", "mcp__c__d"
	allow, deny, mcpTodo = sessionToolRules(func(string) ([]string, []string) { return shared, []string{"WebSearch"} }, "")
	if mcpTodo {
		t.Fatal("allow 里没有 todo_write 时不应走 MCP 任务清单")
	}
	if len(shared) != 2 || shared[0] != "mcp__a__b" || shared[1] != "mcp__c__d" {
		t.Fatalf("装配层的切片被改写了：%v", shared)
	}
	if !slices.Contains(allow, "mcp__a__b") || !slices.Contains(allow, taskToolNames[0]) {
		t.Fatalf("规则与任务清单工具都要保留：%v", allow)
	}
	if len(deny) != 1 || deny[0] != "WebSearch" {
		t.Fatalf("禁用项应原样带出：%v", deny)
	}
}

// ccweb MCP 的 todo_write 可用时，由它替代 CLI 内置任务工具：内置那套进 deny，
// 避免快照与增量两套清单同时被模型使用；调用方据此注入 CCWEB_TODO_WRITE。
func TestSessionToolRulesPrefersMcpTodoWrite(t *testing.T) {
	allow, deny, mcpTodo := sessionToolRules(func(string) ([]string, []string) {
		return []string{"mcp__ccweb__schedule_create", mcpTodoWriteTool}, nil
	}, "")
	if !mcpTodo {
		t.Fatal("todo_write 在 allow 里时应走 MCP 任务清单")
	}
	if !slices.Contains(allow, mcpTodoWriteTool) {
		t.Fatalf("todo_write 应在 allow 里: %v", allow)
	}
	for _, name := range taskToolNames {
		if slices.Contains(allow, name) {
			t.Fatalf("MCP 接管时不应再放行内置任务工具 %s: %v", name, allow)
		}
	}
	for _, name := range builtinTaskToolNames {
		if !slices.Contains(deny, name) {
			t.Fatalf("MCP 接管时应禁用内置任务工具 %s: %v", name, deny)
		}
	}
}

// 空闲回收阈值的唯一来源是设置项；没有 store（单测）时回落到默认值。
//
// 这一条挡的是「界面上改成 45 分钟，进程仍按启动时那份配置回收」——
// 阈值必须是每次扫描现读，不能是启动快照。
func TestIdleTimeoutReadsSettingsLive(t *testing.T) {
	store, err := settings.Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatalf("settings.Open: %v", err)
	}
	m := &Manager{store: store}

	if got := m.idleTimeout(); got != 10*time.Minute {
		t.Fatalf("默认应取设置项 10 分钟，实际 %s", got)
	}

	want := 45
	if _, err := store.Apply(settings.Patch{IdleMinutes: &want}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := m.idleTimeout(); got != 45*time.Minute {
		t.Fatalf("改完设置应立刻生效，实际 %s", got)
	}

	// 没接 store（单测装配）时回落到默认值，不会算出 0 让回收循环疯转。
	bare := &Manager{}
	if got := bare.idleTimeout(); got != 10*time.Minute {
		t.Fatalf("没有 store 时应回落到默认值，实际 %s", got)
	}
}

// 常驻会话数的唯一来源也是设置项：每次新建现读，没有 store 时回落到默认值。
//
// 挡的是「设置页改成 6、实际仍按启动快照拦」：上限必须在 createWith 里现读。
func TestMaxSessionsReadsSettingsLive(t *testing.T) {
	store, err := settings.Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatalf("settings.Open: %v", err)
	}
	m := &Manager{store: store}

	if got := m.maxSessions(); got != settings.DefaultMaxSessions {
		t.Fatalf("默认应取设置项 %d，实际 %d", settings.DefaultMaxSessions, got)
	}

	want := 12
	if _, err := store.Apply(settings.Patch{MaxSessions: &want}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := m.maxSessions(); got != 12 {
		t.Fatalf("改完设置应立刻生效，实际 %d", got)
	}

	// 没接 store（单测装配）时回落到默认值，不能是 0——那会让所有新建都被挡住。
	bare := &Manager{}
	if got := bare.maxSessions(); got != settings.DefaultMaxSessions {
		t.Fatalf("没有 store 时应回落到默认值，实际 %d", got)
	}
}

// `/clear` 之后 manager 的键要换到新 id，而且**不能顺手改会话对象的 ID 字段**：
// 那个字段是外部按 id 找会话的键（sessions/procs/metas 三张表都用它），改了会让
// 表与对象对不上；真正的「当前 id」由 Session.CurrentID 持锁维护。
//
// 同时验证事件路由：换 id 之后事件必须按**新** id 上报（hub 的订阅已经搬过去了），
// 而 `session.replaced` 本身必须按**旧** id 上报（订阅还没搬）。
func TestRenameKeepsSessionIDFieldAndRoutesEvents(t *testing.T) {
	type got struct {
		topic string
		kind  string
	}
	var mu sync.Mutex
	var events []got

	// 直接用 session.New 造一个不握手的会话：这里只测 Rename 的登记表与路由，
	// 不需要真的起 claude。
	sess := session.New("old", t.TempDir(), nil, nil)
	m := &Manager{
		sessions:        map[string]*session.Session{"old": sess},
		procs:           map[string]*process.Proc{},
		metas:           map[string]meta{"old": {Provider: "p", Model: "m", Effort: "high"}},
		closingSessions: map[string]chan struct{}{},
		emit: func(topic string, ev session.Event) {
			mu.Lock()
			events = append(events, got{topic: topic, kind: ev.Kind})
			mu.Unlock()
		},
	}

	if ok := m.Rename("old", "new"); !ok {
		t.Fatal("Rename 应当成功")
	}
	if _, ok := m.sessions["old"]; ok {
		t.Fatal("旧 id 上还挂着会话")
	}
	if got, ok := m.sessions["new"]; !ok || got != sess {
		t.Fatal("新 id 上应当是同一个会话对象（不重启进程）")
	}
	if got := m.metas["new"]; got.Effort != "high" {
		t.Fatalf("meta 没跟着搬: %+v", got)
	}
	if sess.ID != "old" {
		t.Fatalf("Rename 不该改 Session.ID（得到 %q）：当前 id 由 CurrentID 持锁维护", sess.ID)
	}

	// 新 id 上能按 id 取回同一个会话（后续 prompt 走的是这条路径）。
	if got, ok := m.Get("new"); !ok || got != sess {
		t.Fatal("Get(new) 应当返回同一个会话对象")
	}
	if _, ok := m.Get("old"); ok {
		t.Fatal("Get(old) 不该再取到会话")
	}
	// List 报的是会话**当前**的 id（CurrentID）。这里会话自己还没收到带新 id 的
	// init，所以它仍然自认旧 id——真实顺序是「会话先从 init 学到新 id（并广播
	// session.replaced），装配层再 Rename」，那时两边一致。Rename 只负责换键。
	if list := m.List(); len(list) != 1 || list[0].ID != "old" {
		t.Fatalf("List = %+v（会话还没见过新 id，应当仍报旧 id）", list)
	}

	// 目标 id 已被占用时不搬（会摘掉另一个进程）。
	sess2 := session.New("other", t.TempDir(), nil, nil)
	m.sessions["taken"] = sess2
	if m.Rename("new", "taken") {
		t.Fatal("目标 id 已存在时不该搬")
	}
	if m.sessions["new"] != sess {
		t.Fatal("搬失败时原登记不该被改动")
	}
}

// 没接 watcher（单测装配 / 没有网关的场合）时必须按「没人看」处理。
//
// 「有人看」是**豁免**回收的理由，判错方向代价完全不同：返回值反了会让每一个
// 空对话都永久豁免，攒到常驻上限之后既新建不了对话、也没地方关掉它们。
func TestWatcherDefaultsToNobodyWatching(t *testing.T) {
	m := &Manager{}
	if m.isWatched("s1") {
		t.Fatal("没接 watcher 时应按「没人看」处理")
	}
	m.SetWatcher(func(id string) bool { return id == "s1" })
	if !m.isWatched("s1") {
		t.Fatal("watcher 说有页面连着，isWatched 应当同样回答")
	}
	if m.isWatched("s2") {
		t.Fatal("watcher 说不认识这个会话，isWatched 不该自己编")
	}
}

// NormalizeMode：空串（老客户端 / 自动化任务 / 内部调用）与不认识的值都按标准模式算。
// 模式是个纯 UI 选择，为一个拼错的值让会话起不来不值得。
func TestNormalizeMode(t *testing.T) {
	cases := map[string]string{
		"":           ModeStandard,
		"standard":   ModeStandard,
		"minimal":    ModeMinimal,
		"chat":       ModeChat,
		"Minimal":    ModeStandard, // 大小写敏感：后端只产出小写字面量
		"Chat":       ModeStandard,
		"ptc":        ModeStandard,
		"  minimal ": ModeMinimal, // 首尾空白容忍：折成 minimal，不悄悄退回标准
		"  chat ":    ModeChat,
	}
	for in, want := range cases {
		if got := NormalizeMode(in); got != want {
			t.Fatalf("NormalizeMode(%q) = %q, 期望 %q", in, got, want)
		}
	}
}

// 权限档位 → 沙箱配置的推导。
//
// 这三条口径都是实测结论（见 process.Sandbox 的注释），改错会让「工作区内修改」
// 要么还是逐条审批、要么直接跳出沙箱，两种都不是用户要的。
func TestSandboxFor(t *testing.T) {
	const root = "/work/repo"

	if sb := sandboxFor(ModeWorkspaceEdit, root, true); sb == nil {
		t.Fatal("工作区内修改档必须带沙箱，否则 Bash 仍然逐条审批")
	} else {
		if !sb.AutoAllowBash {
			t.Fatal("沙箱内 Bash 要免审批（autoAllowBashIfSandboxed）")
		}
		if !sb.AllowUnsandboxed {
			t.Fatal("越界要允许模型申请跳出沙箱，否则跨目录命令连审批都发不出来")
		}
		if len(sb.DenyWrite) != 0 {
			t.Fatalf("可写档不该 denyWrite：%v", sb.DenyWrite)
		}
		// 临时区要放开：写 /tmp 跑一次性脚本不该弹审批（对齐 dsh 的 workspace-write）。
		// 只放公共临时区，不放 HOME 下的缓存目录——那等于开放 claude 自己的状态目录。
		if !slices.Contains(sb.AllowWrite, "/tmp") || !slices.Contains(sb.AllowWrite, "/dev/shm") {
			t.Fatalf("可写档要放行 /tmp 与 /dev/shm：%v", sb.AllowWrite)
		}
	}

	if sb := sandboxFor(ModeReadOnly, root, true); sb == nil {
		t.Fatal("仅查看档必须带沙箱")
	} else {
		if len(sb.DenyWrite) != 1 || sb.DenyWrite[0] != root {
			t.Fatalf("仅查看档要把工作区写权限挡掉：%v", sb.DenyWrite)
		}
		if sb.AllowUnsandboxed {
			t.Fatal("仅查看档不该允许跳出沙箱，否则「只看」就不成立")
		}
		// 只读档**不能**放行临时区：它承诺的是「写一律失败」，再开一个可写目录
		// 就等于给了个绕过口（写 /tmp/x.sh 再执行）。
		if len(sb.AllowWrite) != 0 {
			t.Fatalf("仅查看档不该 allowWrite：%v", sb.AllowWrite)
		}
	}

	// 完全权限要跳出沙箱：套上沙箱时写工作区外仍然是 Read-only file system，
	// 那一档的语义就名不副实了。
	if sb := sandboxFor("bypassPermissions", root, true); sb != nil {
		t.Fatalf("完全权限不该带沙箱：%+v", sb)
	}

	// 原生档位保持原样：用户选 default / acceptEdits / dontAsk 要的就是它们本来的语义。
	//
	// **plan 不带沙箱是它的短板**（不是设计上的优点）：CLI 对 plan 的只读只写在
	// 系统提示词里，没有系统调用层的拦截。所以界面上不再提供这一档（见
	// lib/permissionModes 的 PLAN_PERMISSION_MODE）——「模型自己 EnterPlanMode」
	// 那条路径还在，而给它套上 workspaceEdit 那套会让只读阶段免审批跑命令。
	for _, mode := range []string{"default", "acceptEdits", "plan", "dontAsk"} {
		if sb := sandboxFor(mode, root, true); sb != nil {
			t.Fatalf("%s 是 CLI 原生档位，不该被套上沙箱：%+v", mode, sb)
		}
	}

	// 设置里关掉沙箱之后，所有档位都不带。
	for _, mode := range []string{ModeWorkspaceEdit, ModeReadOnly, "bypassPermissions"} {
		if sb := sandboxFor(mode, root, false); sb != nil {
			t.Fatalf("沙箱关闭时 %s 不该带沙箱：%+v", mode, sb)
		}
	}
}

// 新增的两档要折算成 CLI 认识的权限模式。
//
// 折算错了会静默降级：readOnly 不折成 dontAsk 的话 Write 工具会弹审批（而不是被拒），
// workspaceEdit 不折成 acceptEdits 的话改文件还要逐次点。
// 折算函数本身在 session 包（启动与运行中切换共用那一份），manager 只在起进程时用它。
func TestClaudePermissionMode(t *testing.T) {
	cases := map[string]string{
		ModeWorkspaceEdit:   "acceptEdits",
		ModeReadOnly:        "dontAsk",
		"default":           "default",
		"bypassPermissions": "bypassPermissions",
		"plan":              "plan",
		"auto":              "auto",
		"":                  "",
	}
	for in, want := range cases {
		if got := session.ClaudePermissionMode(in); got != want {
			t.Fatalf("ClaudePermissionMode(%q) = %q，want %q", in, got, want)
		}
	}
}

// 两个新增档位必须原样穿过 normalizePermissionMode，不能被折成空串。
// ResolveDefaultPermissionMode 是前端 lib/permissionModes.resolvePermissionMode 的镜像：
// 当前值在目标那一套集合里就保留，否则回落那一套的默认档。
//
// 关键的一条是「两套共有的档位不许动」：用户显式选了「计划」，切一下沙箱就被改成
// 别的档位等于吃掉他的选择（截图报过）。而落在另一套里的必须换掉——沙箱关掉之后
// 还留着 workspaceEdit，就是「工作区内修改却没有沙箱」的怪档。
func TestResolveDefaultPermissionMode(t *testing.T) {
	cases := []struct {
		current string
		sandbox bool
		want    string
	}{
		// 开：沙箱那套
		{"workspaceEdit", true, "workspaceEdit"},
		{"readOnly", true, "readOnly"},
		{"plan", true, "plan"},
		{"bypassPermissions", true, "bypassPermissions"},
		// 原生才有的档位在开启那套里没有位置
		{"default", true, "workspaceEdit"},
		// 自动审查只能做会话级选择，不能成为默认权限
		{"auto", true, "workspaceEdit"},
		{"acceptEdits", true, "workspaceEdit"},
		{"dontAsk", true, "workspaceEdit"},
		{"", true, "workspaceEdit"},
		// 关：原生那套
		{"default", false, "default"},
		{"acceptEdits", false, "acceptEdits"},
		{"dontAsk", false, "dontAsk"},
		{"plan", false, "plan"},
		{"bypassPermissions", false, "bypassPermissions"},
		// 组合档靠沙箱实现，关掉之后不成立
		{"workspaceEdit", false, "default"},
		{"readOnly", false, "default"},
		{"auto", false, "default"},
	}
	for _, c := range cases {
		if got := ResolveDefaultPermissionMode(c.current, c.sandbox); got != c.want {
			t.Fatalf("ResolveDefaultPermissionMode(%q, %v) = %q，want %q", c.current, c.sandbox, got, c.want)
		}
	}
}

func TestNormalizePermissionModeKeepsProjectModes(t *testing.T) {
	for _, mode := range []string{ModeWorkspaceEdit, ModeReadOnly} {
		if got := normalizePermissionMode(mode); got != mode {
			t.Fatalf("normalizePermissionMode(%q) = %q", mode, got)
		}
	}
	if got := normalizePermissionMode(""); got != "default" {
		t.Fatalf("空值应折成 default：%q", got)
	}
	// CLI 认识的原生值原样透传。
	for _, mode := range []string{"default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto"} {
		if got := normalizePermissionMode(mode); got != mode {
			t.Fatalf("normalizePermissionMode(%q) = %q，不应改动", mode, got)
		}
	}
	// 不认识的值必须回落 default：原样交给 CLI 会让会话直接起不来。
	// 手改配置文件留下旧值（例如早期的 `workspace-write`）就是这条路径。
	for _, mode := range []string{"workspace-write", "read-only", "bypass", "  "} {
		if got := normalizePermissionMode(mode); got != "default" {
			t.Fatalf("normalizePermissionMode(%q) = %q，应回落 default", mode, got)
		}
	}
}

// 开启时间线时装配层会 deny Todo / Tasks 工具：此时不能再把任务清单塞回
// --allowedTools，否则同一批工具同时出现在允许与禁用列表里。
func TestSessionToolRulesTimelineDropsTaskTools(t *testing.T) {
	allow, deny, mcpTodo := sessionToolRules(func(string) ([]string, []string) {
		return []string{"mcp__ccweb-timeline__timeline_tasks", mcpTodoWriteTool}, []string{"TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate"}
	}, "")
	if mcpTodo {
		t.Fatal("时间线接管时不应再走 MCP todo_write")
	}
	if !slices.Contains(allow, "mcp__ccweb-timeline__timeline_tasks") {
		t.Fatalf("时间线工具应在放行列表里: %v", allow)
	}
	for _, name := range taskToolNames {
		if slices.Contains(allow, name) {
			t.Fatalf("时间线开启时不应放行内置任务工具 %s: %v", name, allow)
		}
	}
	if len(deny) != 5 {
		t.Fatalf("禁用列表应原样带出: %v", deny)
	}
	if !taskToolsBlocked(deny) {
		t.Fatal("taskToolsBlocked 应认出 TodoWrite")
	}
	if taskToolsBlocked([]string{"WebSearch"}) {
		t.Fatal("只有 WebSearch 时不应视为任务工具被禁用")
	}
}
