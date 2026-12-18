// 钉钉的状态表情与 AI Card 流式回复（对齐 xmanrui/dsh-im 的钉钉连接器）。
//
// 状态表情走 `POST /v1.0/robot/emotion/reply` 与 `/recall`（新版 oauth2 access_token）：
// 「🤔思考中」→「✅已完成」/「❌处理失败」，需要应用开通消息状态相关权限。
//
// 回答卡片走官方共享的 AI Card 模板（`DINGTALK_AI_CARD_TEMPLATE_ID`，与 dsh-im 同一个
// 模板 ID）：`createAndDeliver` 投放 → `card/streaming` 更新正文 → 终稿时
// `isFinalize=true` + `card/instances` 把 flowStatus 置为 3。模板参数名是固定的
// （msgContent / staticMsgContent / sys_full_json_obj / config / flowStatus），写错
// 平台不报字段错、只是卡片不显示正文。
package bot

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
)

const (
	dingtalkAICardTemplateID = "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema"
	dingtalkThinkingReaction = "🤔思考中"
	dingtalkDoneReaction     = "✅已完成"
	dingtalkErrorReaction    = "❌处理失败"
)

// 做成变量是为了单测替换成 httptest 地址。
var (
	dingtalkEmotionReplyURL  = "https://api.dingtalk.com/v1.0/robot/emotion/reply"
	dingtalkEmotionRecallURL = "https://api.dingtalk.com/v1.0/robot/emotion/recall"
	dingtalkCardCreateURL    = "https://api.dingtalk.com/v1.0/card/instances/createAndDeliver"
	dingtalkCardStreamURL    = "https://api.dingtalk.com/v1.0/card/streaming"
	dingtalkCardInstanceURL  = "https://api.dingtalk.com/v1.0/card/instances"
)

// ---------- 状态表情 ----------

// AddReaction 实现 ReactionAdapter：加一个带文字的状态表情。返回表情名本身作为
// 删除凭据（钉钉的 recall 接口按表情名撤回，没有独立 id）。
func (dingtalkAdapter) AddReaction(ctx context.Context, b Bot, target SendTarget, messageID, emoji string) (string, error) {
	if strings.TrimSpace(messageID) == "" || strings.TrimSpace(emoji) == "" || strings.TrimSpace(target.ChatID) == "" {
		return "", errors.New("bot/dingtalk: 缺少要回应的消息 id / 会话 id / 表情名")
	}
	if err := dingtalkChangeReaction(ctx, b, target, messageID, emoji, dingtalkEmotionReplyURL); err != nil {
		return "", err
	}
	return emoji, nil
}

// RemoveReaction 实现 ReactionAdapter：按表情名撤掉状态表情。
func (dingtalkAdapter) RemoveReaction(ctx context.Context, b Bot, target SendTarget, messageID, reactionID string) error {
	if strings.TrimSpace(messageID) == "" || strings.TrimSpace(reactionID) == "" {
		return nil
	}
	return dingtalkChangeReaction(ctx, b, target, messageID, reactionID, dingtalkEmotionRecallURL)
}

func dingtalkChangeReaction(ctx context.Context, b Bot, target SendTarget, messageID, emoji, endpoint string) error {
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	body := map[string]any{
		"robotCode":          b.AppID,
		"openMsgId":          messageID,
		"openConversationId": target.ChatID,
		"emotionType":        2,
		"emotionName":        emoji,
		"textEmotion": map[string]any{
			"emotionId":    "2659900",
			"emotionName":  emoji,
			"text":         emoji,
			"backgroundId": "im_bg_1",
		},
	}
	_, err = dingtalkCardRequest(ctx, http.MethodPost, endpoint, token, body)
	return err
}

// ---------- AI Card 回答卡片 ----------

// SendReplyCard 实现 CardReplyAdapter：创建并投放一张 AI Card，正文先放 text。
func (dingtalkAdapter) SendReplyCard(ctx context.Context, b Bot, target SendTarget, text, _ string) (string, error) {
	if strings.TrimSpace(text) == "" {
		return "", errors.New("bot/dingtalk: 卡片正文为空")
	}
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return "", err
	}
	cardID := "ccweb_" + dingtalkUUID()
	body := map[string]any{
		"outTrackId":            cardID,
		"userIdType":            1,
		"cardTemplateId":        dingtalkAICardTemplateID,
		"cardData":              dingtalkAICardData(text, "2"),
		"callbackType":          "STREAM",
		"imGroupOpenSpaceModel": map[string]any{"supportForward": true},
		"imRobotOpenSpaceModel": map[string]any{"supportForward": true},
	}
	if target.Kind == "group" {
		body["openSpaceId"] = "dtv1.card//IM_GROUP." + target.ChatID
		body["imGroupOpenDeliverModel"] = map[string]any{"robotCode": b.AppID}
	} else {
		if strings.TrimSpace(target.UserID) == "" {
			return "", errors.New("bot/dingtalk: 单聊卡片缺少用户 id")
		}
		body["openSpaceId"] = "dtv1.card//IM_ROBOT." + target.UserID
		body["imRobotOpenDeliverModel"] = map[string]any{
			"spaceType": "IM_ROBOT",
			"robotCode": b.AppID,
			"extension": map[string]any{"dynamicSummary": "true"},
		}
	}
	if _, err := dingtalkCardRequest(ctx, http.MethodPost, dingtalkCardCreateURL, token, body); err != nil {
		return "", err
	}
	// 启动流式控件；失败不致命——createAndDeliver 已经带着正文把卡片投放出去了，
	// 终稿还能用 FinalizeReplyCard 覆盖。
	_ = dingtalkCardStreamUpdate(ctx, token, cardID, text, false)
	return cardID, nil
}

// UpdateReplyCard 实现 CardReplyAdapter：流式更新正文（中间态）。
func (dingtalkAdapter) UpdateReplyCard(ctx context.Context, b Bot, _ SendTarget, messageID, text string) error {
	if strings.TrimSpace(messageID) == "" || strings.TrimSpace(text) == "" {
		return errors.New("bot/dingtalk: 缺少卡片 id 或正文")
	}
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	return dingtalkCardStreamUpdate(ctx, token, messageID, text, false)
}

// FinalizeReplyCard 实现 CardFinalizer：关闭流式控件并把卡片置为完成态（flowStatus=3）。
func (dingtalkAdapter) FinalizeReplyCard(ctx context.Context, b Bot, _ SendTarget, messageID, text string) error {
	if strings.TrimSpace(messageID) == "" || strings.TrimSpace(text) == "" {
		return errors.New("bot/dingtalk: 缺少卡片 id 或正文")
	}
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	if err := dingtalkCardStreamUpdate(ctx, token, messageID, text, true); err != nil {
		return err
	}
	_, err = dingtalkCardRequest(ctx, http.MethodPut, dingtalkCardInstanceURL, token, map[string]any{
		"outTrackId": messageID,
		"cardData":   dingtalkAICardData(text, "3"),
		"cardUpdateOptions": map[string]any{
			"updateCardDataByKey": true,
		},
	})
	return err
}

// DeleteReplyCard 实现 CardReplyAdapter：钉钉无法撤回卡片，改为把流式控件收尾并
// 写一句结束语（流式失败后的「撤回并重发」路径里，旧卡至少不再停在半截）。
func (dingtalkAdapter) DeleteReplyCard(ctx context.Context, b Bot, _ SendTarget, messageID string) error {
	if strings.TrimSpace(messageID) == "" {
		return nil
	}
	token, err := dingtalkAccessToken(ctx, b)
	if err != nil {
		return err
	}
	if err := dingtalkCardStreamUpdate(ctx, token, messageID, "卡片已结束，请查看后续消息。", true); err != nil {
		return err
	}
	return nil
}

func dingtalkCardStreamUpdate(ctx context.Context, token, cardID, text string, finalize bool) error {
	body := map[string]any{
		"outTrackId": cardID,
		"guid":       dingtalkUUID(),
		"key":        "msgContent",
		"content":    dingtalkCardMarkdown(text),
		"isFull":     true,
		"isFinalize": finalize,
		"isError":    false,
	}
	if !finalize {
		body["content"] = strings.TrimRight(body["content"].(string), "\n")
	}
	_, err := dingtalkCardRequest(ctx, http.MethodPut, dingtalkCardStreamURL, token, body)
	return err
}

func dingtalkAICardData(text, flowStatus string) map[string]any {
	return map[string]any{
		"cardParamMap": map[string]any{
			"flowStatus":        flowStatus,
			"msgContent":        dingtalkCardMarkdown(text),
			"staticMsgContent":  "",
			"sys_full_json_obj": `{"order":["msgContent"]}`,
			"config":            `{"autoLayout":true}`,
		},
	}
}

// dingtalkCardMarkdown 做 dsh-im 同款预处理：把普通行之间的单换行折成 <br>，
// 代码块 / 列表 / 标题 / 表格 / 引用行保持原样（钉钉卡片 markdown 不把单换行当换行）。
func dingtalkCardMarkdown(text string) string {
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(text, "\n")
	inCode := false
	for i, line := range lines {
		fenced := dingtalkFenceLineRE.MatchString(line)
		wasInCode := inCode
		if fenced {
			inCode = !inCode
		}
		if i == len(lines)-1 {
			lines[i] = line
			continue
		}
		if wasInCode || fenced || inCode || strings.TrimSpace(line) == "" || strings.TrimSpace(lines[i+1]) == "" {
			lines[i] = line + "\n"
			continue
		}
		if dingtalkBlockStartRE.MatchString(lines[i+1]) {
			lines[i] = line + "\n"
			continue
		}
		lines[i] = line + "<br>"
	}
	return strings.Join(lines, "")
}

var (
	dingtalkFenceLineRE  = regexp.MustCompile("^\\s{0,3}```|^\\s{0,3}~~~")
	dingtalkBlockStartRE = regexp.MustCompile("^\\s{0,3}(?:[-*+] |\\d+[.)] |#{1,6} |\\||> )")
)

// dingtalkCardRequest 调钉钉新版 OpenAPI（JSON 进出，x-acs-dingtalk-access-token），
// 把 HTTP 状态与业务错误码 / success=false 都折成 error。
func dingtalkCardRequest(ctx context.Context, method, url, token string, in any) ([]byte, error) {
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	resp, err := doRetry(ctx, dingtalkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-acs-dingtalk-access-token", token)
		return req, nil
	})
	if err != nil {
		return nil, fmt.Errorf("bot/dingtalk: 卡片接口 %s: %w", url, err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("bot/dingtalk: 卡片接口被拒（%s）: %s", resp.Status, truncate(string(out), 300))
	}
	var env struct {
		Code    json.RawMessage `json:"code"`
		ErrCode json.RawMessage `json:"errcode"`
		Success *bool           `json:"success"`
		Message string          `json:"message"`
		ErrMsg  string          `json:"errmsg"`
	}
	if len(bytes.TrimSpace(out)) > 0 {
		_ = json.Unmarshal(out, &env)
	}
	if env.Success != nil && !*env.Success {
		return nil, fmt.Errorf("bot/dingtalk: 卡片接口拒绝（%s）", firstNonEmpty(env.Message, env.ErrMsg, "success=false"))
	}
	if code := jsonFieldString(env.Code); code != "" && code != "0" {
		return nil, fmt.Errorf("bot/dingtalk: 卡片接口拒绝（code=%s: %s）", code, firstNonEmpty(env.Message, env.ErrMsg))
	}
	if code := jsonFieldString(env.ErrCode); code != "" && code != "0" {
		return nil, fmt.Errorf("bot/dingtalk: 卡片接口拒绝（errcode=%s: %s）", code, firstNonEmpty(env.Message, env.ErrMsg))
	}
	return out, nil
}

func jsonFieldString(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var n json.Number
	if json.Unmarshal(raw, &n) == nil {
		return n.String()
	}
	return ""
}

func dingtalkUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}
