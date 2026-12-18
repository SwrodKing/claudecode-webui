// 飞书消息表情反应（状态表情 OnIt / DONE / ERROR）的 OpenAPI 封装。
//
// 与 xmanrui/dsh-im 的飞书连接器同一个统计口径：用应用身份（tenant_access_token）
// 给用户消息加表情，创建响应里拿 reaction_id，删除必须按 reaction_id（平台不支持
// 按 emoji 直接删）。需要租户权限 `im:message.reactions:write_only`。
package bot

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
)

// AddReaction 给一条消息加一个表情反应，返回平台 reaction_id（删除时要用）。
//
// 路由：POST /open-apis/im/v1/messages/{message_id}/reactions
// body：{"reaction_type":{"emoji_type":"OnIt"}}（emoji_type 是表情目录名，不是 unicode）。
func (larkAdapter) AddReaction(ctx context.Context, b Bot, _ SendTarget, messageID, emojiType string) (string, error) {
	if messageID == "" || emojiType == "" {
		return "", errors.New("bot/lark: 缺少要回应的消息 id 或表情类型")
	}
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" +
		url.PathEscape(messageID) + "/reactions"
	var out struct {
		ReactionID string `json:"reaction_id"`
	}
	err = larkCall(ctx, http.MethodPost, endpoint, token, map[string]any{
		"reaction_type": map[string]string{"emoji_type": emojiType},
	}, &out)
	if err != nil {
		return "", err
	}
	if out.ReactionID == "" {
		return "", fmt.Errorf("bot/lark: 添加表情没有返回 reaction_id")
	}
	return out.ReactionID, nil
}

// RemoveReaction 按 reaction_id 撤回表情（DELETE /im/v1/messages/{message_id}/reactions/{reaction_id}）。
func (larkAdapter) RemoveReaction(ctx context.Context, b Bot, _ SendTarget, messageID, reactionID string) error {
	if messageID == "" || reactionID == "" {
		return nil
	}
	token, err := larkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	endpoint := larkBase(larkDomain(b)) + "/open-apis/im/v1/messages/" +
		url.PathEscape(messageID) + "/reactions/" + url.PathEscape(reactionID)
	return larkCall(ctx, http.MethodDelete, endpoint, token, nil, nil)
}
