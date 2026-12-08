package gateway

import (
	"errors"
	"net/http"
	"net/http/httptest"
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
