package gateway

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"ccweb/backend/internal/bot"
)

func streamEventFrame(ev string) json.RawMessage {
	return json.RawMessage(`{"type":"stream_event","parent_tool_use_id":null,"event":` + ev + `}`)
}

func assistantFrame(content string) json.RawMessage {
	return json.RawMessage(`{"type":"assistant","parent_tool_use_id":null,"message":{"model":"m","content":` + content + `}}`)
}

// 流式增量与完整 assistant 帧按「同一条消息」合并：完整帧到达时校正并收尾，
// 不会把同一段话拼两遍；一轮里多条 assistant 消息按转录口径用空行分隔。
func TestBotStreamTrackerAccumulatesAndFinalizes(t *testing.T) {
	var tr botStreamTracker
	if snap, ok := tr.observe("stream_event", streamEventFrame(`{"type":"message_start"}`)); !ok || snap != "" {
		t.Fatalf("message_start 不该产出正文: %q %v", snap, ok)
	}
	if snap, ok := tr.observe("stream_event", streamEventFrame(`{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"想"}}`)); ok {
		t.Fatalf("thinking_delta 不该进正文: %q", snap)
	}
	if snap, ok := tr.observe("stream_event", streamEventFrame(`{"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}`)); !ok || snap != "你好" {
		t.Fatalf("第一段增量 = %q %v", snap, ok)
	}
	if snap, ok := tr.observe("stream_event", streamEventFrame(`{"type":"content_block_delta","delta":{"type":"text_delta","text":"，世界"}}`)); !ok || snap != "你好，世界" {
		t.Fatalf("拼接增量 = %q %v", snap, ok)
	}
	// 完整帧是权威版本：校正成完整文本，且只落一次块。
	if snap, ok := tr.observe("assistant", assistantFrame(`[{"type":"text","text":"你好，世界！"}]`)); !ok || snap != "你好，世界！" {
		t.Fatalf("完整帧收尾 = %q %v", snap, ok)
	}
	// 第二条 assistant 消息：与第一条之间空行分隔。
	tr.observe("stream_event", streamEventFrame(`{"type":"message_start"}`))
	if snap, ok := tr.observe("stream_event", streamEventFrame(`{"type":"content_block_delta","delta":{"type":"text_delta","text":"结论"}}`)); !ok || snap != "你好，世界！\n\n结论" {
		t.Fatalf("第二条消息 = %q %v", snap, ok)
	}
	if snap, ok := tr.observe("assistant", assistantFrame(`[{"type":"text","text":"结论"}]`)); !ok || snap != "你好，世界！\n\n结论" {
		t.Fatalf("第二条消息收尾 = %q %v", snap, ok)
	}
}

// 子代理帧、合成空回复、本地命令回执都不进回答卡片。
func TestBotStreamTrackerIgnoresNonAnswerFrames(t *testing.T) {
	var tr botStreamTracker
	subDelta := json.RawMessage(`{"type":"stream_event","parent_tool_use_id":"toolu_sub","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"子代理"}}}`)
	if snap, ok := tr.observe("stream_event", subDelta); ok || snap != "" {
		t.Fatalf("子代理增量不该进正文: %q %v", snap, ok)
	}
	subAssistant := json.RawMessage(`{"type":"assistant","parent_tool_use_id":"toolu_sub","message":{"model":"m","content":[{"type":"text","text":"子代理"}]}}`)
	if snap, ok := tr.observe("assistant", subAssistant); ok || snap != "" {
		t.Fatalf("子代理完整帧不该进正文: %q %v", snap, ok)
	}
	synthetic := json.RawMessage(`{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}`)
	if snap, ok := tr.observe("assistant", synthetic); ok || snap != "" {
		t.Fatalf("合成空回复不该进正文: %q %v", snap, ok)
	}
	localCmd := json.RawMessage(`{"type":"assistant","local_command_source":"<local-command-stdout>x</local-command-stdout>","message":{"model":"<synthetic>","content":[{"type":"text","text":"x"}]}}`)
	if snap, ok := tr.observe("assistant", localCmd); ok || snap != "" {
		t.Fatalf("本地命令回执不该进正文: %q %v", snap, ok)
	}
}

// 没有 stream_event 时（或中转吞了增量）靠完整 assistant 帧兜底；多 text 块按
// history.extractText 同一口径用空格连接。
func TestBotStreamTrackerAssistantFallback(t *testing.T) {
	var tr botStreamTracker
	if snap, ok := tr.observe("assistant", assistantFrame(`[{"type":"thinking","thinking":"想"},{"type":"text","text":"第一块"},{"type":"text","text":"第二块"}]`)); !ok || snap != "第一块 第二块" {
		t.Fatalf("完整帧兜底 = %q %v", snap, ok)
	}
	var strTracker botStreamTracker
	if snap, ok := strTracker.observe("assistant", assistantFrame(`"直接字符串"`)); !ok || snap != "直接字符串" {
		t.Fatalf("字符串 content = %q %v", snap, ok)
	}
}

// ObserveBotStream：没有待回复的飞书聊天时不建条目；result 帧清掉累计。
func TestObserveBotStreamLifecycle(t *testing.T) {
	bs, err := bot.Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	sup := bot.NewSupervisor(bs, nil, "", nil)
	srv := &Server{d: Deps{BotsSupervisor: sup}}

	// 没有任何待回复记录：WantsStream=false，不该建 tracker。
	srv.ObserveBotStream("s1", "stream_event", streamEventFrame(`{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}`))
	srv.botStreamMu.Lock()
	n := len(srv.botStreams)
	srv.botStreamMu.Unlock()
	if n != 0 {
		t.Fatalf("没有待回复会话不该建流式累计，实际 %d 条", n)
	}

	// 模拟已有累计，result 帧必须把它清掉（下一轮从零开始）。
	srv.botStreamMu.Lock()
	srv.botStreams = map[string]*botStreamTracker{"s1": {blocks: []string{"旧答案"}}}
	srv.botStreamMu.Unlock()
	srv.ObserveBotStream("s1", "result", json.RawMessage(`{"type":"result"}`))
	srv.botStreamMu.Lock()
	_, still := srv.botStreams["s1"]
	srv.botStreamMu.Unlock()
	if still {
		t.Fatal("result 之后应当清掉本轮流式累计")
	}
}
