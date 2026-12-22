package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/timeline"
)

func TestEnsureTimelineMCPDefaultOffAndToggle(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)

	// 默认关闭：启动同步不应写入任何 MCP 配置。
	if err := srv.EnsureTimelineMCP(); err != nil {
		t.Fatalf("默认 EnsureTimelineMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err == nil {
		t.Fatal("默认关闭时不应注册 ccweb-timeline")
	}

	// 开启后注册：stdio 子命令、alwaysLoad、env 指向当前数据目录。
	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: &on}); err != nil {
		t.Fatalf("开启设置: %v", err)
	}
	if err := srv.EnsureTimelineMCP(); err != nil {
		t.Fatalf("开启后 EnsureTimelineMCP: %v", err)
	}
	got, err := srv.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer)
	if err != nil {
		t.Fatalf("开启后应注册: %v", err)
	}
	if got.Type != mcp.TypeStdio || len(got.Args) != 1 || got.Args[0] != "mcp-timeline" {
		t.Fatalf("配置不对: %+v", got)
	}
	if !got.AlwaysLoad {
		t.Fatal("时间线服务必须 alwaysLoad")
	}
	if got.Env["CCWEB_DATA_DIR"] != srv.d.Cfg.DataDir {
		t.Fatalf("env = %v", got.Env)
	}
	if !isBuiltinMcp(mcp.ScopeUser, TimelineMCPServer) {
		t.Fatal("时间线应算内置服务")
	}

	// 关闭设置后立刻摘除。
	off := false
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: &off}); err != nil {
		t.Fatalf("关闭设置: %v", err)
	}
	if err := srv.EnsureTimelineMCP(); err != nil {
		t.Fatalf("关闭后 EnsureTimelineMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err == nil {
		t.Fatal("关闭后不应残留 ccweb-timeline")
	}
}

func TestPutSettingsSyncsTimelineMCP(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)
	rec := mcpReq(t, srv, http.MethodPut, "/api/settings", "secret", `{"timeline_enabled":true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/settings = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err != nil {
		t.Fatalf("保存后应立刻注册: %v", err)
	}
	rec = mcpReq(t, srv, http.MethodPut, "/api/settings", "secret", `{"timeline_enabled":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭 PUT = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err == nil {
		t.Fatal("关闭后应立刻摘除")
	}
}

func TestTimelineToolRules(t *testing.T) {
	allow, deny := TimelineToolRules()
	if len(allow) != 5 {
		t.Fatalf("应放行五个时间线工具: %v", allow)
	}
	wantAllow := map[string]bool{
		"mcp__ccweb-timeline__timeline_tree":  true,
		"mcp__ccweb-timeline__timeline_tasks": true,
		"mcp__ccweb-timeline__timeline_pull":  true,
		"mcp__ccweb-timeline__timeline_read":  true,
		"mcp__ccweb-timeline__timeline_reply": true,
	}
	for _, name := range allow {
		if !wantAllow[name] {
			t.Fatalf("意外的放行项: %s", name)
		}
	}
	for _, name := range []string{"TodoWrite", "TaskCreate", "TaskUpdate"} {
		found := false
		for _, d := range deny {
			if d == name {
				found = true
			}
		}
		if !found {
			t.Fatalf("应禁用内置任务工具 %s: %v", name, deny)
		}
	}

	// 服务真的在用户级配置里才生效；停用暂存 / 项目级同名服务不算。
	user := []mcp.Server{{Name: TimelineMCPServer, Scope: mcp.ScopeUser}}
	allow, deny = SessionToolRules(user)
	if len(allow) != 5 || len(deny) < 4 {
		t.Fatalf("SessionToolRules = %v / %v", allow, deny)
	}
	for _, srv := range []mcp.Server{
		{Name: TimelineMCPServer, Scope: mcp.ScopeUser, Disabled: true},
		{Name: TimelineMCPServer, Scope: mcp.ScopeProject},
	} {
		a, d := SessionToolRules([]mcp.Server{srv})
		for _, name := range a {
			if strings.HasPrefix(name, "mcp__"+TimelineMCPServer+"__") {
				t.Fatalf("停用/项目级服务不应放行: %+v", srv)
			}
		}
		for _, name := range d {
			if name == "TodoWrite" {
				t.Fatalf("停用/项目级服务不应禁用 Todo: %+v", srv)
			}
		}
	}
}

func TestGetTimelineDisabledAndEnabled(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	// 鉴权：无 token 应 401。
	if rec := mcpReq(t, srv, http.MethodGet, "/api/timeline?conversation=conv-1", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	// 默认关闭：返回 enabled:false + 空树，前端据此不显示入口。
	rec := mcpReq(t, srv, http.MethodGet, "/api/timeline?conversation=conv-1", "secret", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭时 GET = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Enabled bool                `json:"enabled"`
		Trees   []timeline.TreeView `json:"trees"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if body.Enabled || len(body.Trees) != 0 {
		t.Fatalf("关闭时应 enabled=false 且无树: %+v", body)
	}

	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: &on}); err != nil {
		t.Fatalf("开启: %v", err)
	}
	state := timeline.State{Version: 1}
	if _, err := timeline.NewTree(&state, "tree-1", "发布评审", "", 100); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	var patch timeline.TaskPatch
	if err := json.Unmarshal([]byte(`{"id":"a","title":"检查变更","status":"done","note":"通过"}`), &patch); err != nil {
		t.Fatalf("patch: %v", err)
	}
	if _, _, err := timeline.ApplyTaskPatches(&state, "", []timeline.TaskPatch{patch}, 200); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if err := timeline.Save(srv.d.Cfg.DataDir, "conv-1", state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	rec = mcpReq(t, srv, http.MethodGet, "/api/timeline?conversation=conv-1", "secret", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("开启时 GET = %d: %s", rec.Code, rec.Body.String())
	}
	var enabled struct {
		Enabled      bool                `json:"enabled"`
		ActiveTreeID string              `json:"active_tree_id"`
		Trees        []timeline.TreeView `json:"trees"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &enabled); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if !enabled.Enabled || enabled.ActiveTreeID != "tree-1" || len(enabled.Trees) != 1 {
		t.Fatalf("开启响应不对: %+v", enabled)
	}
	if enabled.Trees[0].Progress != 1 || len(enabled.Trees[0].Tasks) != 1 {
		t.Fatalf("树视图不对: %+v", enabled.Trees[0])
	}
}

func TestSettingsTimelineActiveReflectsMCPDisabled(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)
	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: &on}); err != nil {
		t.Fatalf("开启: %v", err)
	}
	if err := srv.EnsureTimelineMCP(); err != nil {
		t.Fatalf("EnsureTimelineMCP: %v", err)
	}
	readActive := func() bool {
		rec := mcpReq(t, srv, http.MethodGet, "/api/settings", "secret", "")
		var body struct {
			TimelineActive bool `json:"timeline_active"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("解析 settings: %v", err)
		}
		return body.TimelineActive
	}
	if !readActive() {
		t.Fatal("设置开启且 MCP 已注册时 timeline_active 应为 true")
	}
	// 用户在 MCP 页停用 ccweb-timeline：设置还开着，但实际不生效。
	if err := srv.d.Mcp.SetEnabled("", mcp.ScopeUser, TimelineMCPServer, false); err != nil {
		t.Fatalf("停用: %v", err)
	}
	if readActive() {
		t.Fatal("MCP 被停用时 timeline_active 应为 false")
	}
	if err := srv.d.Mcp.SetEnabled("", mcp.ScopeUser, TimelineMCPServer, true); err != nil {
		t.Fatalf("启用: %v", err)
	}
	if !readActive() {
		t.Fatal("MCP 重新启用后 timeline_active 应为 true")
	}
}

func TestDeleteConversationRemovesTimeline(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "11111111-2222-4333-8444-555555555555"
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatalf("Touch: %v", err)
	}
	state := timeline.State{Version: 1}
	if _, err := timeline.NewTree(&state, "tree-1", "测试", "", 1); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	if err := timeline.Save(srv.d.Cfg.DataDir, id, state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/conversations?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("delete code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(timeline.FilePath(srv.d.Cfg.DataDir, id)); !os.IsNotExist(err) {
		t.Fatalf("删除对话后时间线文件应被删除: %v", err)
	}
}

func TestForkConversationCopiesTimeline(t *testing.T) {
	srv, _, _, id := newSyncFixture(t)
	oldWait := forkTranscriptWait
	forkTranscriptWait = 0
	defer func() { forkTranscriptWait = oldWait }()
	state := timeline.State{Version: 1}
	if _, err := timeline.NewTree(&state, "tree-1", "原计划", "", 1); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	if err := timeline.Save(srv.d.Cfg.DataDir, id, state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/fork", strings.NewReader(`{"id":"`+id+`"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("fork code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析 fork 响应: %v", err)
	}
	if body.ID == "" {
		t.Fatalf("没有新对话 id: %s", rec.Body.String())
	}
	copied, err := timeline.Load(srv.d.Cfg.DataDir, body.ID)
	if err != nil || len(copied.Trees) != 1 || copied.Trees[0].Title != "原计划" {
		t.Fatalf("分叉应复制时间线数据: %+v, err=%v", copied, err)
	}
}
