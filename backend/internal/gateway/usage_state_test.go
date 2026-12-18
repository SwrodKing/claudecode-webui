package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"ccweb/backend/internal/history"
)

func usageStreamFrame(ev string, parent string) json.RawMessage {
	if parent == "" {
		return json.RawMessage(`{"type":"stream_event","parent_tool_use_id":null,"event":` + ev + `}`)
	}
	return json.RawMessage(`{"type":"stream_event","parent_tool_use_id":"` + parent + `","event":` + ev + `}`)
}

func TestUsageProjectionSettlesAtMessageStop(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("s1", "/w"); err != nil {
		t.Fatal(err)
	}
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	// start 是按字符数/图片 base64 估出来的假 input；delta 才是真实值。
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"msg-1","usage":{"input_tokens":800000,"output_tokens":0}}}`, ""), time.Unix(100, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"input_tokens":2247,"cache_read_input_tokens":339584,"cache_creation_input_tokens":0,"output_tokens":6518}}`, ""), time.Unix(101, 0))
	// 还没到 message_stop：中间帧不能进投影、不能推。
	if evs := rec.take(); len(evs) != 0 {
		t.Fatalf("message_stop 前不该推进用量投影，得到 %+v", evs)
	}
	if got, _ := store.Get("s1"); len(got.Usage) != 0 {
		t.Fatalf("message_stop 前不该落盘: %s", got.Usage)
	}

	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(102, 0))
	evs := rec.take()
	if len(evs) != 1 || evs[0].Kind != "conversation.usage" {
		t.Fatalf("应在 message_stop 推 1 条 conversation.usage，得到 %+v", evs)
	}
	var payload struct {
		ID    string             `json:"id"`
		Usage history.UsageState `json:"usage"`
	}
	if err := json.Unmarshal(evs[0].Data, &payload); err != nil {
		t.Fatal(err)
	}
	u := payload.Usage
	if payload.ID != "s1" || u.ContextTokens != 341831 || u.InputTokens != 2247 ||
		u.CacheReadTokens != 339584 || u.SessionInputTokens != 341831 || u.SessionOutputTokens != 6518 {
		t.Fatalf("结算投影不对: %+v", payload)
	}
	if u.CacheHitRate == nil || *u.CacheHitRate <= 0.99 || *u.CacheHitRate >= 1 {
		t.Fatalf("cacheHitRate = %v", u.CacheHitRate)
	}
	rec1, _ := store.Get("s1")
	var saved history.UsageState
	if err := json.Unmarshal(rec1.Usage, &saved); err != nil {
		t.Fatalf("落盘的 usage 解析失败: %s (%v)", rec1.Usage, err)
	}
	if saved.ContextTokens != 341831 || saved.SessionInputTokens != 341831 {
		t.Fatalf("落盘投影 = %+v", saved)
	}

	// 第二次请求：start 的估算值同样不能进上下文/累计。
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"msg-2","usage":{"input_tokens":800000,"output_tokens":0}}}`, ""), time.Unix(110, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"input_tokens":4913,"cache_read_input_tokens":346348,"cache_creation_input_tokens":0,"output_tokens":2113}}`, ""), time.Unix(111, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(112, 0))
	rec2, _ := store.Get("s1")
	if err := json.Unmarshal(rec2.Usage, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ContextTokens != 351261 || saved.SessionInputTokens != 693092 || saved.SessionOutputTokens != 8631 {
		t.Fatalf("第二次结算后 = %+v", saved)
	}
}

func TestUsageProjectionOfficialShapeMergesStartAndDelta(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("s1", "/w"); err != nil {
		t.Fatal(err)
	}
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"msg-o","usage":{"input_tokens":100,"cache_creation_input_tokens":50,"cache_read_input_tokens":900,"output_tokens":1}}}`, ""), time.Unix(100, 0))
	// 官方形状：delta 只带 output_tokens，不能把 start 的输入侧冲掉。
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"output_tokens":50}}`, ""), time.Unix(101, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(102, 0))

	rec, _ := store.Get("s1")
	var saved history.UsageState
	if err := json.Unmarshal(rec.Usage, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ContextTokens != 1050 || saved.InputTokens != 100 || saved.CacheCreationTokens != 50 ||
		saved.CacheReadTokens != 900 || saved.SessionInputTokens != 1050 || saved.SessionOutputTokens != 50 {
		t.Fatalf("官方形状合并 = %+v", saved)
	}
}

func TestUsageProjectionIgnoresSubagentFrames(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"sub-1","usage":{"input_tokens":999,"output_tokens":0}}}`, "toolu_sub"), time.Unix(100, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"input_tokens":1000,"output_tokens":10}}`, "toolu_sub"), time.Unix(101, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, "toolu_sub"), time.Unix(102, 0))
	if evs := rec.take(); len(evs) != 0 {
		t.Fatalf("子代理帧不该推进主会话用量: %+v", evs)
	}
}

func TestUsageProjectionCompactAndResultWindow(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("s1", "/w"); err != nil {
		t.Fatal(err)
	}
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":100,"cache_read_input_tokens":900,"output_tokens":0}}}`, ""), time.Unix(100, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(101, 0))

	srv.ObserveCLIFrame("s1", "system", json.RawMessage(
		`{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":9000,"post_tokens":2500}}`), time.Unix(102, 0))
	rec, _ := store.Get("s1")
	var saved history.UsageState
	if err := json.Unmarshal(rec.Usage, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ContextTokens != 2500 || saved.CacheReadTokens != 0 || saved.CacheHitRate != nil || saved.SessionInputTokens != 1000 {
		t.Fatalf("compact 后 = %+v", saved)
	}

	srv.ObserveCLIFrame("s1", "result", json.RawMessage(
		`{"type":"result","subtype":"success","modelUsage":{"m":{"contextWindow":1000000}}}`), time.Unix(103, 0))
	rec, _ = store.Get("s1")
	if err := json.Unmarshal(rec.Usage, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ContextWindow != 1_000_000 || saved.ContextTokens != 2500 {
		t.Fatalf("result 窗口后 = %+v", saved)
	}
}

func TestUsageProjectionSeedsFromTranscriptAndDedupes(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("11111111-2222-4333-8444-555555555555", "/w"); err != nil {
		t.Fatal(err)
	}
	writeTranscriptLines(t, srv.d.HistoryDir, "11111111-2222-4333-8444-555555555555",
		`{"type":"user","message":{"role":"user","content":"hi"}}`,
		`{"type":"assistant","message":{"id":"msg-old","role":"assistant","content":[{"type":"text","text":"old"}],"usage":{"input_tokens":440,"cache_read_input_tokens":337536,"output_tokens":1656}}}`,
	)
	// 实时流先跑一条老消息（已在转录里，预热时应被 seen 挡住）。
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"msg-old","usage":{"input_tokens":440,"cache_read_input_tokens":337536,"output_tokens":0}}}`, ""), time.Unix(100, 0))
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"output_tokens":1656}}`, ""), time.Unix(101, 0))
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(102, 0))
	rec, _ := store.Get("11111111-2222-4333-8444-555555555555")
	if len(rec.Usage) != 0 {
		t.Fatalf("已落进转录的请求不该被实时帧重复计入: %s", rec.Usage)
	}

	// 新请求：在转录总量上继续累计。
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"msg-new","usage":{"input_tokens":800000,"output_tokens":0}}}`, ""), time.Unix(110, 0))
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"input_tokens":2247,"cache_read_input_tokens":339584,"output_tokens":6518}}`, ""), time.Unix(111, 0))
	srv.ObserveCLIFrame("11111111-2222-4333-8444-555555555555", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(112, 0))
	rec, _ = store.Get("11111111-2222-4333-8444-555555555555")
	var saved history.UsageState
	if err := json.Unmarshal(rec.Usage, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.ContextTokens != 341831 || saved.SessionInputTokens != 337976+341831 || saved.SessionOutputTokens != 1656+6518 {
		t.Fatalf("预热 + 新请求 = %+v", saved)
	}
}

func TestUsageProjectionExposedInConversationListWithDecode(t *testing.T) {
	srv, _ := newTestServer(t, "")
	store := withConversationStore(t, srv)
	if err := store.Touch("s1", "/w"); err != nil {
		t.Fatal(err)
	}
	if err := store.Rename("s1", "对话"); err != nil {
		t.Fatal(err)
	}
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":800000,"output_tokens":0}}}`, ""), time.Unix(100, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(
		`{"type":"message_delta","usage":{"input_tokens":2247,"cache_read_input_tokens":339584,"output_tokens":6518}}`, ""), time.Unix(101, 0))
	srv.ObserveCLIFrame("s1", "stream_event", usageStreamFrame(`{"type":"message_stop"}`, ""), time.Unix(102, 0))
	if err := store.AddSessionDecode("s1", 3_000, 600); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/conversations = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID    string             `json:"id"`
			Usage history.UsageState `json:"usage"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, c := range body.Conversations {
		if c.ID != "s1" {
			continue
		}
		if c.Usage.ContextTokens != 341831 || c.Usage.SessionInputTokens != 341831 ||
			c.Usage.DecodeMs != 3000 || c.Usage.DecodeTokens != 600 {
			t.Fatalf("列表里的用量投影 = %+v", c.Usage)
		}
		return
	}
	t.Fatal("列表里找不到 s1")
}
