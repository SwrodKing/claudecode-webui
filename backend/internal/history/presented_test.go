package history

import (
	"errors"
	"testing"
)

func TestLoadPresentedFilesAfter(t *testing.T) {
	dir := t.TempDir()
	id := "cccccccc-1111-2222-3333-444444444444"
	writeAnswerTranscript(t, dir, id, []map[string]any{
		userRow("做个账单"),
		{"type": "assistant", "message": map[string]any{"role": "assistant", "content": []map[string]any{
			{"type": "tool_use", "id": "t1", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{
					{"path": "out/账单.xlsx", "description": "本月账单"},
					{"path": "/tmp/汇总.pdf"},
					{"path": "  "},
				},
			}},
			{"type": "tool_use", "id": "t2", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{{"path": "bad.pdf"}},
			}},
			{"type": "tool_use", "id": "t3", "name": "Bash", "input": map[string]any{"command": "ls"}},
			{"type": "tool_use", "id": "t4", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{{"path": "unfinished.png"}},
			}},
		}}},
		{"type": "user", "message": map[string]any{"role": "user", "content": []map[string]any{
			{"type": "tool_result", "tool_use_id": "t1", "content": "已声明", "is_error": false},
			{"type": "tool_result", "tool_use_id": "t2", "content": "文件不存在", "is_error": true},
			{"type": "tool_result", "tool_use_id": "t3", "content": "ok"},
		}}},
		// 新一轮（游标之后才读）：上一轮的声明不应再出现。
		userRow("第二问"),
		{"type": "assistant", "message": map[string]any{"role": "assistant", "content": []map[string]any{
			{"type": "tool_use", "id": "t5", "name": "mcp__ccweb__present_files", "input": map[string]any{
				"files": []map[string]any{{"path": "new.docx"}},
			}},
		}}},
		{"type": "user", "message": map[string]any{"role": "user", "content": []map[string]any{
			{"type": "tool_result", "tool_use_id": "t5", "content": "已声明"},
		}}},
	})
	files, err := LoadPresentedFilesAfter(dir, id, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 3 {
		t.Fatalf("files = %+v，应为 3 个（成功声明）", files)
	}
	if files[0].Path != "out/账单.xlsx" || files[0].Description != "本月账单" ||
		files[1].Path != "/tmp/汇总.pdf" || files[2].Path != "new.docx" {
		t.Fatalf("files = %+v", files)
	}
	// 从第 4 行（第二轮用户消息之前）开始只看到第二轮的声明。
	files, err = LoadPresentedFilesAfter(dir, id, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].Path != "new.docx" {
		t.Fatalf("游标后 files = %+v", files)
	}
	// 找不到转录时返回哨兵错误。
	if _, err := LoadPresentedFilesAfter(dir, "dddddddd-1111-2222-3333-444444444444", 0); !errors.Is(err, ErrTranscriptNotFound) {
		t.Fatalf("err = %v，应为 ErrTranscriptNotFound", err)
	}
}
