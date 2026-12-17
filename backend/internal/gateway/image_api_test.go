package gateway

import (
	"net/http"
	"strings"
	"testing"

	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/settings"
)

func configureImageModel(t *testing.T, srv *Server) {
	t.Helper()
	providers := []settings.ProviderPatch{{
		ID:      "gw",
		BaseURL: "https://gw.example",
		Models:  []string{"raccoon-image"},
	}}
	if _, err := srv.d.Settings.Apply(settings.Patch{Providers: &providers}); err != nil {
		t.Fatalf("保存提供商: %v", err)
	}
	if _, err := srv.d.Settings.Apply(settings.Patch{
		ImageGen: &settings.ImageGen{Provider: "gw", Model: "raccoon-image"},
	}); err != nil {
		t.Fatalf("保存生图模型: %v", err)
	}
}

// 默认停用：没选生图模型时不注册，选了才写入；清掉选择后连停用暂存一起摘掉。
func TestEnsureImageMCPConditionalRegistration(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)

	if err := srv.EnsureImageMCP(); err != nil {
		t.Fatalf("未配置时 EnsureImageMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer); err == nil {
		t.Fatal("默认停用：没选生图模型不应注册 ccweb-image")
	}

	configureImageModel(t, srv)
	if err := srv.EnsureImageMCP(); err != nil {
		t.Fatalf("配置后 EnsureImageMCP: %v", err)
	}
	got, err := srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer)
	if err != nil {
		t.Fatalf("配置后应注册: %v", err)
	}
	if got.Type != mcp.TypeStdio || len(got.Args) != 1 || got.Args[0] != "mcp-image" {
		t.Fatalf("配置不对: %+v", got)
	}
	if !got.AlwaysLoad {
		t.Fatal("内置生图必须 alwaysLoad")
	}
	if got.Env["CCWEB_DATA_DIR"] != srv.d.Cfg.DataDir {
		t.Fatalf("env = %v", got.Env)
	}
	if !isBuiltinMcp(mcp.ScopeUser, ImageMCPServer) {
		t.Fatal("内置生图应算内置服务")
	}

	// 用户亲手在 MCP 页停用后，再同步不能把它重新启用（暂存状态要保住）。
	if err := srv.d.Mcp.SetEnabled("", mcp.ScopeUser, ImageMCPServer, false); err != nil {
		t.Fatalf("停用: %v", err)
	}
	if err := srv.EnsureImageMCP(); err != nil {
		t.Fatalf("停用后 EnsureImageMCP: %v", err)
	}
	got, err = srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer)
	if err != nil || !got.Disabled {
		t.Fatalf("停用状态应保持: err=%v got=%+v", err, got)
	}

	// 清掉生图模型 = 停用并移除（配置与暂存都不留）。
	if _, err := srv.d.Settings.Apply(settings.Patch{ImageGen: &settings.ImageGen{}}); err != nil {
		t.Fatalf("清除生图模型: %v", err)
	}
	if err := srv.EnsureImageMCP(); err != nil {
		t.Fatalf("清除后 EnsureImageMCP: %v", err)
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer); err == nil {
		t.Fatal("清除生图模型后不应残留 ccweb-image")
	}
}

// 在设置页保存生图模型必须立刻同步注册，不用等重启。
func TestPutSettingsSyncsImageMCP(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	withMcp(t, srv)
	providers := []settings.ProviderPatch{{
		ID: "gw", BaseURL: "https://gw.example", Models: []string{"raccoon-image"},
	}}
	if _, err := srv.d.Settings.Apply(settings.Patch{Providers: &providers}); err != nil {
		t.Fatalf("保存提供商: %v", err)
	}

	rec := mcpReq(t, srv, http.MethodPut, "/api/settings", "secret",
		`{"image_gen":{"provider":"gw","model":"raccoon-image"}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/settings = %d: %s", rec.Code, rec.Body.String())
	}
	got, err := srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer)
	if err != nil || got.Disabled {
		t.Fatalf("保存生图模型后应注册 ccweb-image: err=%v got=%+v", err, got)
	}

	// 清空选择 → 立刻摘掉。
	rec = mcpReq(t, srv, http.MethodPut, "/api/settings", "secret",
		`{"image_gen":{"provider":"","model":""}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("清空 PUT = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer); err == nil {
		t.Fatal("清空生图模型后应立刻摘除 ccweb-image")
	}

	// 不在已添加列表里的模型：400，不落盘。
	rec = mcpReq(t, srv, http.MethodPut, "/api/settings", "secret",
		`{"image_gen":{"provider":"gw","model":"not-added"}}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("未添加模型应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestImageToolRules(t *testing.T) {
	rules := ImageToolRules()
	if len(rules) != 2 || rules[0] != "mcp__ccweb-image__generate_image" || rules[1] != "mcp__ccweb-image__edit_image" {
		t.Fatalf("工具规则 = %v", rules)
	}
	allow, _ := SessionToolRules([]mcp.Server{{Name: ImageMCPServer, Scope: mcp.ScopeUser}})
	found := false
	for _, r := range allow {
		if strings.HasPrefix(r, "mcp__"+ImageMCPServer+"__") {
			found = true
		}
	}
	if !found {
		t.Fatalf("已注册时应预放行: %v", allow)
	}
	// 停用 / 项目级同名服务不放行（项目级可能是别的进程）。
	for _, srv := range []mcp.Server{
		{Name: ImageMCPServer, Scope: mcp.ScopeUser, Disabled: true},
		{Name: ImageMCPServer, Scope: mcp.ScopeProject},
	} {
		allow, _ := SessionToolRules([]mcp.Server{srv})
		for _, r := range allow {
			if strings.Contains(r, ImageMCPServer) {
				t.Fatalf("停用/项目级服务不该放行: %+v → %q", srv, r)
			}
		}
	}
}

func TestEnsureImageMCPNoManagerIsNoop(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	if err := srv.EnsureImageMCP(); err != nil {
		t.Fatalf("没有 MCP 管理时应空转: %v", err)
	}
}
