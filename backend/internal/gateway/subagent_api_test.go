package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/history"
)

func TestSessionTaskValidatesInput(t *testing.T) {
	srv, _ := newTestServer(t, "secret")

	cases := []struct {
		name string
		body string
		want int
	}{
		{"bad json", "{", http.StatusBadRequest},
		{"missing id", `{"action":"stop","task_id":"t1"}`, http.StatusBadRequest},
		{"unknown action", `{"id":"sess-1","action":"nuke"}`, http.StatusBadRequest},
		{"missing task id", `{"id":"sess-1","action":"stop"}`, http.StatusBadRequest},
		// 会话进程已被回收：没有可控制的任务，让前端去重连。
		{"session not running", `{"id":"sess-404","action":"stop","task_id":"t1"}`, http.StatusConflict},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, authedRequest(http.MethodPost, "/api/session/task", c.body))
		if rec.Code != c.want {
			t.Fatalf("%s: code = %d, want %d (%s)", c.name, rec.Code, c.want, rec.Body.String())
		}
	}
}

func TestSubagentTranscriptRoute(t *testing.T) {
	srv, _ := newTestServer(t, "secret")

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/subagent?id=x", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 agent 应 400，得到 %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/subagent?id=11111111-2222-4333-8444-555555555555&agent=abc", ""))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("没有转录应 404，得到 %d", rec.Code)
	}
}

func TestSubagentRoutesNeedAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	for _, tc := range []struct{ method, target string }{
		{http.MethodGet, "/api/history/subagent?id=a&agent=b"},
		{http.MethodGet, "/api/history/subagent-usage?id=a"},
		{http.MethodPost, "/api/session/task"},
	} {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(tc.method, tc.target, strings.NewReader(`{}`)))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s: code = %d, want 401", tc.method, tc.target, rec.Code)
		}
	}
}

// 运行中的 forked skill 子代理在磁盘上没有 tool_use_id（meta.json 不带），
// 中途刷新时前端只能靠会话的实时任务表把它挂回 Skill 卡片；两个接口都要带上。
func TestTranscriptAndUsageIncludeLiveForkedSkillTask(t *testing.T) {
	srv, mgr := newTestServer(t, "secret")
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscriptLines(t, srv.d.HistoryDir, id,
		`{"type":"assistant","timestamp":"2026-03-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"call_skill","name":"Skill","input":{"skill":"code-review"}}]}}`,
	)
	live := startLiveSession(t, id)
	defer live.sess.Close()
	mgr.sessions = map[string]*session.Session{id: live.sess}
	live.send(t, `{"type":"system","subtype":"task_started","task_id":"a386","tool_use_id":"call_skill","description":"/code-review","subagent_type":"general-purpose","task_type":"local_agent","is_backgrounded":false,"ambient":true}`)

	deadline := time.Now().Add(2 * time.Second)
	for {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/transcript?id="+id, ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("transcript: %d %s", rec.Code, rec.Body.String())
		}
		var tr history.Transcript
		if err := json.Unmarshal(rec.Body.Bytes(), &tr); err != nil {
			t.Fatal(err)
		}
		if len(tr.Subagents) == 1 && tr.Subagents[0].ToolUseID == "call_skill" {
			got := tr.Subagents[0]
			if got.AgentID != "a386" || got.Description != "/code-review" || got.Status != "running" || got.Finished || !got.AgentCall {
				t.Fatalf("live 子代理状态没补对: %+v", got)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("等不到实时任务补进 subagents: %+v", tr.Subagents)
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 轻量用量入口也要带上同一份身份（定时补刷靠它）。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/subagent-usage?id="+id, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("usage: %d %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Subagents []history.SubagentState `json:"subagents"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Subagents) != 1 || body.Subagents[0].ToolUseID != "call_skill" ||
		body.Subagents[0].Description != "/code-review" || body.Subagents[0].Status != "running" {
		t.Fatalf("usage 里缺实时身份: %+v", body.Subagents)
	}
}

// 累计消耗的轻量入口：转录还没落盘时回空数组（刚建的空对话，不是错误）。
func TestSubagentUsageRoute(t *testing.T) {
	srv, _ := newTestServer(t, "secret")

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/subagent-usage", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 id 应 400，得到 %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, authedRequest(http.MethodGet, "/api/history/subagent-usage?id=11111111-2222-4333-8444-555555555555", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("没有转录应回空数组，得到 %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"subagents":[]`) {
		t.Fatalf("body = %s", rec.Body.String())
	}
}
