// 从转录里取这一轮的交付文件声明（`mcp__ccweb__present_files`）。
//
// 与前端 `frontend/src/lib/deliveries.ts` 同一口径：只认模型自己声明的
// `present_files` 工具调用、且调用**已返回且没报错**（`is_error` 为 false）；
// 入参形状是 `{files:[{path, description?}]}`。不按扩展名猜、不看 Write/Edit。
//
// 给 IM 机器人回传结果文件用：轮末除了正文与内嵌图片，也把这一轮声明的交付文件
// 作为平台原生附件发回聊天。扫描范围从调用方给的 `afterLine` 游标之后开始——
// 与 `LoadAnswerAfter` 同一个游标，天然只覆盖本轮。
package history

import (
	"encoding/json"
	"os"
	"strings"
)

// PresentedFile 是一条 present_files 声明里的文件。
type PresentedFile struct {
	// Path 是入参里的原始路径（可能是相对工作区的路径，也可能是绝对路径）。
	Path string
	// Description 是模型给的一句话说明（没有就是空串）。
	Description string
}

// presentedFilesTool 必须与 `backend/cmd/ccweb/mcpccweb.go` 的工具名、
// 前端 `PRESENT_FILES_TOOL` 保持一致。
const presentedFilesTool = "mcp__ccweb__present_files"

type presentedUse struct {
	id    string
	files []PresentedFile
}

type presentedResult struct {
	seen    bool
	isError bool
}

// LoadPresentedFilesAfter 返回第 afterLine 行之后这一轮里成功声明的交付文件。
//
// 没有声明时返回空切片（不是错误）；找不到转录时返回 ErrTranscriptNotFound。
func LoadPresentedFilesAfter(projectsDir, id string, afterLine int) ([]PresentedFile, error) {
	if !validSessionID(id) {
		return nil, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var (
		line    int
		uses    []presentedUse
		results = map[string]presentedResult{}
	)
	err = scanLines(f, 16<<20, func(row []byte) bool {
		line++
		if line <= afterLine || len(row) == 0 {
			return true
		}
		var l struct {
			Type        string `json:"type"`
			IsSidechain bool   `json:"isSidechain"`
			IsMeta      bool   `json:"isMeta"`
			Message     struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(row, &l) != nil || l.IsSidechain || l.IsMeta {
			return true
		}
		if l.Type != "assistant" && l.Type != "user" {
			return true
		}
		var blocks []struct {
			Type      string          `json:"type"`
			ID        string          `json:"id"`
			Name      string          `json:"name"`
			Input     json.RawMessage `json:"input"`
			ToolUseID string          `json:"tool_use_id"`
			IsError   bool            `json:"is_error"`
		}
		if json.Unmarshal(l.Message.Content, &blocks) != nil {
			return true
		}
		for _, b := range blocks {
			switch b.Type {
			case "tool_use":
				if b.Name != presentedFilesTool {
					continue
				}
				var in struct {
					Files []struct {
						Path        string `json:"path"`
						Description string `json:"description"`
					} `json:"files"`
				}
				if json.Unmarshal(b.Input, &in) != nil {
					continue
				}
				use := presentedUse{id: b.ID}
				for _, entry := range in.Files {
					path := strings.TrimSpace(entry.Path)
					if path == "" {
						continue
					}
					use.files = append(use.files, PresentedFile{
						Path:        path,
						Description: strings.TrimSpace(entry.Description),
					})
				}
				uses = append(uses, use)
			case "tool_result":
				if b.ToolUseID == "" {
					continue
				}
				prev := results[b.ToolUseID]
				prev.seen = true
				prev.isError = prev.isError || b.IsError
				results[b.ToolUseID] = prev
			}
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	out := make([]PresentedFile, 0)
	for _, u := range uses {
		res, ok := results[u.id]
		if !ok || !res.seen || res.isError {
			continue
		}
		out = append(out, u.files...)
	}
	return out, nil
}
