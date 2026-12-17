package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/usagestat"
)

// newUsageServer 造一个带用量账本的测试网关，并预置一份转录。
func newUsageServer(t *testing.T, enabled bool) (*Server, string) {
	t.Helper()
	srv, _ := newTestServer(t, "secret")
	store, err := usagestat.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetEnabled(enabled); err != nil {
		t.Fatal(err)
	}
	srv.d.Usage = store

	historyDir := t.TempDir()
	srv.d.HistoryDir = historyDir
	proj := filepath.Join(historyDir, "-tmp-proj")
	if err := os.MkdirAll(proj, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := `{"type":"assistant","timestamp":"2026-03-01T10:00:00.000Z","message":{"id":"m1","model":"alpha","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":10}}}` + "\n" +
		`{"type":"assistant","timestamp":"2026-03-01T11:00:00.000Z","message":{"id":"m2","model":"beta","usage":{"input_tokens":50,"output_tokens":5}}}` + "\n"
	if err := os.WriteFile(filepath.Join(proj, "s.jsonl"), []byte(lines), 0o600); err != nil {
		t.Fatal(err)
	}
	return srv, historyDir
}

func getUsage(t *testing.T, srv *Server, query string) (*httptest.ResponseRecorder, usagePayload) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/usage?"+query, nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	var out usagePayload
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("解析响应: %v: %s", err, rec.Body.String())
		}
	}
	return rec, out
}

// 基本查询：区间内合计、按模型分组、可按小时取桶。
func TestUsageQuery(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	if _, err := srv.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}
	rec, out := getUsage(t, srv, "from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z&group=hour")
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	// alpha: 100+900+10 = 1010；beta: 50+5 = 55。
	if want := int64(1065); out.Total.Total() != want {
		t.Fatalf("total = %d, want %d", out.Total.Total(), want)
	}
	if len(out.Models) != 2 {
		t.Fatalf("models = %+v", out.Models)
	}
	if out.Models[0].Model != "alpha" {
		t.Fatalf("应当按消耗降序: %+v", out.Models)
	}
	if len(out.Hours) != 2 {
		t.Fatalf("hours = %+v", out.Hours)
	}
	if out.Earliest != "20260301" {
		t.Fatalf("earliest = %q", out.Earliest)
	}
}

// 区间裁剪：只取第二个小时。
func TestUsageQueryRangeNarrows(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	if _, err := srv.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}
	_, out := getUsage(t, srv, "from=2026-03-01T11:00:00Z&to=2026-03-01T12:00:00Z")
	if want := int64(55); out.Total.Total() != want {
		t.Fatalf("total = %d, want %d", out.Total.Total(), want)
	}
	if len(out.Models) != 1 || out.Models[0].Model != "beta" {
		t.Fatalf("models = %+v", out.Models)
	}
}

// 没有 group=hour 时不返回小时桶（默认只给合计与按模型）。
func TestUsageQueryOmitsHoursByDefault(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	if _, err := srv.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}
	_, out := getUsage(t, srv, "from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z")
	if len(out.Hours) != 0 {
		t.Fatalf("不该带小时桶: %+v", out.Hours)
	}
}

// 关闭统计时仍然能查已有数据（只是不扫新的）。这是「关掉统计」应有的语义。
func TestUsageQueryWorksWhenDisabled(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	if _, err := srv.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}
	if err := srv.d.Usage.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	rec, out := getUsage(t, srv, "from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z")
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if out.Enabled {
		t.Fatal("enabled 应当为 false")
	}
	if out.Total.Total() == 0 {
		t.Fatal("关掉统计不该清掉已有账本")
	}
}

// 参数校验：缺 to/from 时用最近 24 小时；非法区间 400；过长区间 400。
func TestUsageQueryValidation(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	rec, _ := getUsage(t, srv, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("缺省区间应当可用: %d: %s", rec.Code, rec.Body.String())
	}
	rec, _ = getUsage(t, srv, "from=2026-03-02T00:00:00Z&to=2026-03-01T00:00:00Z")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("倒置区间应当 400: %d", rec.Code)
	}
	rec, _ = getUsage(t, srv, "from=2020-01-01T00:00:00Z&to=2026-03-01T00:00:00Z")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("过长区间应当 400: %d", rec.Code)
	}
	// unix 秒也要认。
	rec, _ = getUsage(t, srv, "from=1772323200&to=1772409600")
	if rec.Code != http.StatusOK {
		t.Fatalf("unix 秒应当可用: %d: %s", rec.Code, rec.Body.String())
	}
}

// 开关：GET 读、POST 写，写入后立刻落到 store，并触发一轮扫描。
func TestUsageSettingsToggle(t *testing.T) {
	srv, _ := newUsageServer(t, false)
	req := httptest.NewRequest(http.MethodPost, "/api/usage/settings", strings.NewReader(`{"enabled":true}`))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if !srv.d.Usage.Enabled() {
		t.Fatal("store 没被打开")
	}
	var body usageSettingsPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !body.Enabled || body.TrackingSince == "" {
		t.Fatalf("响应不对: %+v", body)
	}
	// 触发的是异步扫描，等它把页面的「上次统计」写上。
	waitScanned(t, srv)

	req = httptest.NewRequest(http.MethodGet, "/api/usage/settings", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !body.Enabled {
		t.Fatal("GET 应当读到 enabled=true")
	}
	if body.Scan.At.IsZero() {
		t.Fatal("异步扫描没跑")
	}
}

// POST /api/usage/settings 的开关必须**落进 settings.json**。
//
// 回归用例（端到端实测）：只写 usagestat.Store 的话，用户点「开启统计」→ 界面
// 立刻有数 → 重启之后回到关闭，而 store 里数据还在，界面上就是「数据有、开关关」。
func TestUsageTogglePersistsToSettings(t *testing.T) {
	dataDir := t.TempDir()
	srv, _ := newTestServerWith(t, "secret", dataDir)
	store, err := usagestat.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.d.Usage = store
	srv.d.HistoryDir = t.TempDir()

	req := httptest.NewRequest(http.MethodPost, "/api/usage/settings", strings.NewReader(`{"enabled":true}`))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	waitScanned(t, srv)

	// 同一个数据目录再造一个网关 = 重启一次进程。
	srv2, _ := newTestServerWith(t, "secret", dataDir)
	if !srv2.d.Settings.Get().UsageStatsEnabled {
		t.Fatal("开关没有落进 settings.json（重启后会变回关闭）")
	}

	// 关闭同样要落盘。
	req = httptest.NewRequest(http.MethodPost, "/api/usage/settings", strings.NewReader(`{"enabled":false}`))
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	srv3, _ := newTestServerWith(t, "secret", dataDir)
	if srv3.d.Settings.Get().UsageStatsEnabled {
		t.Fatal("关闭没有落进 settings.json")
	}
}

// 打开开关走的是设置页那条路（PUT /api/settings）时，也要同步到 store。
func TestUsageEnabledViaSettingsPatch(t *testing.T) {
	srv, _ := newUsageServer(t, false)
	req := httptest.NewRequest(http.MethodPut, "/api/settings", strings.NewReader(`{"usage_stats_enabled":true}`))
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if !srv.d.Usage.Enabled() {
		t.Fatal("settings 里的开关没有同步到 usagestat")
	}
	// 打开开关会起一轮**异步**扫描，它跑完之前 t.TempDir 的清理会和它抢文件
	// （unlinkat: directory not empty）。等它收尾再让测试结束。
	waitScanned(t, srv)
}

// 没接账本时返回 503（而不是 500）：这是一个可选功能。
func TestUsageUnavailable(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	req := httptest.NewRequest(http.MethodGet, "/api/usage", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("code = %d, want 503", rec.Code)
	}
}

// 鉴权：没 token 一律 401。
func TestUsageRequiresAuth(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	for _, path := range []string{"/api/usage", "/api/usage/settings"} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: code = %d", path, rec.Code)
		}
	}
}

func waitScanned(t *testing.T, srv *Server) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		// 等异步扫描把手上的标记放掉。
		srv.usageMu.Lock()
		running := srv.usageScanning
		srv.usageMu.Unlock()
		if !running {
			// 还要确保它真的跑过一轮（Running 落下但状态没写的情况不会发生，
			// 这里只是给 goroutine 一点时间）。
			if !srv.usageScannedAt().At.IsZero() {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("等不到扫描结束")
}

// 工具用量与对话用量分开：/api/usage 的 tools 带出 MCP 上游调用统计，
// 但不并入 total / models（避免与对话 token 混算）。
func TestUsageQueryIncludesToolUsageSeparately(t *testing.T) {
	srv, _ := newUsageServer(t, true)
	if _, err := srv.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}
	ts := time.Date(2026, 3, 1, 10, 30, 0, 0, time.UTC)
	for _, ev := range []usagestat.ToolEvent{
		{TS: ts, Tool: "web_search", Source: "deepseek", Endpoint: "official", Calls: 1},
		{TS: ts.Add(time.Minute), Tool: "generate_image", Source: "provider", Provider: "网关", Model: "img-1",
			Images: 1, InputTokens: 10, OutputTokens: 20, UsageReported: true},
	} {
		if err := usagestat.AppendToolEvent(srv.d.Usage.Dir(), ev); err != nil {
			t.Fatalf("追加工具用量: %v", err)
		}
	}

	rec, out := getUsage(t, srv, "from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z")
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if out.Tools.Calls != 2 || out.Tools.Images != 1 || out.Tools.TotalTokens != 30 || out.Tools.UsageCalls != 1 {
		t.Fatalf("tools 合计不对: %+v", out.Tools)
	}
	if len(out.Tools.Groups) != 2 {
		t.Fatalf("tools 分组不对: %+v", out.Tools.Groups)
	}
	// 对话 token 合计只含转录里的两条 assistant（1065），不该把工具调用算进去。
	if out.Total.Total() != 1065 {
		t.Fatalf("对话总量被工具用量污染: %d", out.Total.Total())
	}
	if len(out.Models) != 2 {
		t.Fatalf("models 不该混入工具模型: %+v", out.Models)
	}
}
