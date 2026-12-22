package settings

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// MessagesResult 是一次非流式 Anthropic Messages 调用的结果。
type MessagesResult struct {
	Text         string
	StopReason   string
	InputTokens  int
	OutputTokens int
}

type messagesResponse struct {
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	StopReason string `json:"stop_reason"`
	Usage      struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
}

// CallMessages 用已保存的 Anthropic 兼容提供商发起一次无工具的 Messages 请求。
// 时间线报告是宿主在后台生成的独立调用，不走 claude 子进程。
func CallMessages(ctx context.Context, p Provider, model, system, prompt string, maxTokens int, timeout time.Duration) (MessagesResult, error) {
	model = strings.TrimSpace(model)
	if model == "" {
		return MessagesResult{}, fmt.Errorf("报告模型为空")
	}
	if strings.TrimSpace(p.BaseURL) == "" {
		return MessagesResult{}, fmt.Errorf("提供商 %s 缺少地址", p.ID)
	}
	if maxTokens <= 0 {
		maxTokens = 1024
	}
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	payload := map[string]any{
		"model":      model,
		"max_tokens": maxTokens,
		"messages": []map[string]any{
			{"role": "user", "content": prompt},
		},
	}
	if strings.TrimSpace(system) != "" {
		payload["system"] = system
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return MessagesResult{}, fmt.Errorf("序列化报告请求: %w", err)
	}
	client := proxyClientWithTimeout(timeout)
	status, raw, truncated, err := doAuth(ctx, client, "POST", p.ChatBaseURL()+"/v1/messages", p, body)
	if err != nil {
		return MessagesResult{}, fmt.Errorf("调用报告模型失败: %w", err)
	}
	if truncated {
		return MessagesResult{}, fmt.Errorf("报告模型响应超过上限")
	}
	if status < 200 || status >= 300 {
		return MessagesResult{}, fmt.Errorf("报告模型调用失败（HTTP %d）: %s", status, snippet(raw))
	}
	var resp messagesResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return MessagesResult{}, fmt.Errorf("报告模型响应不是合法 JSON: %w", err)
	}
	var text strings.Builder
	for _, block := range resp.Content {
		if block.Type == "text" {
			text.WriteString(block.Text)
		}
	}
	out := strings.TrimSpace(text.String())
	if out == "" {
		return MessagesResult{}, fmt.Errorf("报告模型返回了空文本")
	}
	return MessagesResult{
		Text:         out,
		StopReason:   resp.StopReason,
		InputTokens:  resp.Usage.InputTokens,
		OutputTokens: resp.Usage.OutputTokens,
	}, nil
}
