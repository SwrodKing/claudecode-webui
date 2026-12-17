package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// 真实的 stream_event 帧形状（与前端 lib/usage.test.ts 的夹具同源）。
func cliFrame(t *testing.T, typ, event string) json.RawMessage {
	t.Helper()
	if event == "" {
		return json.RawMessage(`{"type":"` + typ + `"}`)
	}
	return json.RawMessage(`{"type":"stream_event","event":` + event + `}`)
}

const (
	msgStart = `{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}`
	msgDelta = `{"type":"message_delta","usage":{"output_tokens":400}}`
	textDel  = `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}`
)

func TestObserveCLIFrameDecodeStatsPersist(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("s1", "/w"); err != nil {
		t.Fatal(err)
	}
	base := time.Unix(1_700_000_000, 0)

	// 第一轮：start → 1s 后首 token → 再 2s 后 message_delta，400 输出。
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgStart), base)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", textDel), base.Add(1*time.Second))
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgDelta), base.Add(3*time.Second))
	// **量到样本就落盘**（不等 result）：回合进行中刷新页面，转录里已经有
	// session_stats，底栏速度才不会消失。
	rec, _ := store.Get("s1")
	if rec.SessionStats == nil || rec.SessionStats.DecodeMs != 2_000 || rec.SessionStats.DecodeTokens != 400 {
		t.Fatalf("message_delta 后应立即落盘 2000/400，得到 %+v", rec.SessionStats)
	}
	// result 收尾不能把同一批再算一遍。
	srv.ObserveCLIFrame("s1", "result", cliFrame(t, "result", ""), base.Add(4*time.Second))
	rec, _ = store.Get("s1")
	if rec.SessionStats.DecodeMs != 2_000 || rec.SessionStats.DecodeTokens != 400 {
		t.Fatalf("result 后 SessionStats = %+v, want 2000/400", rec.SessionStats)
	}

	// 第二轮累计上去：start → 1s 首 token → 再 1s message_delta，100 输出。
	base2 := base.Add(10 * time.Second)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgStart), base2)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", textDel), base2.Add(1*time.Second))
	srv.ObserveCLIFrame(
		"s1",
		"stream_event",
		cliFrame(t, "stream_event", `{"type":"message_delta","usage":{"output_tokens":100}}`),
		base2.Add(2*time.Second),
	)
	srv.FlushDecodeStats("s1")
	rec, _ = store.Get("s1")
	if rec.SessionStats.DecodeMs != 3_000 || rec.SessionStats.DecodeTokens != 500 {
		t.Fatalf("跨轮累计 = %+v, want 3000/500", rec.SessionStats)
	}
}

// 中转没转发 thinking_delta：output 里含思考 token，第一个正文增量落在思考结束之后，
// 拿它当起点会虚高；退回 message_start（与前端 `requestFirstKind` 同一条规则）。
func TestObserveCLIFrameMissedThinkingFallsBackToStart(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	_ = store.Touch("s1", "/w")
	base := time.Unix(1_700_000_000, 0)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgStart), base)
	// 第一条增量直接是正文（4s 后），但 usage 里有 700 思考 token。
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", textDel), base.Add(4*time.Second))
	srv.ObserveCLIFrame(
		"s1",
		"stream_event",
		cliFrame(t, "stream_event", `{"type":"message_delta","usage":{"output_tokens":800,"output_tokens_details":{"thinking_tokens":700}}}`),
		base.Add(4500*time.Millisecond),
	)
	srv.FlushDecodeStats("s1")
	rec, _ := store.Get("s1")
	// 从 start 算 4.5s（不是从正文增量算 0.5s）。
	if rec.SessionStats == nil || rec.SessionStats.DecodeMs != 4_500 || rec.SessionStats.DecodeTokens != 800 {
		t.Fatalf("SessionStats = %+v, want 4500/800", rec.SessionStats)
	}
}

// 上游把整段回复合并下发：算出来超过上限的样本不记（宁可不显示也不编）。
func TestObserveCLIFrameMergedResponseIgnored(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	_ = store.Touch("s1", "/w")
	base := time.Unix(1_700_000_000, 0)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgStart), base)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", textDel), base.Add(1*time.Second))
	// 10ms 内 400 token → 40000 tok/s，超过上限。
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgDelta), base.Add(1*time.Second+10*time.Millisecond))
	srv.FlushDecodeStats("s1")
	rec, _ := store.Get("s1")
	if rec.SessionStats != nil {
		t.Fatalf("假样本不应落盘: %+v", rec.SessionStats)
	}
}

// 同一次请求连发多条 message_delta（output 是累计值）：替换贡献，不重复累加。
func TestObserveCLIFrameMultipleDeltasReplace(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	_ = store.Touch("s1", "/w")
	base := time.Unix(1_700_000_000, 0)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", msgStart), base)
	srv.ObserveCLIFrame("s1", "stream_event", cliFrame(t, "stream_event", textDel), base.Add(1*time.Second))
	srv.ObserveCLIFrame(
		"s1",
		"stream_event",
		cliFrame(t, "stream_event", `{"type":"message_delta","usage":{"output_tokens":50}}`),
		base.Add(2*time.Second),
	)
	// 第一条 delta 已经落盘（1000ms / 50）。
	if rec, _ := store.Get("s1"); rec.SessionStats == nil || rec.SessionStats.DecodeMs != 1_000 || rec.SessionStats.DecodeTokens != 50 {
		t.Fatalf("第一条 delta 后 SessionStats = %+v, want 1000/50", rec.SessionStats)
	}
	srv.ObserveCLIFrame(
		"s1",
		"stream_event",
		cliFrame(t, "stream_event", `{"type":"message_delta","usage":{"output_tokens":100}}`),
		base.Add(3*time.Second),
	)
	srv.FlushDecodeStats("s1")
	rec, _ := store.Get("s1")
	if rec.SessionStats == nil || rec.SessionStats.DecodeMs != 2_000 || rec.SessionStats.DecodeTokens != 100 {
		t.Fatalf("多条 delta 替换后 SessionStats = %+v, want 2000/100", rec.SessionStats)
	}
}

// 子代理的帧跑在同一进程里（parent_tool_use_id 非空），不能算进主会话速度。
func TestObserveCLIFrameIgnoresSubagent(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	_ = store.Touch("s1", "/w")
	base := time.Unix(1_700_000_000, 0)
	parent := `"parent_tool_use_id":"toolu_sub"`
	srv.ObserveCLIFrame("s1", "stream_event", json.RawMessage(`{"type":"stream_event",`+parent+`,"event":`+msgStart+`}`), base)
	srv.ObserveCLIFrame("s1", "stream_event", json.RawMessage(`{"type":"stream_event",`+parent+`,"event":`+textDel+`}`), base.Add(1*time.Second))
	srv.ObserveCLIFrame("s1", "stream_event", json.RawMessage(`{"type":"stream_event",`+parent+`,"event":`+msgDelta+`}`), base.Add(3*time.Second))
	srv.FlushDecodeStats("s1")
	rec, _ := store.Get("s1")
	if rec.SessionStats != nil {
		t.Fatalf("子代理帧不应计入: %+v", rec.SessionStats)
	}
}

// 转录响应要把 host 侧 decode 统计带出去（前端打开对话时据此还原底栏速度），
// 对话列表条目也带上同一份。
func TestTranscriptAndListCarrySessionStats(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, srv.d.HistoryDir, id, srv.d.ProjectsRoot)
	if err := store.Touch(id, srv.d.ProjectsRoot); err != nil {
		t.Fatal(err)
	}
	if err := store.AddSessionDecode(id, 3_000, 600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/history/transcript?id="+id, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("transcript code = %d: %s", rec.Code, rec.Body.String())
	}
	var transcript struct {
		SessionStats *struct {
			DecodeMs     int64 `json:"decode_ms"`
			DecodeTokens int64 `json:"decode_tokens"`
		} `json:"session_stats"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &transcript); err != nil {
		t.Fatal(err)
	}
	if transcript.SessionStats == nil || transcript.SessionStats.DecodeMs != 3_000 || transcript.SessionStats.DecodeTokens != 600 {
		t.Fatalf("transcript.session_stats = %+v", transcript.SessionStats)
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("list code = %d: %s", rec.Code, rec.Body.String())
	}
	var list struct {
		Conversations []struct {
			ID           string `json:"id"`
			SessionStats *struct {
				DecodeMs     int64 `json:"decode_ms"`
				DecodeTokens int64 `json:"decode_tokens"`
			} `json:"session_stats"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	for _, c := range list.Conversations {
		if c.ID != id {
			continue
		}
		if c.SessionStats == nil || c.SessionStats.DecodeMs != 3_000 || c.SessionStats.DecodeTokens != 600 {
			t.Fatalf("list session_stats = %+v", c.SessionStats)
		}
		return
	}
	t.Fatalf("列表里找不到 %s", id)
}
