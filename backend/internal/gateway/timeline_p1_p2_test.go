package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/timeline"
)

func setUpTimelineActive(t *testing.T) *Server {
	t.Helper()
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)
	on := true
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: &on}); err != nil {
		t.Fatalf("开启时间线: %v", err)
	}
	if err := srv.EnsureTimelineMCP(); err != nil {
		t.Fatalf("EnsureTimelineMCP: %v", err)
	}
	return srv
}

func seedTimelineTree(t *testing.T, srv *Server, id string) timeline.State {
	t.Helper()
	state := timeline.State{Version: 1}
	if _, err := timeline.NewTree(&state, "tree-1", "测试计划", "", 1); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	var p timeline.TaskPatch
	if err := json.Unmarshal([]byte(`{"id":"a","title":"检查变更","status":"active","note":"开始"}`), &p); err != nil {
		t.Fatalf("patch: %v", err)
	}
	if _, _, err := timeline.ApplyTaskPatches(&state, "", []timeline.TaskPatch{p}, 2); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if err := timeline.Save(srv.d.Cfg.DataDir, id, state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	return state
}

func TestTimelinePriorityEndpoint(t *testing.T) {
	srv := setUpTimelineActive(t)
	id := "11111111-2222-4333-8444-555555555555"
	seedTimelineTree(t, srv, id)
	rec := mcpReq(t, srv, http.MethodPost, "/api/timeline/priority", "secret",
		`{"conversation":"`+id+`","tree":"tree-1","task":"a","priority":"P0"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("priority = %d: %s", rec.Code, rec.Body.String())
	}
	state, err := timeline.Load(srv.d.Cfg.DataDir, id)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	found := false
	for _, task := range state.Trees[0].Tasks {
		if task.ID == "a" {
			found = true
			if task.Priority == nil || *task.Priority != "P0" {
				t.Fatalf("优先级未写入: %+v", task.Priority)
			}
		}
	}
	if !found {
		t.Fatal("找不到任务")
	}
	// GET 把 annotations / reports 也一起带出去，前端不用多一次请求。
	get := mcpReq(t, srv, http.MethodGet, "/api/timeline?conversation="+id, "secret", "")
	if get.Code != http.StatusOK {
		t.Fatalf("GET timeline = %d: %s", get.Code, get.Body.String())
	}
	if !strings.Contains(get.Body.String(), `"annotations":[]`) || !strings.Contains(get.Body.String(), `"reports":[]`) {
		t.Fatalf("GET 响应缺少 annotations / reports: %s", get.Body.String())
	}
}

func TestTimelineAnnotateAndControlEndpoints(t *testing.T) {
	srv := setUpTimelineActive(t)
	store := withConversationStore(t, srv)
	id := "11111111-2222-4333-8444-555555555555"
	if err := store.Ensure(conversation.Record{ID: id, Cwd: srv.d.ProjectsRoot, CreatedAt: time.Now()}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	seedTimelineTree(t, srv, id)
	mgr, _ := srv.d.Manager.(*fakeMgr)
	mgr.newSession = func(id, cwd string) *session.Session {
		return session.New(id, cwd, &testBuffer{}, func(session.Event) {})
	}

	rec := mcpReq(t, srv, http.MethodPost, "/api/timeline/annotate", "secret",
		`{"conversation":"`+id+`","target":{"kind":"task","tree":"tree-1","task":"a"},"text":"这里为什么要改？"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("annotate = %d: %s", rec.Code, rec.Body.String())
	}
	var annotateBody struct {
		Notified bool `json:"notified"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &annotateBody); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if !annotateBody.Notified {
		t.Fatalf("应已投递讨论: %s", rec.Body.String())
	}
	state, _ := timeline.Load(srv.d.Cfg.DataDir, id)
	if len(state.Annotations) != 1 || state.Annotations[0].Reply != nil {
		t.Fatalf("讨论未保存: %+v", state.Annotations)
	}

	rec = mcpReq(t, srv, http.MethodPost, "/api/timeline/control", "secret",
		`{"conversation":"`+id+`","target":{"kind":"task","tree":"tree-1","task":"a"},"action":"pause","text":"请暂停"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("control = %d: %s", rec.Code, rec.Body.String())
	}
	state, _ = timeline.Load(srv.d.Cfg.DataDir, id)
	if len(state.Annotations) != 2 || state.Annotations[1].Control == nil || state.Annotations[1].Control.Delivery != "accepted" {
		t.Fatalf("控制请求状态不对: %+v", state.Annotations)
	}
	// 第一次投递把会话置为 busy 后，第二次（插话）的 prompt.echo 必须带 interjected，
	// 否则前端会把它当成新一轮、把仍在跑的这一轮标成「已完成」。
	sess, ok := srv.d.Manager.Get(id)
	if !ok {
		t.Fatal("找不到测试会话")
	}
	echoes := sess.PromptEchoes()
	if len(echoes) < 2 {
		t.Fatalf("prompt.echo 记录数 = %d", len(echoes))
	}
	var lastEcho promptEcho
	if err := json.Unmarshal(echoes[len(echoes)-1], &lastEcho); err != nil {
		t.Fatalf("解析 echo: %v", err)
	}
	if !lastEcho.Interjected {
		t.Fatalf("插话的 prompt.echo 缺少 interjected: %+v", lastEcho)
	}
}

func TestTimelineReportGeneration(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	store := withConversationStore(t, srv)
	providers := []settings.ProviderPatch{{
		ID:      "gw",
		BaseURL: "https://gw.example",
		APIKey:  "key",
		Models:  []string{"report-model"},
	}}
	if _, err := srv.d.Settings.Apply(settings.Patch{
		Providers:       &providers,
		TimelineEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("设置提供商: %v", err)
	}
	id := "11111111-2222-4333-8444-555555555555"
	if err := store.Ensure(conversation.Record{ID: id, Cwd: srv.d.ProjectsRoot, CreatedAt: time.Now()}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if err := store.SetModel(id, "gw", "report-model", ""); err != nil {
		t.Fatalf("SetModel: %v", err)
	}
	seedTimelineTree(t, srv, id)

	now := time.Now().UnixMilli()
	oldNow := timelineReportNow
	oldCall := timelineCallMessages
	timelineReportNow = func() time.Time { return time.UnixMilli(now) }
	defer func() {
		timelineReportNow = oldNow
		timelineCallMessages = oldCall
	}()
	var gotPrompt, gotModel string
	timelineCallMessages = func(_ context.Context, p settings.Provider, model, system, prompt string, _ int, _ time.Duration) (settings.MessagesResult, error) {
		gotModel = model
		gotPrompt = prompt
		if !strings.Contains(system, "JSON") {
			t.Fatalf("系统提示不对: %s", system)
		}
		return settings.MessagesResult{Text: `{"progress":["检查了变更"],"uncertainties":[],"user_actions":[]}`}, nil
	}

	act := &timelineActivity{FirstSeenAt: now - int64(20*time.Minute/time.Millisecond), LastActivityAt: now - int64(time.Minute/time.Millisecond), ToolCount: 2}
	srv.timelineReportMu.Lock()
	srv.timelineActivity[id] = act
	srv.timelineReportMu.Unlock()
	if !srv.maybeGenerateReport(context.Background(), id, *act) {
		t.Fatal("应生成一份报告")
	}
	if gotModel != "report-model" {
		t.Fatalf("报告模型 = %q", gotModel)
	}
	if !strings.Contains(gotPrompt, "检查变更") {
		t.Fatalf("报告上下文缺少任务树: %s", gotPrompt)
	}
	reports, err := timeline.LoadReports(srv.d.Cfg.DataDir, id)
	if err != nil {
		t.Fatalf("LoadReports: %v", err)
	}
	if len(reports.Reports) != 1 || reports.Reports[0].Level != 0 || reports.Reports[0].Summary.Progress[0] != "检查了变更" {
		t.Fatalf("报告内容 = %+v", reports.Reports)
	}
	// 同一时间再次触发不应重复生成（还没到下一个 15 分钟周期）。
	if srv.maybeGenerateReport(context.Background(), id, *act) {
		t.Fatal("未到下一周期不应重复生成报告")
	}
}

func TestTimelineObserveActivityAndSummaryRepair(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	if _, err := srv.d.Settings.Apply(settings.Patch{
		TimelineEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("开启: %v", err)
	}
	now := time.Now().UnixMilli()
	oldNow := timelineReportNow
	timelineReportNow = func() time.Time { return time.UnixMilli(now) }
	defer func() { timelineReportNow = oldNow }()

	stateData, _ := json.Marshal(map[string]string{"state": session.StateBusy})
	srv.ObserveTimelineEvent("s1", session.Event{Kind: session.KindSessionState, Data: stateData})
	assistant := json.RawMessage(`{"message":{"content":[{"type":"tool_use"},{"type":"text"}]}}`)
	srv.ObserveTimelineEvent("s1", session.Event{Kind: session.KindCLI, CLIType: "assistant", Data: assistant})
	srv.timelineReportMu.Lock()
	act := srv.timelineActivity["s1"]
	srv.timelineReportMu.Unlock()
	if act == nil || !act.Running || act.ToolCount != 1 || act.LastActivityAt != now {
		t.Fatalf("活动记录 = %+v", act)
	}

	// 格式修复：第一次返回非法 JSON，第二次返回合法 JSON。
	providers := []settings.ProviderPatch{{ID: "gw", BaseURL: "https://gw.example", APIKey: "k", Models: []string{"m"}}}
	if _, err := srv.d.Settings.Apply(settings.Patch{Providers: &providers, Selected: &settings.Selection{Provider: "gw", Model: "m"}}); err != nil {
		t.Fatalf("provider: %v", err)
	}
	calls := 0
	oldCall := timelineCallMessages
	timelineCallMessages = func(context.Context, settings.Provider, string, string, string, int, time.Duration) (settings.MessagesResult, error) {
		calls++
		if calls == 1 {
			return settings.MessagesResult{Text: "not json"}, nil
		}
		return settings.MessagesResult{Text: `{"progress":["修复后"],"uncertainties":[],"user_actions":[]}`}, nil
	}
	defer func() { timelineCallMessages = oldCall }()
	summary, err := srv.generateReportSummary(context.Background(), "s1", "prompt")
	if err != nil || summary.Progress[0] != "修复后" || calls != 2 {
		t.Fatalf("修复结果 = %+v, err=%v, calls=%d", summary, err, calls)
	}
}

func boolPtr(v bool) *bool { return &v }

func TestTimelineReportsFollowTimelineSwitch(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	if srv.timelineReportsOn() {
		t.Fatal("时间线默认关闭时不应启用定时报告")
	}
	if _, err := srv.d.Settings.Apply(settings.Patch{TimelineEnabled: boolPtr(true)}); err != nil {
		t.Fatalf("开启时间线: %v", err)
	}
	if !srv.timelineReportsOn() {
		t.Fatal("开启时间线后应自动启用定时报告")
	}
}

func TestTimelineReportsEndpointRequiresAuth(t *testing.T) {
	srv := setUpTimelineActive(t)
	if rec := mcpReq(t, srv, http.MethodGet, "/api/timeline/reports?conversation=x", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	id := "11111111-2222-4333-8444-555555555555"
	seedTimelineTree(t, srv, id)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/timeline/reports?conversation="+id, nil)
	req.Header.Set("Authorization", "Bearer secret")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"reports":[]`) {
		t.Fatalf("reports GET = %d: %s", rec.Code, rec.Body.String())
	}
}
