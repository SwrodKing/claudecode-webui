package gateway

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
)

func writePresentFilesTranscript(t *testing.T, dir, id string, rows []map[string]any) {
	t.Helper()
	projectDir := filepath.Join(dir, "-w-proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, row := range rows {
		raw, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(projectDir, id+".jsonl"), []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveBotDeliveriesFromPresentFiles(t *testing.T) {
	f := newBotServer(t)
	convID := "11111111-2222-4333-8444-555555555555"
	if err := f.conv.Ensure(conversation.Record{ID: convID, Cwd: f.root}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "报告.pdf"), []byte("%PDF-1.4 report"), 0o644); err != nil {
		t.Fatal(err)
	}
	png := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 'x'}
	absImg := filepath.Join(t.TempDir(), "图.png")
	if err := os.WriteFile(absImg, png, 0o644); err != nil {
		t.Fatal(err)
	}
	// 稀疏大文件：只测 Stat 大小拦截，不真的分配 30MB。
	big := filepath.Join(f.root, "超大.zip")
	if err := os.WriteFile(big, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(big, botOutboundFileMaxBytes+1); err != nil {
		t.Fatal(err)
	}
	writePresentFilesTranscript(t, f.srv.d.HistoryDir, convID, []map[string]any{
		{"type": "user", "message": map[string]any{"role": "user", "content": "做个报告"}},
		{"type": "assistant", "message": map[string]any{"role": "assistant", "content": []map[string]any{
			{"type": "tool_use", "id": "t1", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{
					{"path": "报告.pdf", "description": "报告"},
					{"path": absImg},
					{"path": "报告.pdf"}, // 重复声明
					{"path": "不存在.txt"},
					{"path": "超大.zip"},
				},
			}},
			{"type": "tool_use", "id": "t2", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{{"path": "失败.pdf"}},
			}},
		}}},
		{"type": "user", "message": map[string]any{"role": "user", "content": []map[string]any{
			{"type": "tool_result", "tool_use_id": "t1", "content": "ok"},
			{"type": "tool_result", "tool_use_id": "t2", "content": "文件不存在", "is_error": true},
		}}},
	})
	media, notes := f.srv.resolveBotDeliveries(convID, convID, 0)
	if len(media) != 2 {
		t.Fatalf("media = %+v，应为 2 个", media)
	}
	if media[0].Name != "报告.pdf" || media[0].MediaType != "application/pdf" || media[0].Kind != "file" ||
		string(media[0].Data) != "%PDF-1.4 report" {
		t.Fatalf("PDF = %+v", media[0])
	}
	if media[1].Name != "图.png" || media[1].MediaType != "image/png" || media[1].Kind != "image" ||
		string(media[1].Data) != string(png) {
		t.Fatalf("图片 = %+v", media[1])
	}
	joined := strings.Join(notes, "\n")
	if !strings.Contains(joined, "超大.zip") || !strings.Contains(joined, "超过 30 MB") {
		t.Fatalf("超大文件提示缺失: %v", notes)
	}
	if !strings.Contains(joined, "不存在.txt") || !strings.Contains(joined, "文件不存在") {
		t.Fatalf("缺失文件提示 = %v", notes)
	}
	if strings.Contains(joined, "失败.pdf") {
		t.Fatalf("失败的 present_files 不应进入交付文件或提示: %v", notes)
	}
	// 游标之后（没有新声明）：什么也不返回。
	media, notes = f.srv.resolveBotDeliveries(convID, convID, 3)
	if len(media) != 0 || len(notes) != 0 {
		t.Fatalf("游标后 media=%+v notes=%v", media, notes)
	}
}

func TestDeliverBotChatSetsGroupHistoryEnvForFirstSpawn(t *testing.T) {
	f := newBotServer(t)
	b, err := f.srv.d.Bots.Add(bot.Bot{
		ID: "b1", Platform: bot.PlatformLark, Label: "飞书", AppID: "a", Secret: "s", Enabled: true,
		Defaults: bot.BotDefaults{Workspace: f.root},
	})
	if err != nil {
		t.Fatal(err)
	}
	// 首次消息：绑定尚未建立，spawn 前仍要把群记录 key 作为一次性 env 交出去。
	res, err := f.srv.DeliverBotChat(context.Background(), bot.DeliverRequest{
		BotID: b.ID, ChatID: "oc_group", Kind: "group", Workspace: f.root, Text: "hi",
	})
	if err != nil {
		t.Fatal(err)
	}
	env := f.mgr.sessionEnv[res.SessionID]
	want := "CCWEB_GROUP_HISTORY_KEY=" + bot.GroupHistoryKeyFor(b, "oc_group")
	if len(env) != 1 || env[0] != want {
		t.Fatalf("sessionEnv = %v, want [%s]", env, want)
	}
	// 单聊不注入。
	res2, err := f.srv.DeliverBotChat(context.Background(), bot.DeliverRequest{
		BotID: b.ID, ChatID: "oc_dm", Kind: "single", Workspace: f.root, Text: "hi",
	})
	if err != nil {
		t.Fatal(err)
	}
	if env, ok := f.mgr.sessionEnv[res2.SessionID]; ok && len(env) > 0 {
		t.Fatalf("单聊不该注入群记录 env: %v", env)
	}
}
