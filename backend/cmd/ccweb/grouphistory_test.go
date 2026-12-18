package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/grouphistory"
)

func TestMCPCcwebGroupHistoryTools(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dir)
	key := grouphistory.Key("telegram", "", "-1001:42")
	t.Setenv("CCWEB_GROUP_HISTORY_KEY", key)
	cwd := t.TempDir()
	t.Setenv("CCWEB_SESSION_CWD", cwd)
	st := grouphistory.New(filepath.Join(dir, "group-history"))
	now := time.Now()
	if err := st.Append(key, grouphistory.Incoming{
		Message: grouphistory.Message{
			ID: "m1", Channel: "telegram", GroupID: "-1001:42", SenderID: "u1",
			Text: "记录验证：代号松林-8426", At: now.Add(-time.Minute),
			Attachments: []grouphistory.Attachment{{ID: "m1:0", Kind: "file", Name: "note.txt"}},
		},
		Blobs: [][]byte{[]byte("secret note body")},
	}); err != nil {
		t.Fatal(err)
	}

	// 有群键时工具清单多出 group_history / group_file，instructions 也带上提示。
	resp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	result, _ := resp.Result.(map[string]any)
	tools, _ := result["tools"].([]map[string]any)
	names := map[string]bool{}
	for _, tool := range tools {
		name, _ := tool["name"].(string)
		names[name] = true
	}
	if len(tools) != 6 || !names["group_history"] || !names["group_file"] {
		t.Fatalf("tools = %d %v", len(tools), names)
	}
	initResp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	initResult, _ := initResp.Result.(map[string]any)
	if instr, _ := initResult["instructions"].(string); !strings.Contains(instr, "group_history") {
		t.Fatalf("instructions 缺少群记录提示: %q", instr)
	}

	text, isErr := callCcwebMCP(t, "group_history", map[string]any{"keyword": "松林"})
	if isErr {
		t.Fatalf("查询失败: %s", text)
	}
	if !strings.Contains(text, "代号松林-8426") || !strings.Contains(text, "m1:0") {
		t.Fatalf("查询结果 = %s", text)
	}
	text, isErr = callCcwebMCP(t, "group_file", map[string]any{"attachment_id": "m1:0"})
	if isErr {
		t.Fatalf("取群文件失败: %s", text)
	}
	// 找到复制出来的文件并核对内容。
	var path string
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(line, "已复制到会话工作区：") {
			path = strings.TrimPrefix(line, "已复制到会话工作区：")
		}
	}
	if path == "" {
		t.Fatalf("没有返回路径: %s", text)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "secret note body" {
		t.Fatalf("副本内容 = %q err=%v path=%s", data, err, path)
	}
	if !strings.HasPrefix(path, cwd) {
		t.Fatalf("副本不在会话工作区: %s", path)
	}
}

func TestMCPCcwebGroupToolsAbsentWithoutScope(t *testing.T) {
	t.Setenv("CCWEB_GROUP_HISTORY_KEY", "")
	resp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	result, _ := resp.Result.(map[string]any)
	tools, _ := result["tools"].([]map[string]any)
	if len(tools) != 4 {
		t.Fatalf("无群绑定时工具数 = %d", len(tools))
	}
	if _, isErr := callCcwebMCP(t, "group_history", map[string]any{}); !isErr {
		t.Fatal("没有群键时 group_history 应报错")
	}
}
