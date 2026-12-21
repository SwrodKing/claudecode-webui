package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/attachstore"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/config"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/hub"
	"ccweb/backend/internal/project"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/skills"
	"ccweb/backend/internal/workspace"
)

type fakeMgr struct {
	created []string
	resumed []string
	fresh   []string
	forked  []string
	closed  []string
	failOn  string
	// using 记录「哪些会话从某个二进制启动」（键是二进制路径）；部署页的
	// in_use 与删除版本时先结束进程都走它。
	using map[string][]string
	// closedUsing 记录被 CloseSessionsUsing 结束的二进制路径。
	closedUsing []string
	// subdirCwd 非空时 List/Get 用它在根目录下再套一层，模拟「子目录里的会话」。
	subdirCwd string
	// sessions 保存测试注入的会话（自动化任务投递要真的往 stdin 写一行）。
	sessions map[string]*session.Session
	// listed 非空时 List 用它当存活会话表（默认只有 sess-1）。
	listed []manager.Info
	// newSession 非空时，Create/Resume/StartFresh 会给新 id 现造一个会话登记进去。
	newSession func(id, cwd string) *session.Session
	// lastMode 是最近一次创建/恢复时传进来的会话模式（断言「模式传到了进程参数」用）。
	lastMode string
	// lastPermissionMode 是最近一次创建/恢复时传进来的权限档位。沙箱配置由它推导，
	// 拿不到就意味着某个「按同一 id 重新拉起」的路径把用户选的档位丢了。
	lastPermissionMode string
	// lastModelRef 是最近一次创建/恢复时传进来的模型设置（断言「已有对话按自己
	// 那一份重开、不读全局 Selected」用）。
	lastModelRef manager.ModelRef
	// lastCwd 是最近一次创建/恢复时传进来的工作目录（断言「按聊天绑定的工作区
	// 新建对话」用）。
	lastCwd string
	// modelSwitches 记录运行中的 set_model 热切换（id → 新模型）。
	modelSwitches map[string]string
	// sessionEnv 记录 SetSessionEnv 预置的一次性环境变量（断言群聊首轮 spawn 带上群记录 key）。
	sessionEnv map[string][]string
	// onFork 在 fork 返回之前被调用（模拟「起进程之前先把转录复制好」）。
	onFork func(oldID, newID string)
	// lastForkAtSeq 是最近一次分叉的截断点（0 = 复制整份）。
	lastForkAtSeq int
}

// forkResultID 是 fakeMgr 分叉时固定返回的新 id（合法 UUID：后端会拿它拼文件名）。
const forkResultID = "22222222-3333-4444-8555-666666666677"

func (f *fakeMgr) cwd() string {
	if f.subdirCwd != "" {
		return f.subdirCwd
	}
	return "/tmp"
}

func (f *fakeMgr) Binary() string { return "/opt/cc/claude" }

func (f *fakeMgr) SessionsUsing(bin string) []string {
	return append([]string(nil), f.using[bin]...)
}

func (f *fakeMgr) CloseSessionsUsing(bin string) []string {
	ids := f.SessionsUsing(bin)
	f.closedUsing = append(f.closedUsing, bin)
	for _, id := range ids {
		_ = f.Close(id)
	}
	return ids
}

func (f *fakeMgr) Create(cwd, model, mode string) (manager.Info, error) {
	return f.CreateWithMode(cwd, model, mode, manager.ModeStandard)
}

// CreateWithMode 记下调用方给的会话模式，测试据此断言「新对话页选的模式传到了进程参数」。
func (f *fakeMgr) CreateWithMode(cwd, model, mode, sessionMode string) (manager.Info, error) {
	return f.CreateWithModel(cwd, manager.ModelRef{Model: model}, mode, sessionMode)
}

func (f *fakeMgr) CreateWithModel(cwd string, ref manager.ModelRef, mode, sessionMode string) (manager.Info, error) {
	if f.failOn == "create" {
		return manager.Info{}, errFake
	}
	f.created = append(f.created, cwd)
	f.lastMode = sessionMode
	f.lastPermissionMode = mode
	f.lastModelRef = ref
	f.register("sess-1", cwd)
	return manager.Info{ID: "sess-1", Cwd: cwd, State: "ready", Provider: ref.Provider, Model: ref.Model, Effort: ref.Effort, Mode: sessionMode, PermissionMode: mode}, nil
}

func (f *fakeMgr) Resume(id, cwd, model, mode string) (manager.Info, error) {
	return f.ResumeWithMode(id, cwd, model, mode, manager.ModeStandard)
}

func (f *fakeMgr) ResumeWithMode(id, cwd, model, mode, sessionMode string) (manager.Info, error) {
	return f.ResumeWithModel(id, cwd, manager.ModelRef{Model: model}, mode, sessionMode)
}

func (f *fakeMgr) ResumeWithModel(id, cwd string, ref manager.ModelRef, mode, sessionMode string) (manager.Info, error) {
	if f.failOn == "resume" {
		f.resumed = append(f.resumed, id)
		return manager.Info{}, errFake
	}
	f.resumed = append(f.resumed, id)
	f.lastMode = sessionMode
	f.lastPermissionMode = mode
	f.lastModelRef = ref
	f.register(id, cwd)
	return manager.Info{ID: id, Cwd: cwd, State: "ready", Provider: ref.Provider, Model: ref.Model, Effort: ref.Effort, Mode: sessionMode, PermissionMode: mode}, nil
}

// StartFresh 用同一个 id 起全新会话（对话在 claude 那边没有转录时用）。
func (f *fakeMgr) StartFresh(id, cwd, model, mode string) (manager.Info, error) {
	return f.StartFreshWithMode(id, cwd, model, mode, manager.ModeStandard)
}

func (f *fakeMgr) StartFreshWithMode(id, cwd, model, mode, sessionMode string) (manager.Info, error) {
	return f.StartFreshWithModel(id, cwd, manager.ModelRef{Model: model}, mode, sessionMode)
}

func (f *fakeMgr) StartFreshWithModel(id, cwd string, ref manager.ModelRef, mode, sessionMode string) (manager.Info, error) {
	f.fresh = append(f.fresh, id)
	f.lastMode = sessionMode
	f.lastPermissionMode = mode
	f.lastModelRef = ref
	f.lastCwd = cwd
	f.register(id, cwd)
	return manager.Info{ID: id, Cwd: cwd, State: "ready", Provider: ref.Provider, Model: ref.Model, Effort: ref.Effort, Mode: sessionMode, PermissionMode: mode}, nil
}

func (f *fakeMgr) Fork(oldID, cwd, model, mode string) (manager.Info, error) {
	return f.ForkWithMode(oldID, cwd, model, mode, manager.ModeStandard)
}

func (f *fakeMgr) ForkWithMode(oldID, cwd, model, mode, sessionMode string) (manager.Info, error) {
	return f.ForkWithModel(oldID, cwd, manager.ModelRef{Model: model}, mode, sessionMode, 0)
}

func (f *fakeMgr) ForkWithModel(oldID, cwd string, ref manager.ModelRef, mode, sessionMode string, atSeq int) (manager.Info, error) {
	if f.failOn == "fork" {
		return manager.Info{}, errFake
	}
	f.forked = append(f.forked, oldID)
	f.lastForkAtSeq = atSeq
	// 真实的 ForkWithModel 会在起进程**之前**复制转录（否则前端打开是空对话）。
	// 替身照做：转录文件不存在就没法验证「fork 后立刻能读到历史」。
	if f.onFork != nil {
		f.onFork(oldID, forkResultID)
	}
	// 用合法 UUID：后端等转录落盘时会用它拼文件名 + 校验格式。
	return manager.Info{ID: forkResultID, Cwd: cwd, State: "ready", Provider: ref.Provider, Model: ref.Model, Effort: ref.Effort, Mode: sessionMode}, nil
}

// NoteModelSwitch 记录运行中的 set_model 热切换。
func (f *fakeMgr) NoteModelSwitch(id, model string) {
	if f.modelSwitches == nil {
		f.modelSwitches = make(map[string]string)
	}
	f.modelSwitches[id] = model
}

func (f *fakeMgr) Ensure(cwd, model, mode string) (manager.Info, error) {
	return f.Create(cwd, model, mode)
}

func (f *fakeMgr) SetSessionEnv(id string, env []string) {
	if f.sessionEnv == nil {
		f.sessionEnv = map[string][]string{}
	}
	f.sessionEnv[id] = append([]string(nil), env...)
}

func (f *fakeMgr) Get(id string) (*session.Session, bool) {
	if s, ok := f.sessions[id]; ok {
		return s, true
	}
	for _, info := range f.listed {
		if info.ID == id {
			return &session.Session{ID: id, Cwd: info.Cwd}, true
		}
	}
	if id == "sess-1" {
		return &session.Session{ID: "sess-1", Cwd: f.cwd()}, true
	}
	return nil, false
}

// register 在 Create/Resume/StartFresh 之后登记一个可写会话。
func (f *fakeMgr) register(id, cwd string) {
	if f.newSession == nil {
		return
	}
	if f.sessions == nil {
		f.sessions = make(map[string]*session.Session)
	}
	f.sessions[id] = f.newSession(id, cwd)
}

func (f *fakeMgr) List() []manager.Info {
	// listed 让测试注入自定义的存活会话（默认只有 sess-1）。
	if len(f.listed) > 0 {
		return f.listed
	}
	return []manager.Info{{ID: "sess-1", Cwd: f.cwd(), State: "ready"}}
}

func (f *fakeMgr) Close(id string) error {
	if f.failOn == "close" {
		return errFake
	}
	f.closed = append(f.closed, id)
	return nil
}

type fakeErr struct{}

func (fakeErr) Error() string { return "fake error" }

var errFake = fakeErr{}

func newTestServer(t *testing.T, token string) (*Server, *fakeMgr) {
	t.Helper()
	return newTestServerWith(t, token, "")
}

// newTestServerWith 让调用方指定数据目录：同一个目录再造一个网关，就等于
// 「进程重启」（settings.json 与登录会话表都落在它下面）。
func newTestServerWith(t *testing.T, token, dataDir string) (*Server, *fakeMgr) {
	t.Helper()
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	mgr := &fakeMgr{}
	store, err := settings.Open(filepath.Join(dataDir, "settings.json"))
	if err != nil {
		t.Fatalf("settings.Open: %v", err)
	}
	root := t.TempDir()
	ws, err := workspace.Open(filepath.Join(t.TempDir(), "workspaces.json"), root)
	if err != nil {
		t.Fatalf("workspace.Open: %v", err)
	}
	deps := Deps{
		Cfg: config.Config{
			BaseURL:   "",
			AdminSock: "/tmp/cc.sock",
			Version:   "test-1",
			DataDir:   dataDir,
		},
		Guard:         authz.New(token),
		Hub:           hub.New(),
		Manager:       mgr,
		HistoryDir:    t.TempDir(),
		ProjectsRoot:  root,
		Settings:      store,
		Workspaces:    ws,
		Skills:        skills.New(filepath.Join(t.TempDir(), "skills")),
		ClaudeVersion: "2.1.325",
		StartedAt:     time.Now(),
	}
	return New(deps, nil), mgr
}

func TestHealthNeedsNoAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
}

func TestInfoRequiresToken(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("带 token 应 200，实际 %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if body["claude_version"] != "2.1.325" {
		t.Fatalf("claude_version = %v", body["claude_version"])
	}
	if body["auth_required"] != true {
		t.Fatal("auth_required 应为 true")
	}
}

func TestCreateSessionValidatesCwd(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	body := `{"cwd":"/definitely/not/here"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("不存在的目录应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.created) != 0 {
		t.Fatal("校验失败时不应创建会话")
	}
}

func TestCreateSessionHappyPath(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"cwd":"` + dir + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.created) != 1 || mgr.created[0] != dir {
		t.Fatalf("created = %v", mgr.created)
	}
	var info manager.Info
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if info.ID != "sess-1" {
		t.Fatalf("id = %q", info.ID)
	}
}

func TestCreateSessionRejectsUnauthorizedDir(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := t.TempDir() // 在 ProjectsRoot 之外，且未加入授权列表
	body := `{"cwd":"` + dir + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.created) != 0 {
		t.Fatal("未授权目录不应创建会话")
	}
}

func TestEnsureSessionUsesAuthorizedWorkspace(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"cwd":"` + dir + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session/ensure", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.created) != 1 || mgr.created[0] != dir {
		t.Fatalf("created = %v", mgr.created)
	}
}

func TestCloseSession(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/session?id=sess-1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if len(mgr.closed) != 1 || mgr.closed[0] != "sess-1" {
		t.Fatalf("closed = %v", mgr.closed)
	}

	mgr.failOn = "close"
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/session?id=nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("关闭失败应 404，实际 %d", rec.Code)
	}
}

func TestCloseSessionRequiresID(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/session", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d", rec.Code)
	}
}

func TestBaseURLStripsPrefix(t *testing.T) {
	h := withBaseURL("/app/ccweb", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(r.URL.Path))
	}))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb/api/info", nil))
	if rec.Body.String() != "/api/info" {
		t.Fatalf("剥离后路径 = %q", rec.Body.String())
	}

	// 前缀外的请求必须 404，避免裸路径被外部扫描到。
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("前缀外应 404，实际 %d", rec.Code)
	}
}

// 裸前缀必须原地当成 "/" 处理，不能 301 到 base+"/"。
//
// 飞牛网关把会话凭据放在 query 上（?token=…），301 会丢掉 query：随后那次
// 请求没有任何凭据，网关直接回 "invalid token"，应用根本收不到请求；
// 而且 301 会被 webview 长期缓存，之后连新凭据也带不上。
func TestBaseURLServesBarePrefixWithoutRedirect(t *testing.T) {
	var gotPath, gotQuery string
	h := withBaseURL("/app/ccweb", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
	}))

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb?token=abc&x=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, want 200（不得重定向）", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != "" {
		t.Fatalf("不该有 Location: %q", loc)
	}
	if gotPath != "/" {
		t.Fatalf("裸前缀应映射到 /，实际 %q", gotPath)
	}
	if gotQuery != "token=abc&x=1" {
		t.Fatalf("query 必须原样保留，实际 %q", gotQuery)
	}
}

func TestRewriteBase(t *testing.T) {
	in := `<html><head><meta charset="utf-8"></head><body><script src="./assets/index-abc.js"></script><link href="./assets/app.css"></body></html>`
	out := string(rewriteBase([]byte(in), "/app/ccweb"))
	if !strings.Contains(out, `<base href="/app/ccweb/">`) {
		t.Fatalf("缺少 base 标签: %s", out)
	}
	if !strings.Contains(out, `src="/app/ccweb/assets/index-abc.js?v=`) {
		t.Fatalf("assets 未改写: %s", out)
	}
	if !strings.Contains(out, `href="/app/ccweb/assets/app.css?v=`) {
		t.Fatalf("css 未改写: %s", out)
	}
}

// 空前缀（TCP 直连通道）**也要**注入 <base href="/">：资源是 `./assets/…`，
// 而 SPA 路由可能不止一级（`/oauth/mcp/callback`）。没有 <base> 时浏览器按文档
// 地址解析相对路径，会去找 `/oauth/mcp/assets/…`，全部 404、整页白屏。
// 以前只有根路由，所以「空前缀原样返回」看不出问题。
func TestRewriteBaseWithoutPrefixStillInjectsBase(t *testing.T) {
	in := `<html><head></head><body><script src="./assets/a.js"></script></body></html>`
	got := string(rewriteBase([]byte(in), ""))
	if !strings.Contains(got, `<base href="/">`) {
		t.Fatalf("空前缀也要注入 <base href=\"/\">: %s", got)
	}
	// 资源保持相对写法（TCP 通道挂在根路径，相对路径本来就对）。
	if !strings.Contains(got, `src="./assets/a.js"`) {
		t.Fatalf("空前缀不该改写资源路径: %s", got)
	}
}

func TestCacheControlFor(t *testing.T) {
	cases := map[string]string{
		"index.html":          "no-store, must-revalidate",
		"assets/index-abc.js": "public, max-age=31536000, immutable",
		"favicon.ico":         "public, max-age=86400",
	}
	for name, want := range cases {
		if got := cacheControlFor(name); got != want {
			t.Fatalf("cacheControlFor(%q) = %q, want %q", name, got, want)
		}
	}
}

// 缺失的静态资源必须 404，不能回退成 index.html —— 否则浏览器拿到
// text/html 的"JS"，模块加载失败，整页白屏。
// useSPAFS 用内存文件系统替换内嵌前端产物，避免测试依赖 frontend/dist 是否构建过。
func useSPAFS(t *testing.T, index string) {
	t.Helper()
	prev := spaFS
	spaFS = func() (fs.FS, error) {
		return fstest.MapFS{
			"index.html":    &fstest.MapFile{Data: []byte(index)},
			"assets/app.js": &fstest.MapFile{Data: []byte("console.log(1)")},
		}, nil
	}
	t.Cleanup(func() { spaFS = prev })
}

func TestMissingAssetReturns404(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/assets/index-oldhash.js", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("缺失资源应 404，实际 %d（body 前 40 字节：%s）", rec.Code, rec.Body.String()[:min(40, rec.Body.Len())])
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// 飞牛网关打开微应用的入口就是 ui/config 里的 url（`/app/<Name>`，没有尾斜杠）。
// 这条路径必须直接返回 index.html，不能 301：301 会丢掉 query 上的会话凭据，
// 网关随后回 13 字节 "invalid token"，用户看到的是纯文本错误页而不是应用。
func TestBarePrefixServesIndexWithoutRedirect(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb?token=abc", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, want 200（不得重定向）", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != "" {
		t.Fatalf("不该有 Location: %q", loc)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q", ct)
	}
	if body := rec.Body.String(); !strings.Contains(body, `<base href="/app/ccweb/">`) {
		t.Fatalf("index.html 缺少注入的 base：%s", body)
	}
}

// 入口文档带 `?token=` 时必须把它落成 cookie：浏览器不会让 `<link>`/`<script>`
// 继承入口文档的 query，子资源到网关那里没有凭据 → 回 "invalid token" → 兜底页
// 报「静态资源加载失败」。落成 cookie 后子资源自动带上。
//
// Path 必须收敛到应用前缀而不是 `/`：同机还有别的应用，写 `/` 会让这个应用的
// 入口凭据跟着所有应用的请求一起发出去。
func TestEntryTokenBecomesPathScopedCookie(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb?token=abc123", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, want 200", rec.Code)
	}
	var got *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == tokenCookieName {
			got = c
		}
	}
	if got == nil {
		t.Fatalf("入口带 token 时应写 %q cookie，实际 Set-Cookie: %v", tokenCookieName, rec.Header().Values("Set-Cookie"))
	}
	if got.Value != "abc123" {
		t.Fatalf("cookie 值 = %q, want abc123", got.Value)
	}
	if got.Path != "/app/ccweb" {
		t.Fatalf("cookie Path = %q, want /app/ccweb（不得写到 /）", got.Path)
	}
	if !got.HttpOnly {
		t.Fatal("cookie 必须是 HttpOnly（前端不需要读它）")
	}
}

// 没有 token 时不许写空值 cookie，也不许删既有 cookie：子资源请求也会走到
// 静态分支，若在这里清掉 cookie，一次首页访问就会把登录态抹掉。
func TestNoTokenWritesNoCookie(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb/", nil))
	if sc := rec.Header().Values("Set-Cookie"); len(sc) != 0 {
		t.Fatalf("无 token 时不该有任何 Set-Cookie，实际 %v", sc)
	}
}

// token 会原样进 Set-Cookie 头，必须挡掉能截断头部的字符（响应拆分）。
func TestEntryTokenRejectsHeaderBreakingChars(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	for _, bad := range []string{"a;b", "a\r\nX-Injected: 1", "a,b", "a\"b"} {
		rec := httptest.NewRecorder()
		u := "/app/ccweb?token=" + url.QueryEscape(bad)
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
		for _, c := range rec.Result().Cookies() {
			if c.Name == tokenCookieName {
				t.Fatalf("token=%q 含非法字符，不该写 cookie（实际写了 %q）", bad, c.Value)
			}
		}
	}
}

func TestUnknownRoute(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")

	// **`/api/` 前缀不回退到 SPA**：API 路径永远不是前端路由。打错一个字母（或
	// 旧版前端调一个已删除的接口）时回退成 index.html，会让前端 apiFetch 去
	// res.json() 解析一段 HTML，报「Unexpected token '<'」——既看不出是 404，
	// 也让「接口不存在」与「服务端出错」混成同一类。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/xxx", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("未知 API 路由应 404，得到 %d", rec.Code)
	}

	// 真正的前端路由（无扩展名、不在 api/ 下）才回退到 index.html。
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/some/spa/route", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("前端路由应回退到 index.html，得到 %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "text/html") {
		t.Fatalf("Content-Type = %q", ct)
	}
}

func putSettings(t *testing.T, srv *Server, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/settings", strings.NewReader(body)))
	return rec
}

func TestPutSettingsProvidersPersistAndMask(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := putSettings(t, srv, `{"providers":[{"id":"gw","name":"网关","protocol":"anthropic-messages","base_url":"https://relay.example","api_key":"sk-ant-supersecret-value","models":["m1","m2"]}],"selected":{"provider":"gw","model":"m1"}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "supersecret") {
		t.Fatalf("PUT 响应泄露密钥: %s", rec.Body.String())
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET code = %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "supersecret") {
		t.Fatalf("GET 响应泄露密钥: %s", rec.Body.String())
	}
	var pub struct {
		Providers []struct {
			ID        string   `json:"id"`
			APIKeySet bool     `json:"api_key_set"`
			Models    []string `json:"models"`
		} `json:"providers"`
		Selected struct {
			Provider string `json:"provider"`
			Model    string `json:"model"`
		} `json:"selected"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &pub); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if len(pub.Providers) != 1 || !pub.Providers[0].APIKeySet {
		t.Fatalf("providers = %+v", pub.Providers)
	}
	if len(pub.Providers[0].Models) != 2 {
		t.Fatalf("models = %v", pub.Providers[0].Models)
	}
	if pub.Selected.Model != "m1" {
		t.Fatalf("selected = %+v", pub.Selected)
	}
}

// 只改模型列表时，密钥留空不能把已存密钥抹掉。
func TestPutSettingsKeepsSecretWhenEmpty(t *testing.T) {
	srv, _ := newTestServer(t, "")
	if rec := putSettings(t, srv, `{"providers":[{"id":"gw","api_key":"sk-keep-me"}]}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d: %s", rec.Code, rec.Body.String())
	}
	if rec := putSettings(t, srv, `{"providers":[{"id":"gw","api_key":"","models":["m1"]}]}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d", rec.Code)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	var pub struct {
		Providers []struct {
			APIKeySet bool     `json:"api_key_set"`
			Models    []string `json:"models"`
		} `json:"providers"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &pub)
	if len(pub.Providers) != 1 || !pub.Providers[0].APIKeySet {
		t.Fatal("空串不应清空已保存的密钥")
	}
	if len(pub.Providers[0].Models) != 1 {
		t.Fatalf("models 未更新: %v", pub.Providers[0].Models)
	}
}

func TestPutSettingsClearKeyExplicit(t *testing.T) {
	srv, _ := newTestServer(t, "")
	putSettings(t, srv, `{"providers":[{"id":"gw","api_key":"sk-x"}]}`)
	putSettings(t, srv, `{"providers":[{"id":"gw","clear_key":true}]}`)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	var pub struct {
		Providers []struct {
			APIKeySet bool `json:"api_key_set"`
		} `json:"providers"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &pub)
	if pub.Providers[0].APIKeySet {
		t.Fatal("显式清除后 api_key_set 应为 false")
	}
}

func TestPutSettingsRejectsDuplicateProvider(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := putSettings(t, srv, `{"providers":[{"id":"a"},{"id":"a"}]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("重复 ID 应 400，实际 %d", rec.Code)
	}
}

func TestSettingsRequireAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("code = %d, want 401", rec.Code)
	}
}

func TestInfoExposesDataDir(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	var info map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	for _, k := range []string{"data_dir", "claude_home", "settings_file"} {
		if _, ok := info[k]; !ok {
			t.Fatalf("/api/info 缺少 %s", k)
		}
	}
}

func decodeWorkspaces(t *testing.T, rec *httptest.ResponseRecorder) ([]workspace.Entry, string) {
	t.Helper()
	var body struct {
		Workspaces []workspace.Entry `json:"workspaces"`
		Current    string            `json:"current"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析 workspaces: %v", err)
	}
	return body.Workspaces, body.Current
}

func TestWorkspacesListAddSwitchRemove(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/workspaces", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET code = %d", rec.Code)
	}
	items, current := decodeWorkspaces(t, rec)
	if len(items) != 1 || current != srv.d.ProjectsRoot {
		t.Fatalf("初始 workspaces = %+v current = %q", items, current)
	}

	added := filepath.Join(t.TempDir(), "authorized")
	if err := os.Mkdir(added, 0o755); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces", strings.NewReader(`{"path":"`+added+`"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST code = %d: %s", rec.Code, rec.Body.String())
	}
	items, current = decodeWorkspaces(t, rec)
	if len(items) != 2 || current != added {
		t.Fatalf("添加后 workspaces = %+v current = %q", items, current)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces/current", strings.NewReader(`{"path":"`+srv.d.ProjectsRoot+`"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("switch code = %d: %s", rec.Code, rec.Body.String())
	}
	if _, current = decodeWorkspaces(t, rec); current != srv.d.ProjectsRoot {
		t.Fatalf("current = %q", current)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/workspaces?path="+added, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE code = %d: %s", rec.Code, rec.Body.String())
	}
	items, _ = decodeWorkspaces(t, rec)
	if len(items) != 1 || items[0].Path != srv.d.ProjectsRoot {
		t.Fatalf("删除后 workspaces = %+v", items)
	}
}

func TestWorkspaceCannotRemoveWithRunningSession(t *testing.T) {
	srv, _ := newTestServer(t, "")
	// fakeMgr.List 固定返回 /tmp 的会话，因此移除 /tmp 应被拒绝。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/workspaces?path=/tmp", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestBrowseDirs(t *testing.T) {
	srv, _ := newTestServer(t, "")
	sub := filepath.Join(srv.d.ProjectsRoot, "alpha")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/list?path="+srv.d.ProjectsRoot, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Path    string        `json:"path"`
		Parent  string        `json:"parent"`
		Entries []project.Dir `json:"entries"`
		Roots   []string      `json:"roots"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Path != srv.d.ProjectsRoot || len(body.Entries) != 1 || body.Entries[0].Name != "alpha" {
		t.Fatalf("body = %+v", body)
	}
	if len(body.Roots) == 0 || body.Roots[0] != srv.d.ProjectsRoot {
		t.Fatalf("roots = %+v", body.Roots)
	}
}

func TestBrowseDirsRejectsMissingPath(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/fs/list?path=/definitely/not/here", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d", rec.Code)
	}
}

func TestSettingsModelMetaAndPreferences(t *testing.T) {
	srv, _ := newTestServer(t, "")
	body := `{
	  "providers":[{"id":"gw","name":"网关","protocol":"anthropic-messages","base_url":"https://gw.example",
	    "models":["m1"],"model_meta":{"m1":{"name":"模型一","reasoning_efforts":["low","high"],"supports_image":true}}}],
	  "selected":{"provider":"gw","model":"m1","effort":"low"},
	  "locale":"en","font_size":16
	}`
	rec := putSettings(t, srv, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d: %s", rec.Code, rec.Body.String())
	}
	var pub struct {
		Providers []struct {
			ModelMeta map[string]struct {
				Name          string   `json:"name"`
				Efforts       []string `json:"reasoning_efforts"`
				SupportsImage bool     `json:"supports_image"`
			} `json:"model_meta"`
		} `json:"providers"`
		Selected struct {
			Effort string `json:"effort"`
		} `json:"selected"`
		Locale   string `json:"locale"`
		FontSize int    `json:"font_size"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &pub); err != nil {
		t.Fatal(err)
	}
	if pub.Locale != "en" || pub.FontSize != 16 {
		t.Fatalf("prefs = %+v", pub)
	}
	if pub.Selected.Effort != "low" {
		t.Fatalf("effort = %q", pub.Selected.Effort)
	}
	m := pub.Providers[0].ModelMeta["m1"]
	if m.Name != "模型一" || !m.SupportsImage || len(m.Efforts) != 2 {
		t.Fatalf("model meta = %+v", m)
	}
}

// 切换命令沙箱必须**按新配置重启存活会话**：它是 claude 的进程启动参数，
// 只写盘的话界面上写着「关闭」而正在跑的那几条照样免审批执行命令。
// 走的是与改代理同一条 `restartAllSessions`（同一个 id、模式与档位都跟着对话）。
func TestApplySandboxRestartsLiveSessions(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	id := "66666666-7777-4888-9999-aaaaaaaaaaaa"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready", PermissionMode: "workspaceEdit"}}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/sandbox/config",
		strings.NewReader(`{"enabled":false,"restart":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Settings settings.Public `json:"settings"`
		Sessions []manager.Info  `json:"sessions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Settings.SandboxEnabled {
		t.Fatal("开关应落成 false")
	}
	// **两份默认各存各的**：切开关不动任何一份。沙箱开着那一份仍是 workspaceEdit
	// （用户/内置默认），关掉之后用的是另一份，此刻是它的内置默认 default。
	//
	// 以前是合一并在这里收敛的，代价是「关一次沙箱再打开」就把用户选的档位换成了
	// 回落值；而且「没设过」与「设成了回落值」分不开。
	if got := body.Settings.PermissionMode; got != "workspaceEdit" {
		t.Fatalf("沙箱那份默认不该被开关改掉: permission_mode = %q, want workspaceEdit", got)
	}
	if got := body.Settings.PermissionModeNoSandbox; got != "default" {
		t.Fatalf("permission_mode_no_sandbox = %q, want default", got)
	}
	if len(mgr.closed) != 1 || mgr.closed[0] != id {
		t.Fatalf("旧会话应被关闭: %v", mgr.closed)
	}
	if len(mgr.resumed) != 1 || mgr.resumed[0] != id {
		t.Fatalf("应按原对话 id 恢复: %v", mgr.resumed)
	}
	// 档位跟着对话走，不是跟着全局默认。
	if mgr.lastPermissionMode != "workspaceEdit" {
		t.Fatalf("重开应沿用对话记录的档位，得到 %q", mgr.lastPermissionMode)
	}
}

// restart:false 只保存、不动会话——前端在用户还没确认时不该打断任何一轮。
func TestApplySandboxWithoutRestartKeepsSessions(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	mgr.listed = []manager.Info{{ID: "sess-1", Cwd: srv.d.ProjectsRoot, State: "ready"}}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/sandbox/config",
		strings.NewReader(`{"enabled":false,"restart":false}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.closed) != 0 || len(mgr.resumed) != 0 || len(mgr.fresh) != 0 {
		t.Fatalf("restart=false 不该动会话: closed=%v resumed=%v fresh=%v", mgr.closed, mgr.resumed, mgr.fresh)
	}
	if srv.d.Settings.SandboxEnabled() {
		t.Fatal("开关仍应落盘")
	}
}

// 切换沙箱开关**不改任何一份默认权限**：两份各存各的（沙箱开一份、关一份），
// 用户在这一套里显式选过的档位切到另一套再切回来仍然还在。
//
// 以前是合一并在切开关时收敛的：落在另一套里的档位被换成回落值，用户的选择被吃掉。
func TestApplySandboxKeepsSeparateDefaults(t *testing.T) {
	for _, tc := range []struct{ stored string }{
		{"plan"},
		{"bypassPermissions"},
		{"workspaceEdit"},
		{"readOnly"},
	} {
		srv, _ := newTestServer(t, "")
		// 用户显式在「沙箱开着」那一行选了 tc.stored。
		if _, err := srv.d.Settings.Apply(settings.Patch{PermissionMode: &tc.stored}); err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/sandbox/config",
			strings.NewReader(`{"enabled":false,"restart":false}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: code = %d: %s", tc.stored, rec.Code, rec.Body.String())
		}
		var body struct {
			Settings settings.Public `json:"settings"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		// 沙箱那一份原样保留（切开关不动它）。
		if body.Settings.PermissionMode != tc.stored {
			t.Fatalf("%s: 沙箱那份被改成了 %s", tc.stored, body.Settings.PermissionMode)
		}
		// 关掉之后用的是另一份：那一槽从没设过，所以是那一套的内置默认（default）。
		if body.Settings.PermissionModeNoSandbox != "default" {
			t.Fatalf("%s → no_sandbox = %s，want default", tc.stored, body.Settings.PermissionModeNoSandbox)
		}
		// 再打开：沙箱那份仍是原值，没被吃掉。
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/sandbox/config",
			strings.NewReader(`{"enabled":true,"restart":false}`)))
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if body.Settings.PermissionMode != tc.stored {
			t.Fatalf("%s: 重新打开沙箱后那份变成了 %s", tc.stored, body.Settings.PermissionMode)
		}
	}
}

// 不带 restart 字段时默认重开：这条接口存在的理由就是「开关必须落到进程上」，
// 漏传时退化成「只保存」的话，屏幕和进程会各说各话。
func TestApplySandboxRestartsByDefault(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	id := "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/sandbox/config",
		strings.NewReader(`{"enabled":false}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.resumed) != 1 || mgr.resumed[0] != id {
		t.Fatalf("缺省应重开会话: resumed = %v", mgr.resumed)
	}
}

// 改代理会重开所有存活会话：每一条都必须按**它自己记录的模型**起进程，
// 不能读全局 Selected。按全局重开的话，用户在新对话里换一次模型，改个代理就
// 把列表里每一条对话的模型一起换掉了（踩过的「所有对话同步切换」）。
func TestApplyProxyKeepsPerConversationModel(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "99999999-aaaa-4bbb-8ccc-dddddddddddd"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := store.SetModel(id, "gw-old", "deepseek", "low"); err != nil {
		t.Fatal(err)
	}
	// 进程报的是另一份（模拟运行中热切换过 / 老进程），记录仍以用户选择为准。
	mgr.listed = []manager.Info{{
		ID: id, Cwd: srv.d.ProjectsRoot, State: "ready",
		Provider: "gw-new", Model: "qwen", Effort: "high",
	}}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy", strings.NewReader(`{"proxy_url":"http://127.0.0.1:7890"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	want := manager.ModelRef{Provider: "gw-old", Model: "deepseek", Effort: "low", Set: true}
	if mgr.lastModelRef != want {
		t.Fatalf("重开用的模型设置 = %+v, want %+v", mgr.lastModelRef, want)
	}
}

func TestApplyProxyPersistsAndRestartsSessions(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	// 有转录才走 --resume（空对话走同 id 新建，见下面两个用例）。
	// id 必须是合法会话 id（长度 ≥8，`sess-1` 不在 TranscriptExists 的范围内）。
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy", strings.NewReader(`{"proxy_url":"http://127.0.0.1:7890"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Settings struct {
			ProxyURL string `json:"proxy_url"`
		} `json:"settings"`
		Sessions []manager.Info `json:"sessions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Settings.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("proxy_url = %q", body.Settings.ProxyURL)
	}
	if len(mgr.closed) != 1 || mgr.closed[0] != id {
		t.Fatalf("旧会话应被关闭: %v", mgr.closed)
	}
	if len(mgr.resumed) != 1 || mgr.resumed[0] != id {
		t.Fatalf("应按原对话 id 恢复: %v", mgr.resumed)
	}
	if len(body.Sessions) != 1 {
		t.Fatalf("sessions = %+v", body.Sessions)
	}
}

// 「加速」页保存时 npm 镜像源与代理一起落库、一起重启进程：两者都是子进程的
// 启动环境变量，只写盘不换进程的话，界面上写着新镜像而正在跑的 claude 里 npm
// 还在走旧源。老前端只带 proxy_url 时**不能**把镜像源重置成默认值。
func TestApplyProxySavesNpmMirror(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	id := "66666666-7777-4888-8999-aaaaaaaaaaaa"
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}

	post := func(body string) struct {
		Settings struct {
			ProxyURL  string `json:"proxy_url"`
			NpmMirror string `json:"npm_mirror"`
		} `json:"settings"`
		Sessions []manager.Info `json:"sessions"`
	} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy", strings.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
		}
		var out struct {
			Settings struct {
				ProxyURL  string `json:"proxy_url"`
				NpmMirror string `json:"npm_mirror"`
			} `json:"settings"`
			Sessions []manager.Info `json:"sessions"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	got := post(`{"proxy_url":"http://127.0.0.1:7890","npm_mirror":"https://mirrors.cloud.tencent.com/npm"}`)
	if got.Settings.NpmMirror != "https://mirrors.cloud.tencent.com/npm" {
		t.Fatalf("npm_mirror = %q", got.Settings.NpmMirror)
	}
	if len(got.Sessions) != 1 {
		t.Fatalf("改镜像同样要重开会话: %+v", got.Sessions)
	}

	// 老前端 / 别处只改代理：镜像源保持原值，不被缺省字段冲掉。
	got = post(`{"proxy_url":"http://127.0.0.1:8080"}`)
	if got.Settings.NpmMirror != "https://mirrors.cloud.tencent.com/npm" {
		t.Fatalf("只带 proxy_url 时镜像源被改掉了: %q", got.Settings.NpmMirror)
	}

	// 显式「不注入」：空串是合法取值，必须落得住（不能在 Apply 里被当成没设置）。
	got = post(`{"proxy_url":"http://127.0.0.1:8080","npm_mirror":""}`)
	if got.Settings.NpmMirror != "" {
		t.Fatalf("显式不注入应以空串落库，得到 %q", got.Settings.NpmMirror)
	}

	// 非法镜像地址与代理一样是 400，不能悄悄落成默认值。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy",
		strings.NewReader(`{"proxy_url":"","npm_mirror":"file:/opt/mirror"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法镜像源应 400，得到 %d: %s", rec.Code, rec.Body.String())
	}
}

// 改代理时「还没发过消息的空对话」必须按**同一个 id** 重起（StartFresh），
// 不能退回按目录 ensure —— 那会换一个新 uuid，前端 activeId 与队列跟着丢。
func TestApplyProxyRestartsEmptyConversationWithSameID(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	id := "44444444-5555-4666-8777-888888888888"
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy", strings.NewReader(`{"proxy_url":"http://127.0.0.1:8080"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if len(mgr.resumed) != 0 {
		t.Fatalf("没有转录时不该走 --resume: %v", mgr.resumed)
	}
	if len(mgr.fresh) != 1 || mgr.fresh[0] != id {
		t.Fatalf("空对话应用同一 id 重起: fresh = %v, want [%s]", mgr.fresh, id)
	}
	if len(mgr.created) != 0 {
		t.Fatalf("不该造新对话（ensure 会换 uuid）: %v", mgr.created)
	}
}

// 有转录的对话在改代理时 Resume 失败，只能如实报 warning，不能悄悄换一个 id。
func TestApplyProxyKeepsIDWhenResumeFails(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	id := "55555555-6666-4777-8888-999999999999"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	mgr.listed = []manager.Info{{ID: id, Cwd: srv.d.ProjectsRoot, State: "ready"}}
	mgr.failOn = "resume"

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings/proxy", strings.NewReader(`{"proxy_url":"http://127.0.0.1:8080"}`)))
	var body struct {
		Warning string `json:"warning"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body.Warning == "" {
		t.Fatal("Resume 失败必须如实报 warning")
	}
	if len(mgr.created) != 0 || len(mgr.fresh) != 0 {
		t.Fatalf("不能换个新 id 顶上去: created=%v fresh=%v", mgr.created, mgr.fresh)
	}
}

func TestDecodeAttachments(t *testing.T) {
	srv, _ := newTestServer(t, "")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.png", MediaType: "image/png", Data: base64.StdEncoding.EncodeToString([]byte("png"))},
		{Name: "a.txt", MediaType: "text/plain", Data: base64.StdEncoding.EncodeToString([]byte("hello"))},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 2 || string(atts[0].Data) != "png" || string(atts[1].Data) != "hello" {
		t.Fatalf("atts = %+v", atts)
	}
	// **三种附件都要可读路径**（用法不同，见 `protocol.UserMessageWith`）：
	// 文本拿它替代内容；图片原生内联之外附一条（改图 / 交给子代理要用）；
	// PDF 拿它替代 document block（8MB 内联太贵）。
	if atts[0].Path == "" {
		t.Fatal("图片应当有可读路径（这次改成对齐 dsh：内联 + 附路径）")
	}
	if atts[1].Path == "" {
		t.Fatal("文本附件应当有可读路径")
	}
	// 而且**钉住了**：前端发送后会 Unref 草稿键，只有 `sent:` 引用能保住字节，
	// 否则消息里那条路径永久 404（踩过）。
	id := attachstore.Hash(atts[1].Data)
	if err := srv.d.Attachments.Unref("s1", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	if _, err := srv.d.Attachments.Get(id); err != nil {
		t.Fatalf("发出去的文本附件被删了: %v", err)
	}
	// **不再按类型拒收**（对齐 dsh）：压缩包 / 二进制也能发，拿到路径引用。
	zipAtts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "x.zip", MediaType: "application/zip", Data: base64.StdEncoding.EncodeToString([]byte("PK\x03\x04"))},
	})
	if err != nil {
		t.Fatalf("压缩包应当接受: %v", err)
	}
	if len(zipAtts) != 1 || zipAtts[0].Path == "" {
		t.Fatalf("压缩包应当拿到可读路径，得到 %+v", zipAtts)
	}
	if _, err := srv.decodeAttachments("sid-1", []wireAttachment{{Name: "x.txt", MediaType: "text/plain", Data: "不是 base64"}}); err == nil {
		t.Fatal("非法 base64 应报错")
	}
}

// 引用形态：附件字节已由流式上传落盘，发送时只带内容地址（不重传 base64）。
func TestDecodeAttachmentsByID引用形态(t *testing.T) {
	srv, _ := newTestServer(t, "")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	body := []byte("PK\x03\x04zip-bytes")
	id, _, err := srv.d.Attachments.PutStream("s1", "archive.zip", "application/zip", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("PutStream: %v", err)
	}
	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "archive.zip", MediaType: "application/zip", ID: id},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 1 {
		t.Fatalf("atts = %+v", atts)
	}
	if atts[0].Data != nil {
		t.Fatal("引用形态不应把字节重新读进内存")
	}
	if atts[0].Path == "" {
		t.Fatal("引用形态应当拿到可读路径")
	}
	// 该字节被 Pin 成了 `sent:` 引用：前端释放草稿键后仍然活着。
	if err := srv.d.Attachments.Unref("s1", id); err != nil {
		t.Fatalf("Unref: %v", err)
	}
	if _, err := srv.d.Attachments.Get(id); err != nil {
		t.Fatalf("发出去的字节被删了: %v", err)
	}
	// 没上传过的 id 要报错，不能造出「索引有、磁盘无」的记录。
	if _, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "ghost.bin", MediaType: "application/octet-stream", ID: attachstore.Hash([]byte("never"))},
	}); err == nil {
		t.Fatal("不存在的 id 应当报错")
	}
}

// 聊天模式没有文件工具：附件不能走「路径引用」那条路（那条指令要求模型自己
// Read 一个路径，而它根本没有 Read）。`readableAttachmentPath` 在聊天模式下返回空串，
// 于是文本 / PDF 退回内联（`protocol.UserMessageWith`）、图片也不附路径旁注。
func TestDecodeAttachmentsChat模式不建路径(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	mgr.listed = []manager.Info{{ID: "sid-1", Cwd: srv.d.ProjectsRoot, State: "ready", Mode: manager.ModeChat}}

	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.png", MediaType: "image/png", Data: base64.StdEncoding.EncodeToString([]byte("png"))},
		{Name: "a.txt", MediaType: "text/plain", Data: base64.StdEncoding.EncodeToString([]byte("hello"))},
		{Name: "a.pdf", MediaType: "application/pdf", Data: base64.StdEncoding.EncodeToString([]byte("%PDF-1.4"))},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 3 {
		t.Fatalf("atts = %+v", atts)
	}
	for _, a := range atts {
		if a.Path != "" {
			t.Fatalf("聊天模式的附件不应建可读路径（%s 拿到了 %q）", a.Name, a.Path)
		}
	}
	// 没有 Pin 过任何字节：存储里不该出现这份文本。
	if _, err := srv.d.Attachments.Get(attachstore.Hash([]byte("hello"))); err == nil {
		t.Fatal("聊天模式不应把附件字节 Pin 进存储")
	}
	// 标准模式同一份输入仍然建路径（确认上面的判据只认聊天模式）。
	mgr.listed = nil
	atts2, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.txt", MediaType: "text/plain", Data: base64.StdEncoding.EncodeToString([]byte("hello"))},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if atts2[0].Path == "" {
		t.Fatal("标准模式应当仍有可读路径")
	}
}

// PDF 与图片的分工不同：PDF 有路径时走路径引用（8MB 内联太贵），
// 图片无论有没有路径都保持原生 image block（模型直接看到）。
func TestDecodeAttachmentsPDF有路径(t *testing.T) {
	srv, _ := newTestServer(t, "")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.pdf", MediaType: "application/pdf", Data: base64.StdEncoding.EncodeToString([]byte("%PDF-1.4"))},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 1 || atts[0].Path == "" {
		t.Fatalf("PDF 应当拿到可读路径，得到 %+v", atts)
	}
}

// 存储不可用时不能拦住发送：退化成内联（`Path` 为空），消息照发。
func TestDecodeAttachments存储缺席时退回内联(t *testing.T) {
	srv, _ := newTestServer(t, "")
	srv.d.Attachments = nil
	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.txt", MediaType: "text/plain", Data: base64.StdEncoding.EncodeToString([]byte("hello"))},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 1 || atts[0].Path != "" {
		t.Fatalf("没有存储时应当退回内联，得到 %+v", atts)
	}
}

func TestRenameWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	body := `{"path":"` + srv.d.ProjectsRoot + `","name":"我的项目"}`
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces/rename", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("rename code = %d: %s", rec.Code, rec.Body.String())
	}
	items, current := decodeWorkspaces(t, rec)
	if len(items) != 1 || items[0].Name != "我的项目" {
		t.Fatalf("items = %+v", items)
	}
	// 只改显示名：路径与当前工作区都不动
	if items[0].Path != srv.d.ProjectsRoot || current != srv.d.ProjectsRoot {
		t.Fatalf("path/current = %q/%q", items[0].Path, current)
	}

	rec = httptest.NewRecorder()
	body = `{"path":"/definitely/not/authorized","name":"x"}`
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces/rename", strings.NewReader(body)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("未知目录 code = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestMkdirDir(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	body := `{"path":"` + srv.d.ProjectsRoot + `","name":"新建目录"}`
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/mkdir", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("mkdir code = %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(srv.d.ProjectsRoot, "新建目录")
	if out.Path != want {
		t.Fatalf("path = %q, want %q", out.Path, want)
	}
	if st, err := os.Stat(want); err != nil || !st.IsDir() {
		t.Fatalf("目录未创建: %v", err)
	}

	// 名字带分隔符 → 400（不能借这个接口往任意路径写）
	rec = httptest.NewRecorder()
	body = `{"path":"` + srv.d.ProjectsRoot + `","name":"a/b"}`
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/mkdir", strings.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法名字 code = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFsAccess(t *testing.T) {
	srv, _ := newTestServer(t, "")
	post := func(body string) (int, string) {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/access", strings.NewReader(body)))
		return rec.Code, rec.Body.String()
	}
	type payload struct {
		Path     string `json:"path"`
		Writable bool   `json:"writable"`
		Reason   string `json:"reason"`
	}

	code, body := post(`{"path":"` + srv.d.ProjectsRoot + `"}`)
	if code != http.StatusOK {
		t.Fatalf("access code = %d: %s", code, body)
	}
	var ok payload
	if err := json.Unmarshal([]byte(body), &ok); err != nil {
		t.Fatal(err)
	}
	if !ok.Writable || ok.Reason != "" {
		t.Fatalf("可写目录应 writable=true: %+v", ok)
	}
	if ok.Path != filepath.Clean(srv.d.ProjectsRoot) {
		t.Fatalf("path = %q", ok.Path)
	}

	// 不存在的目录：仍是 200 + writable=false，前端据此改走飞牛授权。
	code, body = post(`{"path":"/definitely/not/here"}`)
	if code != http.StatusOK {
		t.Fatalf("未知目录 code = %d: %s", code, body)
	}
	var bad payload
	if err := json.Unmarshal([]byte(body), &bad); err != nil {
		t.Fatal(err)
	}
	if bad.Writable || bad.Reason == "" {
		t.Fatalf("不可写目录应带原因: %+v", bad)
	}
}

func TestGitRepos(t *testing.T) {
	srv, _ := newTestServer(t, "")
	repo := filepath.Join(srv.d.ProjectsRoot, "inner")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/repos?cwd="+srv.d.ProjectsRoot, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("repos code = %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Repos []struct {
			Path string `json:"path"`
			Root string `json:"root"`
		} `json:"repos"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Repos) != 1 || out.Repos[0].Path != "inner" || out.Repos[0].Root != repo {
		t.Fatalf("repos = %+v", out.Repos)
	}

	// 未授权的 cwd 一律 403，和其余 git 路由一致（用一个真实存在但在工作区外的目录）。
	outside := t.TempDir()
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/repos?cwd="+outside, nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权 cwd code = %d: %s", rec.Code, rec.Body.String())
	}
}

type gitReposBody struct {
	Root    string `json:"root"`
	CwdRepo string `json:"cwd_repo"`
	Repos   []struct {
		Path   string `json:"path"`
		Name   string `json:"name"`
		Root   string `json:"root"`
		Nested bool   `json:"nested"`
	} `json:"repos"`
}

func getGitRepos(t *testing.T, srv *Server, cwd string) gitReposBody {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/repos?cwd="+url.QueryEscape(cwd), nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("repos code = %d: %s", rec.Code, rec.Body.String())
	}
	var out gitReposBody
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("解析 repos: %v", err)
	}
	return out
}

func mkGitRepo(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
}

// 会话开在某个仓库的子目录里时，面板要看到**整个工作区**里的仓库，
// 而不是只剩「已经进入的那一个」。
func TestGitReposScannedFromWorkspaceNotCwd(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	mkGitRepo(t, filepath.Join(root, "alpha"))
	mkGitRepo(t, filepath.Join(root, "alpha", "vendor", "dep"))
	mkGitRepo(t, filepath.Join(root, "beta"))
	cwd := filepath.Join(root, "alpha", "src")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	out := getGitRepos(t, srv, cwd)
	if out.Root != root {
		t.Fatalf("扫描根 = %q, want %q", out.Root, root)
	}
	if out.CwdRepo != filepath.Join(root, "alpha") {
		t.Fatalf("cwd_repo = %q", out.CwdRepo)
	}
	want := []string{"alpha", "alpha/vendor/dep", "beta"}
	if len(out.Repos) != len(want) {
		t.Fatalf("repos = %+v", out.Repos)
	}
	for i, path := range want {
		if out.Repos[i].Path != path {
			t.Fatalf("repos[%d].Path = %q, want %q", i, out.Repos[i].Path, path)
		}
	}
	if out.Repos[0].Nested || !out.Repos[1].Nested || out.Repos[2].Nested {
		t.Fatalf("嵌套标记 = %+v", out.Repos)
	}
}

// 工作区只是仓库下面的一层：仓库根过不了围栏，不能列进可切换的仓库，
// 但要把 cwd_repo 告诉前端，避免自动选中列表里的另一个仓库。
func TestGitReposEnclosingRepoOutsideWorkspace(t *testing.T) {
	srv, _ := newTestServer(t, "")
	outer := t.TempDir()
	mkGitRepo(t, outer)
	sub := filepath.Join(outer, "app")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if _, err := srv.d.Workspaces.Add(sub); err != nil {
		t.Fatalf("Add: %v", err)
	}

	out := getGitRepos(t, srv, sub)
	if len(out.Repos) != 0 {
		t.Fatalf("工作区外的仓库根不该列出: %+v", out.Repos)
	}
	if out.CwdRepo != outer {
		t.Fatalf("cwd_repo = %q, want %q", out.CwdRepo, outer)
	}
}

func TestFsHostFile(t *testing.T) {
	srv, _ := newTestServer(t, "")
	dir := t.TempDir()
	png := filepath.Join(dir, "shot.png")
	// 最小 PNG 头足以让 http.DetectContentType 认出 image/png。
	if err := os.WriteFile(png, append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	text := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(text, []byte("hello"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	// 扩展名是 .png、内容其实是 HTML：嗅探必须拦住。
	fake := filepath.Join(dir, "fake.png")
	if err := os.WriteFile(fake, []byte("<html><script>alert(1)</script></html>"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}

	post := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		body := `{"path":"` + path + `"}`
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/host-file", strings.NewReader(body)))
		return rec.Code, rec.Body.String()
	}

	code, body := post(png)
	if code != http.StatusOK {
		t.Fatalf("png code = %d: %s", code, body)
	}
	var out struct {
		Name      string `json:"name"`
		MediaType string `json:"media_type"`
		Size      int64  `json:"size"`
		Data      string `json:"data"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatal(err)
	}
	if out.Name != "shot.png" || out.MediaType != "image/png" || out.Size == 0 || out.Data == "" {
		t.Fatalf("payload = %+v", out)
	}

	// **不再按类型拒收**（对齐 dsh）：文本文件也能读成附件。
	if code, body := post(text); code != http.StatusOK {
		t.Fatalf("txt code = %d: %s", code, body)
	}
	// 扩展名是 .png、内容是 HTML：照样读，**但 `media_type` 必须按内容嗅探**。
	if code, body := post(fake); code != http.StatusOK {
		t.Fatalf("fake png code = %d: %s", code, body)
	} else {
		var out struct {
			MediaType string `json:"media_type"`
		}
		_ = json.Unmarshal([]byte(body), &out)
		if out.MediaType == "image/png" {
			t.Fatalf("伪装 png 的 media_type 被扩展名骗了: %s", out.MediaType)
		}
	}
	if code, body := post("relative.png"); code != http.StatusBadRequest {
		t.Fatalf("相对路径 code = %d: %s", code, body)
	}
}

// 回归：工作区子目录里跑着的会话也要拦住「移除工作区」。
//
// 旧实现只做 `info.Cwd == abs` 的精确比较，于是「移除父目录、子目录会话还在跑」
// 会直接放行：授权随即被撤销（右侧栏 403），而 claude 进程仍在那个目录里读写。
func TestWorkspaceCannotRemoveWithSessionInSubdir(t *testing.T) {
	srv, _ := newTestServer(t, "")
	root := srv.d.ProjectsRoot
	sub := filepath.Join(root, "nested")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// 让 fake 的会话落在子目录里。
	base := srv.d.Manager.(*fakeMgr)
	base.subdirCwd = sub

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/workspaces?path="+root, nil))
	base.subdirCwd = ""
	if rec.Code != http.StatusConflict {
		t.Fatalf("子目录会话存在时移除父工作区: code = %d, want 409: %s", rec.Code, rec.Body.String())
	}
}

// 会话模式随创建请求一路传到 manager（最终变成 `--bare` 启动参数）。
func TestCreateSessionPassesMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"cwd":"` + dir + `","mode":"minimal"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastMode != manager.ModeMinimal {
		t.Fatalf("mode = %q，期望 minimal", mgr.lastMode)
	}
	var info manager.Info
	_ = json.Unmarshal(rec.Body.Bytes(), &info)
	if info.Mode != manager.ModeMinimal {
		t.Fatalf("响应里的 mode = %q", info.Mode)
	}
}

// 不带 mode 的老客户端（以及自动化任务、内部调用）一律按标准模式起。
func TestCreateSessionDefaultsToStandardMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"cwd":"` + dir + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastMode != manager.ModeStandard {
		t.Fatalf("mode = %q，期望 standard", mgr.lastMode)
	}
}

// 恢复时以 conversations.json 里记的那份为准，**不认请求里带的 mode**。
//
// 按请求来的话，同一台设备换个页面重开对话（bootstrap 的 resume 不带 mode，
// 或者前端传了个默认值）就会退回标准模式——界面上写着「极简」而模型突然能调 MCP。
func TestResumeSessionKeepsRecordedMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// 一条用极简模式建的对话（有元数据、有转录）。
	id := "11111111-2222-3333-4555-666666666666"
	conv := withConversationStore(t, srv)
	if err := conv.Ensure(conversation.Record{
		ID: id, Cwd: dir, Mode: manager.ModeMinimal, CreatedAt: time.Now(), LastActive: time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	writeTranscript(t, srv.d.HistoryDir, id, dir)

	body := `{"cwd":"` + dir + `","resume":"` + id + `"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastMode != manager.ModeMinimal {
		t.Fatalf("恢复时的 mode = %q，期望沿用记录里的 minimal", mgr.lastMode)
	}
}

// 记录里没有模式（老对话 / 记录先于 mode 字段建立）时，用请求里带的那一份。
//
// 无条件用 `rec.Mode` 覆盖的话，`NormalizeMode("")` 会把前端传上来的
// `conv.mode` 抹成 standard——而「空对话还没落元数据」那条路径正靠它。
func TestResumeSessionFallsBackToRequestedMode(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	dir := filepath.Join(srv.d.ProjectsRoot, "proj")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "11111111-2222-3333-4555-666666666667"
	conv := withConversationStore(t, srv)
	// 有记录、但没有 mode（老版本写下的）。
	if err := conv.Ensure(conversation.Record{
		ID: id, Cwd: dir, CreatedAt: time.Now(), LastActive: time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	writeTranscript(t, srv.d.HistoryDir, id, dir)

	body := `{"cwd":"` + dir + `","resume":"` + id + `","mode":"minimal"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/session", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	if mgr.lastMode != manager.ModeMinimal {
		t.Fatalf("mode = %q，记录里没有时应当用请求里带的 minimal", mgr.lastMode)
	}
}

// 退出时必须关掉 unix listener：net.UnixListener 的 unlink 只在 Close 时发生，
// 而 ccweb 的退出路径是 os.Exit（不跑 defer）。不关的话 socket 文件会留在磁盘上、
// 却没有任何进程在听——前置网关连上去被拒，用户看到 502 且只能靠重启恢复。
// 见 docs/pitfalls/gateway-socket.md。
func TestCloseUnixRemovesSocketFile(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")

	s, _ := newTestServer(t, "tok")
	s.d.Cfg.AdminSock = sock

	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()

	// 等 socket 文件出现（ListenAndServe 前半段是同步的，起 listener 后阻塞在 Serve）。
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(sock); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("socket 文件未出现")
		}
		time.Sleep(10 * time.Millisecond)
	}

	s.CloseUnix()

	// Close 之后内核会 unlink，文件必须消失。
	deadline = time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(sock); os.IsNotExist(err) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("CloseUnix 之后 socket 文件仍在: %s", sock)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// 启动时不能无条件删 socket：文件可能属于另一个还活着的实例。
// 无条件 Remove 会让两个进程互相踩，最终留下一个没人听的孤儿文件。
func TestListenAndServeRefusesWhenSocketTaken(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")

	// 占用 socket，模拟「已有实例在跑」。
	holder, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("占位 listener: %v", err)
	}
	defer holder.Close()

	s, _ := newTestServer(t, "tok")
	s.d.Cfg.AdminSock = sock

	err = s.ListenAndServe()
	if err == nil {
		t.Fatal("socket 已被监听时不应启动成功")
	}
	if !strings.Contains(err.Error(), "已被其他进程监听") {
		t.Fatalf("错误信息应说明实例冲突，得到: %v", err)
	}
	// 关键：占位者的文件不能被删掉。
	if _, statErr := os.Stat(sock); statErr != nil {
		t.Fatalf("不应删掉别人的 socket 文件: %v", statErr)
	}
}

// 监听成功后必须在数据目录写下本进程 pid：飞牛启动闸脚本的 status() 读
// ${TRIM_PKGVAR}/app.pid（= DataDir/app.pid）做 kill -0 判活，而它用 shell 的 `$!`
// 落盘。一旦 ccweb 在别处 fork/exec，`$!` 指向的中间进程先退，真身仍服务但脚本判
// 「没运行」→ 每次点「启用」都再拉一个新实例 → 撞 socket 锁秒退（退 1）刷屏。
// 服务自报真身，脚本层 start 幂等即恢复。（不影响 fnOS UI 的启用/停用状态。）
func TestListenAndServeWritesPidFile(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")
	pidPath := filepath.Join(dir, "app.pid")

	s, _ := newTestServerWith(t, "tok", dir)
	s.d.Cfg.AdminSock = sock

	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()
	defer s.CloseUnix()

	// 等 pidfile 出现（监听成功后同步写入）。
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(pidPath); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("pidfile 未出现")
		}
		time.Sleep(10 * time.Millisecond)
	}

	b, err := os.ReadFile(pidPath)
	if err != nil {
		t.Fatalf("读 pidfile: %v", err)
	}
	got, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		t.Fatalf("pidfile 内容不是整数: %q", string(b))
	}
	if got != os.Getpid() {
		t.Fatalf("pidfile 应写本进程 pid %d，实得 %d", os.Getpid(), got)
	}
}

// 退出时收走自己的门牌，但绝不删别人的（新实例已接管时，文件里是它的 pid）。
func TestCloseUnixRemovesOwnPidFileOnly(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")
	pidPath := filepath.Join(dir, "app.pid")

	s, _ := newTestServerWith(t, "tok", dir)
	s.d.Cfg.AdminSock = sock

	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()

	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(pidPath); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("pidfile 未出现")
		}
		time.Sleep(10 * time.Millisecond)
	}

	s.CloseUnix()
	if _, err := os.Stat(pidPath); !os.IsNotExist(err) {
		t.Fatalf("CloseUnix 之后应删掉自己的 pidfile: %v", err)
	}

	// 换成别人的 pid：CloseUnix 不应误删。
	s2, _ := newTestServerWith(t, "tok", dir)
	s2.d.Cfg.AdminSock = filepath.Join(dir, "app2.sock")
	if err := os.WriteFile(pidPath, []byte("999999"), 0o644); err != nil {
		t.Fatalf("写他人 pidfile: %v", err)
	}
	s2.CloseUnix() // 未 Listen，仅触发 removePidFile 逻辑
	if b, err := os.ReadFile(pidPath); err != nil || string(b) != "999999" {
		t.Fatalf("不应删掉别人的 pidfile, 读得 %q err=%v", string(b), err)
	}
}

// 死文件（没人听）必须能被接管：这是「上次被 SIGKILL」的正常恢复路径。
func TestListenAndServeTakesOverStaleSocket(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")

	// 造一个死文件：listen 后直接 Close（不 unlink 用 SetUnlinkOnClose(false)）。
	stale, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("造死文件: %v", err)
	}
	if ul, ok := stale.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	_ = stale.Close()

	if _, err := os.Stat(sock); err != nil {
		t.Fatalf("死文件应保留在磁盘上: %v", err)
	}

	s, _ := newTestServer(t, "tok")
	s.d.Cfg.AdminSock = sock

	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()
	defer s.CloseUnix()

	// 必须能接管并真正在听。
	deadline := time.Now().Add(5 * time.Second)
	for {
		if c, err := net.Dial("unix", sock); err == nil {
			_ = c.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("未能接管死文件")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// 优雅退出时 CloseUnix 会关掉 listener，Serve 随即以 net.ErrClosed 返回。
// 那必须当作正常结束（返回 nil）：否则每次退出都会多一条「服务退出: use of
// closed network connection」日志、并以退出码 1 结束，掩盖真正的启动失败。
func TestCloseUnixMakesListenAndServeExitCleanly(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "app.sock")

	s, _ := newTestServer(t, "tok")
	s.d.Cfg.AdminSock = sock

	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()

	// 等它真的在听。
	deadline := time.Now().Add(5 * time.Second)
	for {
		if c, err := net.Dial("unix", sock); err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("未开始监听")
		}
		time.Sleep(10 * time.Millisecond)
	}

	s.CloseUnix()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("CloseUnix 触发的退出应是干净结束，得到错误: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("CloseUnix 之后 ListenAndServe 未返回")
	}
}

// 聊天模式下引用形态（流式上传）的附件也必须带回字节：没有可读路径时
// `protocol.UserMessageWith` 会走内联，字节为空就等于把附件发成了空内容。
func TestDecodeAttachmentsChat模式引用形态取回字节(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	srv.d.Attachments = attachstore.New(t.TempDir(), 0)
	mgr.listed = []manager.Info{{ID: "sid-1", Cwd: srv.d.ProjectsRoot, State: "ready", Mode: manager.ModeChat}}
	body := []byte("hello text")
	id, _, err := srv.d.Attachments.PutStream("s1", "a.txt", "text/plain", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("PutStream: %v", err)
	}
	atts, err := srv.decodeAttachments("sid-1", []wireAttachment{
		{Name: "a.txt", MediaType: "text/plain", ID: id},
	})
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(atts) != 1 {
		t.Fatalf("atts = %+v", atts)
	}
	if atts[0].Path != "" {
		t.Fatalf("聊天模式不该建路径: %q", atts[0].Path)
	}
	if string(atts[0].Data) != "hello text" {
		t.Fatalf("内联字节为空: %q", string(atts[0].Data))
	}
}

// 入口 URL 上的 ?token= 必须落进 localStorage："页面能开、一发消息就报跨源"
// 的根因是前端把令牌放在 Authorization 头（自定义头→CORS 预检→网关不答→浏览器拒绝），
// 而本应用 auth_required:false 不会弹 TokenGate，localStorage 里一直是空的。
// 注入的脚本必须在模块脚本之前执行，否则首轮 bootstrap 就带着空令牌打过去了。
func TestEntryTokenInjectedBeforeModuleScript(t *testing.T) {
	useSPAFS(t, `<html><head><title>t</title></head><body>
<script type="module" src="./assets/app.js"></script></body></html>`)
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/ccweb/", nil))
	body := rec.Body.String()

	if !strings.Contains(body, tokenStorageKey) {
		t.Fatalf("缺少把令牌写入 localStorage 的脚本：%s", body)
	}
	if !strings.Contains(body, "location.search") {
		t.Fatalf("脚本应从入口 URL 读 token：%s", body)
	}
	// 顺序：注入的脚本必须在 type="module" 之前，否则首轮请求用空令牌。
	i := strings.Index(body, tokenStorageKey)
	j := strings.Index(body, `type="module"`)
	if i < 0 || j < 0 || i > j {
		t.Fatalf("令牌脚本必须早于模块脚本（token@%d, module@%d）：%s", i, j, body)
	}
}

// 产物里的 crossorigin（Vite 给 module script / stylesheet 注入）必须去掉。
// 它的语义是「按 CORS 取且不带凭据」，浏览器会以 credentials:omit 发请求——
// 子资源因此不带 Cookie，飞牛网关回 200 "invalid token"，<link> 解析失败，
// 兜底页报「静态资源加载失败」。文档是导航请求、带 Cookie，所以页面能开、
// 样式脚本全没，正是线上看到的形态。
func TestRewriteBaseStripsCrossOrigin(t *testing.T) {
	cases := []string{
		`<script type="module" crossorigin src="./assets/a.js"></script>`,
		`<link rel="stylesheet" crossorigin href="./assets/a.css">`,
		`<link rel="stylesheet" crossorigin="anonymous" href="./assets/a.css">`,
		`<script crossorigin='use-credentials' src="./assets/a.js"></script>`,
	}
	for _, in := range cases {
		got := string(rewriteBase([]byte("<html><head></head><body>"+in+"</body></html>"), "/app/ccweb"))
		if strings.Contains(strings.ToLower(got), "crossorigin") {
			t.Fatalf("crossorigin 未被去掉：%s", got)
		}
		// 残片检查：不能留下 =\"anonymous\" 这类尾巴。
		if strings.Contains(got, `="anonymous"`) || strings.Contains(got, `="use-credentials"`) {
			t.Fatalf("残留属性值：%s", got)
		}
		// 资源标签本身必须还在。
		if !strings.Contains(got, "/assets/a.") {
			t.Fatalf("资源引用被误删：%s", got)
		}
	}

	// 不该误伤 data-crossorigin 这类属性名的一部分。
	in := `<html><head></head><body><div data-crossorigin="x"></div></body></html>`
	if got := string(rewriteBase([]byte(in), "")); !strings.Contains(got, "data-crossorigin") {
		t.Fatalf("误删了 data-crossorigin：%s", got)
	}
}

// 入口 HTML 里的资源 URL 必须带随内容变化的版本参数。
//
// 资源文件名本身带内容哈希，但**入口 HTML 被下游缓存**时浏览器会照着旧 HTML 去
// 要旧资源：旧 HTML 里带 crossorigin（新后端已不发）、或引用已不存在的旧哈希。
// 版本参数把两者绑死——入口一变，它引用的地址跟着变，缓存层无法错配。
func TestAssetURLsCarryContentVersion(t *testing.T) {
	html := `<html><head></head><body>` +
		`<script type="module" crossorigin src="./assets/a.js"></script>` +
		`<link rel="stylesheet" crossorigin href="./assets/b.css">` +
		`<link rel="icon" href="./assets/c.svg" /></body></html>`
	got := string(rewriteBase([]byte(html), "/app/ccweb"))

	if !strings.Contains(got, `/app/ccweb/assets/a.js?v=`) {
		t.Fatalf("js 缺版本参数：%s", got)
	}
	if !strings.Contains(got, `/app/ccweb/assets/b.css?v=`) {
		t.Fatalf("css 缺版本参数：%s", got)
	}
	// 同一份 HTML 两次改写，版本必须一致（否则每次请求都换 URL，缓存全废）。
	if again := string(rewriteBase([]byte(html), "/app/ccweb")); again != got {
		t.Fatal("同一输入两次改写结果不同")
	}
	// 内容任何一处变化，版本都必须跟着变（这里改的是不参与 URL 的内联标记）。
	html2 := strings.Replace(html, "<body>", "<body data-x>", 1)
	if v2 := string(rewriteBase([]byte(html2), "/app/ccweb")); v2 == got {
		t.Fatal("内容变化后版本未变")
	}
}
