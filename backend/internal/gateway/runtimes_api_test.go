package gateway

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ccweb/backend/internal/runtimebin"
)

// 未装配运行时管理时，四条路由都要 503（不能 panic，也不能 200 一个空对象）。
func TestRuntimesRoutesWhenUnset(t *testing.T) {
	s := &Server{d: Deps{}}
	cases := []struct{ method, path string }{
		{"GET", "/api/runtimes"},
		{"POST", "/api/runtimes/install"},
		{"POST", "/api/runtimes/cancel"},
		{"DELETE", "/api/runtimes"},
	}
	for _, c := range cases {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(c.method, c.path, nil)
		switch {
		case c.method == "GET":
			s.handleRuntimesStatus(w, r)
		case c.method == "POST" && c.path == "/api/runtimes/install":
			s.handleRuntimesInstall(w, r)
		case c.method == "POST":
			s.handleRuntimesCancel(w, r)
		default:
			s.handleRuntimesRemove(w, r)
		}
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s 应为 503，得到 %d", c.method, c.path, w.Code)
		}
	}
}

// 摘要不符要报 502 并说清「换源重试」，不要糊成 500 内部错误——
// 那是用户能自己解决的一类问题（镜像被换包）。
func TestWriteRuntimesErrorChecksum(t *testing.T) {
	w := httptest.NewRecorder()
	writeRuntimesError(w, runtimebin.ErrChecksum)
	if w.Code != http.StatusBadGateway {
		t.Fatalf("摘要不符应为 502，得到 %d", w.Code)
	}
	body := w.Body.String()
	if !strContains(body, "摘要") || !strContains(body, "换一个源") {
		t.Fatalf("错误信息要说清原因与下一步: %s", body)
	}
}

func TestWriteRuntimesErrorBusy(t *testing.T) {
	w := httptest.NewRecorder()
	writeRuntimesError(w, runtimebin.ErrBusy)
	if w.Code != http.StatusConflict {
		t.Fatalf("已有任务应为 409，得到 %d", w.Code)
	}
}

func TestWriteRuntimesErrorUnsupported(t *testing.T) {
	w := httptest.NewRecorder()
	writeRuntimesError(w, runtimebin.ErrUnsupported)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("平台不支持应为 400，得到 %d", w.Code)
	}
	// 未知错误走 500，且原样带上原因（排障要靠它）。
	w2 := httptest.NewRecorder()
	writeRuntimesError(w2, errors.New("磁盘满了"))
	if w2.Code != http.StatusInternalServerError || !strContains(w2.Body.String(), "磁盘满了") {
		t.Fatalf("未知错误应原样透出: %d %s", w2.Code, w2.Body.String())
	}
}

func strContains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	})()
}

// fakeRuntimes 记录被调用的目标，用来钉住「按步骤装 / 按步骤删」的语义。
type fakeRuntimes struct {
	installed []string
	cancelled []string
	removed   []string
}

func (f *fakeRuntimes) Status() runtimebin.Status { return runtimebin.Status{} }
func (f *fakeRuntimes) StartInstall(target string) error {
	f.installed = append(f.installed, target)
	return nil
}
func (f *fakeRuntimes) Cancel(target string) error {
	f.cancelled = append(f.cancelled, target)
	return nil
}
func (f *fakeRuntimes) Remove(target string) error    { f.removed = append(f.removed, target); return nil }
func (f *fakeRuntimes) PruneStale() ([]string, error) { return nil, nil }
func (f *fakeRuntimes) VenvInstalled() bool           { return false }

// 安装接口要按 body 的 target 分派：不解析 body 就会静默装错（或装全）。
func TestRuntimesInstallTarget(t *testing.T) {
	f := &fakeRuntimes{}
	s := &Server{d: Deps{Runtimes: f}}
	for _, target := range []string{"node", "python", "libs"} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/api/runtimes/install", strings.NewReader(`{"target":"`+target+`"}`))
		s.handleRuntimesInstall(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("%s 应为 200，得到 %d：%s", target, w.Code, w.Body.String())
		}
	}
	if len(f.installed) != 3 || f.installed[0] != "node" || f.installed[1] != "python" || f.installed[2] != "libs" {
		t.Fatalf("target 应逐个透传，得到 %v", f.installed)
	}
}

// 不带 body 的删除 = 全删，且先删库再删解释器与 node（与安装顺序相反）。
func TestRuntimesRemoveAllOrder(t *testing.T) {
	f := &fakeRuntimes{}
	s := &Server{d: Deps{Runtimes: f}}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("DELETE", "/api/runtimes", nil)
	s.handleRuntimesRemove(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("应为 200，得到 %d：%s", w.Code, w.Body.String())
	}
	want := []string{"libs", "python", "node"}
	if len(f.removed) != len(want) {
		t.Fatalf("全删应逐项调用，得到 %v", f.removed)
	}
	for i := range want {
		if f.removed[i] != want[i] {
			t.Fatalf("顺序应为 %v，得到 %v", want, f.removed)
		}
	}
}

// 带 target 的删除只删那一项。
func TestRuntimesRemoveOne(t *testing.T) {
	f := &fakeRuntimes{}
	s := &Server{d: Deps{Runtimes: f}}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("DELETE", "/api/runtimes", strings.NewReader(`{"target":"libs"}`))
	s.handleRuntimesRemove(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("应为 200，得到 %d：%s", w.Code, w.Body.String())
	}
	if len(f.removed) != 1 || f.removed[0] != "libs" {
		t.Fatalf("只该删 libs，得到 %v", f.removed)
	}
}

// 请求体坏掉要说 400，不能静默按「全装 / 全删」处理。
func TestRuntimesBadBody(t *testing.T) {
	f := &fakeRuntimes{}
	s := &Server{d: Deps{Runtimes: f}}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/api/runtimes/install", strings.NewReader(`{"target":`))
	s.handleRuntimesInstall(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("坏请求体应为 400，得到 %d", w.Code)
	}
	if len(f.installed) != 0 {
		t.Fatalf("坏请求体不该触发安装，得到 %v", f.installed)
	}
}
