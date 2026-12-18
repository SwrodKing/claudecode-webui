package bot

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// 帧编解码必须能往返：飞书那边是 protobuf，写错一个字段号就整条连接收不到东西，
// 而症状只是「界面上写着已连接、一条消息都没有」。
func TestLarkFrameRoundTrip(t *testing.T) {
	in := larkFrame{
		SeqID:   7,
		LogID:   99,
		Service: 42,
		Method:  larkMethodData,
		Headers: []larkHeader{
			{Key: larkHeaderType, Value: larkTypeEvent},
			{Key: larkHeaderMessageID, Value: "m-1"},
			{Key: larkHeaderSum, Value: "1"},
		},
		Payload: []byte(`{"schema":"2.0"}`),
	}
	got, err := unmarshalLarkFrame(in.marshal())
	if err != nil {
		t.Fatalf("解帧: %v", err)
	}
	if got.SeqID != in.SeqID || got.LogID != in.LogID || got.Service != in.Service || got.Method != in.Method {
		t.Fatalf("标量字段 = %+v", got)
	}
	if len(got.Headers) != 3 || got.get(larkHeaderMessageID) != "m-1" {
		t.Fatalf("帧头 = %+v", got.Headers)
	}
	if string(got.Payload) != string(in.Payload) {
		t.Fatalf("载荷 = %q", got.Payload)
	}
}

// 截断的帧要报错，不能当成「空帧」放过去——空帧会被当成一条没有头的事件，
// 之后什么都匹配不上，排查时看不到任何线索。
func TestLarkFrameTruncated(t *testing.T) {
	full := larkFrame{SeqID: 1, Method: 1, Headers: []larkHeader{{Key: "type", Value: "event"}}}.marshal()
	for _, n := range []int{1, len(full) / 2} {
		if _, err := unmarshalLarkFrame(full[:n]); err == nil {
			t.Fatalf("截断到 %d 字节应当报错", n)
		}
	}
	// 空输入是合法的空帧（长度 0）。
	if f, err := unmarshalLarkFrame(nil); err != nil || f.Method != 0 {
		t.Fatalf("空帧 = %+v %v", f, err)
	}
}

// 未知字段要跳过而不是整条连接读崩：平台随时会加字段。
func TestLarkFrameSkipsUnknownFields(t *testing.T) {
	raw := larkFrame{Method: larkMethodData}.marshal()
	// 追加 field 15 (wire type 0) 与 field 16 (wire type 2)。
	raw = appendVarintField(raw, 15, 12345)
	raw = appendBytesField(raw, 16, []byte("ignored"))
	f, err := unmarshalLarkFrame(raw)
	if err != nil {
		t.Fatalf("未知字段应当被跳过: %v", err)
	}
	if f.Method != larkMethodData {
		t.Fatalf("method = %d", f.Method)
	}
}

// ACK 要带 biz_rt，且卡片回调的 data 是 base64 编码的 JSON。
func TestLarkAckBody(t *testing.T) {
	var plain map[string]any
	if err := json.Unmarshal(larkAckBody(200, nil), &plain); err != nil {
		t.Fatal(err)
	}
	if plain["code"] != float64(200) || plain["data"] != nil {
		t.Fatalf("普通 ACK = %v", plain)
	}

	var card map[string]any
	if err := json.Unmarshal(larkAckBody(200, map[string]any{"toast": map[string]string{"type": "success", "content": "已允许"}}), &card); err != nil {
		t.Fatal(err)
	}
	encoded, _ := card["data"].(string)
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("data 不是 base64: %v", err)
	}
	var inner map[string]any
	if err := json.Unmarshal(decoded, &inner); err != nil {
		t.Fatalf("data 解出来不是 JSON: %v", err)
	}
	toast, _ := inner["toast"].(map[string]any)
	if toast["content"] != "已允许" {
		t.Fatalf("toast = %v", inner)
	}

	// ack 帧必须保留原帧头并追加 biz_rt。
	f := larkFrame{Method: larkMethodData, Headers: []larkHeader{{Key: larkHeaderType, Value: larkTypeCard}}}
	ack := f.withHeader(larkHeaderBizRT, "0")
	if ack.get(larkHeaderType) != larkTypeCard || ack.get(larkHeaderBizRT) != "0" {
		t.Fatalf("ack 帧头 = %+v", ack.Headers)
	}
	if len(f.Headers) != 1 {
		t.Fatal("withHeader 不该改动原帧")
	}
}

// 分片要按 message_id 攒齐，且重复分片不能算「凑齐了」。
func TestLarkFragments(t *testing.T) {
	var fr larkFragments
	mk := func(sum, seq int, body string) larkFrame {
		return larkFrame{
			Method: larkMethodData,
			Headers: []larkHeader{
				{Key: larkHeaderMessageID, Value: "msg"},
				{Key: larkHeaderSum, Value: itoa(sum)},
				{Key: larkHeaderSeq, Value: itoa(seq)},
			},
			Payload: []byte(body),
		}
	}
	if _, ok := fr.push(mk(3, 0, "aa")); ok {
		t.Fatal("只收到 1/3 不该算齐")
	}
	if _, ok := fr.push(mk(3, 0, "aa")); ok {
		t.Fatal("重复分片不该被当成新分片")
	}
	if _, ok := fr.push(mk(3, 2, "cc")); ok {
		t.Fatal("还差 1 片")
	}
	body, ok := fr.push(mk(3, 1, "bb"))
	if !ok || string(body) != "aabbcc" {
		t.Fatalf("重组 = %q ok=%v", body, ok)
	}
	// 不分片（sum 缺失 / 为 1）直接原样返回。
	if body, ok := fr.push(larkFrame{Payload: []byte("x")}); !ok || string(body) != "x" {
		t.Fatalf("单帧 = %q ok=%v", body, ok)
	}
}

func itoa(v int) string {
	return strconv.Itoa(v)
}

// 收消息：只认 user 发的 text；@占位符按 mentions 删；自己发的消息要挡掉。
func TestLarkInboundOf(t *testing.T) {
	raw := json.RawMessage(`{
		"sender":{"sender_id":{"open_id":"ou_me"},"sender_type":"user"},
		"message":{
			"message_id":"om_1","chat_id":"oc_1","chat_type":"group","message_type":"text",
			"create_time":"1700000000000",
			"content":"{\"text\":\"@_user_1 帮我看下构建\"}",
			"mentions":[{"key":"@_user_1","id":{"open_id":"ou_bot"},"name":"ccweb"}]
		}
	}`)
	in, ok := larkInboundOf("b1", "ev-1", raw)
	if !ok {
		t.Fatal("应当识别为一条消息")
	}
	if in.Text != "帮我看下构建" {
		t.Fatalf("正文 = %q（@占位符没去掉）", in.Text)
	}
	if in.ChatID != "oc_1" || in.Kind != "group" || in.SenderID != "ou_me" {
		t.Fatalf("Inbound = %+v", in)
	}
	if in.MsgID != "om_1" {
		t.Fatalf("MsgID 应当是平台 message_id（回复路由用）= %q", in.MsgID)
	}
	if in.EventID != "ev-1" {
		t.Fatalf("EventID 应当是事件 id（去重用）= %q", in.EventID)
	}
	if in.At.IsZero() {
		t.Fatal("时间没解析出来")
	}

	// 自己（应用）发的消息要挡掉，否则机器人会跟自己对骂。
	selfRaw := json.RawMessage(`{"sender":{"sender_type":"app"},"message":{"message_id":"m","chat_id":"c","content":"{\"text\":\"hi\"}"}}`)
	if _, ok := larkInboundOf("b1", "ev-2", selfRaw); ok {
		t.Fatal("应用自己发的消息不该进对话")
	}
	// 图片消息**要进对话**（以前这里是「不该进」，那是「发图没反应」的来源）：
	// 纯图片没有正文，靠 Media 里的 file_key 去取字节。
	imgRaw := json.RawMessage(`{"sender":{"sender_type":"user"},"message":{"message_id":"om_1","chat_id":"c","message_type":"image","content":"{\"image_key\":\"img_k\"}"}}`)
	imgIn, ok := larkInboundOf("b1", "ev-3", imgRaw)
	if !ok {
		t.Fatal("图片消息应当进对话")
	}
	if imgIn.Text != "" || len(imgIn.Media) != 1 {
		t.Fatalf("图片消息 = %+v", imgIn)
	}
	if m := imgIn.Media[0]; m.Kind != MediaImage || m.FileKey != "img_k" || m.MessageID != "om_1" {
		t.Fatalf("取图片要带 message_id + file_key（资源路由按两者匹配）: %+v", m)
	}
	// 语音 / 视频按 file 收（对齐 dsh）；贴纸没有可取的字节，仍然不进对话。
	for _, typ := range []string{"audio", "media"} {
		raw := json.RawMessage(`{"sender":{"sender_type":"user"},"message":{"message_id":"m","chat_id":"c","message_type":"` + typ + `","content":"{\"file_key\":\"k\"}"}}`)
		if in, ok := larkInboundOf("b1", "ev-x", raw); !ok || len(in.Media) != 1 || in.Media[0].Kind != MediaFile {
			t.Fatalf("%s 应当按 file 收进来: %+v %v", typ, in, ok)
		}
	}
	stickerRaw := json.RawMessage(`{"sender":{"sender_type":"user"},"message":{"message_id":"m","chat_id":"c","message_type":"sticker","content":"{\"file_key\":\"k\"}"}}`)
	if _, ok := larkInboundOf("b1", "ev-x", stickerRaw); ok {
		t.Fatal("sticker 没有可取的字节，不该进对话")
	}
	// p2p 是单聊。
	p2p := json.RawMessage(`{"sender":{"sender_type":"user"},"message":{"message_id":"m","chat_id":"oc_p","chat_type":"p2p","content":"{\"text\":\"hi\"}"}}`)
	if in, ok := larkInboundOf("b1", "ev-4", p2p); !ok || in.Kind != "single" {
		t.Fatalf("p2p 应当是单聊: %+v %v", in, ok)
	}
}

// 卡片点击：只有我们自己填的 value 形状才认；结论与 toast 要跟着走。
func TestLarkActionOf(t *testing.T) {
	raw := json.RawMessage(`{
		"operator":{"open_id":"ou_me"},
		"action":{"tag":"button","value":{"allow":true,"session":"s-1","request":"r-1"}},
		"context":{"open_chat_id":"oc_1","open_message_id":"om_card"}
	}`)
	act, toast, ok := larkActionOf("b1", raw)
	if !ok {
		t.Fatal("应当识别为一次按钮点击")
	}
	if act.SessionID != "s-1" || act.RequestID != "r-1" || !act.Allow || act.SenderID != "ou_me" {
		t.Fatalf("Action = %+v", act)
	}
	if act.MessageID != "om_card" {
		t.Fatalf("MessageID = %q（点了之后要就地更新这张卡）", act.MessageID)
	}
	if toast != "已允许" {
		t.Fatalf("toast = %q", toast)
	}

	// 拒绝。
	deny := json.RawMessage(`{"operator":{"open_id":"ou_me"},"action":{"value":{"allow":false,"session":"s","request":"r"}},"context":{}}`)
	if _, toast, ok := larkActionOf("b1", deny); !ok || toast != "已拒绝" {
		t.Fatalf("拒绝 toast = %q ok=%v", toast, ok)
	}

	// 不是我们的按钮（没有 session / request）：不认，绝不猜一个结论出来。
	foreign := json.RawMessage(`{"action":{"value":{"allow":true}},"context":{}}`)
	if _, _, ok := larkActionOf("b1", foreign); ok {
		t.Fatal("别人的卡片不该被当成审批")
	}
}

// 富文本用 **md 节点**（不是 text）：模型输出的 markdown 才会被渲染，
// 代码块也才不会退化成字面量。
func TestLarkPostContent(t *testing.T) {
	body := larkPostContent("先跑一下：\n```go\nfmt.Println(1)\n```\n然后看结果")
	zh, _ := body["zh_cn"].(map[string]any)
	paras, _ := zh["content"].([]any)
	if len(paras) == 0 {
		t.Fatal("至少要有一段")
	}
	// 每一段都必须是一个 md 节点：text 节点会把 **加粗** / ``` 当字面量显示。
	joined := ""
	for _, p := range paras {
		seg, _ := p.([]any)[0].(map[string]any)
		if seg["tag"] != "md" {
			t.Fatalf("段落节点应当是 md，得到 %v", seg["tag"])
		}
		joined += seg["content"].(string)
	}
	// **代码围栏不能被切断**：切断之后 markdown 渲染器就认不出代码块了。
	if !strings.Contains(joined, "```go") {
		t.Fatalf("围栏丢了: %q", joined)
	}
	if strings.Count(joined, "```") != 2 {
		t.Fatalf("围栏应当成对出现: %q", joined)
	}
	// 正文不该被改写。
	if !strings.Contains(joined, "fmt.Println(1)") || !strings.Contains(joined, "先跑一下") {
		t.Fatalf("正文被改写了: %q", joined)
	}

	// 没有围栏时整段一段。
	plain := larkPostContent("就是一句话")
	zh2, _ := plain["zh_cn"].(map[string]any)
	if paras, _ := zh2["content"].([]any); len(paras) != 1 {
		t.Fatalf("纯文本段落数 = %d", len(paras))
	}

	// 没闭合的围栏不能把正文吞掉。
	unclosed := larkPostContent("开头\n```go\n没闭合")
	zh3, _ := unclosed["zh_cn"].(map[string]any)
	j := ""
	for _, p := range zh3["content"].([]any) {
		seg, _ := p.([]any)[0].(map[string]any)
		j += seg["content"].(string)
	}
	if !strings.Contains(j, "没闭合") {
		t.Fatalf("未闭合的围栏吞掉了正文: %q", j)
	}
}

// 卡片：按钮的 value 要带上 session / request，config.update_multi 不能少
// （少了它 PATCH 会被平台拒，点了之后按钮撤不掉）。
func TestLarkCardOf(t *testing.T) {
	card := larkCardOf(Card{
		Title: "运维 · 需要审批",
		Body:  "Bash\n\n```\nrm -rf /x\n```",
		Buttons: []CardButton{
			{Text: "允许", Allow: true, SessionID: "s", RequestID: "r"},
			{Text: "拒绝", Allow: false, Danger: true, SessionID: "s", RequestID: "r"},
		},
	})
	cfg, _ := card["config"].(map[string]any)
	if cfg["update_multi"] != true {
		t.Fatalf("config = %v（update_multi 是 PATCH 的前提）", cfg)
	}
	elems, _ := card["elements"].([]any)
	if len(elems) != 2 {
		t.Fatalf("元素数 = %d", len(elems))
	}
	action, _ := elems[1].(map[string]any)
	actions, _ := action["actions"].([]any)
	if len(actions) != 2 {
		t.Fatalf("按钮数 = %d", len(actions))
	}
	allow, _ := actions[0].(map[string]any)
	// **回调数据必须在 behaviors 里**：写在组件顶层的 value 不会触发
	// card.action.trigger（卡片照样渲染、按钮点得下去，但回调到不了我们）。
	behaviors, _ := allow["behaviors"].([]any)
	if len(behaviors) != 1 {
		t.Fatalf("按钮必须有且只有一条 behaviors: %v", allow)
	}
	b0, _ := behaviors[0].(map[string]any)
	if b0["type"] != "callback" {
		t.Fatalf("behaviors.type = %v（必须是 callback）", b0["type"])
	}
	value, _ := b0["value"].(map[string]any)
	if value["session"] != "s" || value["request"] != "r" || value["allow"] != true {
		t.Fatalf("behaviors.value = %v", value)
	}
	if _, hasTopLevel := allow["value"]; hasTopLevel {
		t.Fatal("顶层 value 是错的写法（不会触发回调）")
	}
	if allow["type"] != "primary" {
		t.Fatalf("允许按钮配色 = %v", allow["type"])
	}
	deny, _ := actions[1].(map[string]any)
	if deny["type"] != "danger" {
		t.Fatalf("拒绝按钮配色 = %v", deny["type"])
	}
}

// service_id 要从网关地址里取出来，取不到就不该硬连。
func TestLarkServiceID(t *testing.T) {
	for _, tc := range []struct {
		url  string
		want int32
		ok   bool
	}{
		{"wss://gw.example/ws?service_id=123&device_id=x", 123, true},
		{"wss://gw.example/ws?device_id=x&service_id=456", 456, true},
		{"wss://gw.example/ws?service_id=789", 789, true},
		{"wss://gw.example/ws", 0, false},
		{"wss://gw.example/ws?service_id=abc", 0, false},
	} {
		got, ok := larkServiceID(tc.url)
		if ok != tc.ok || (ok && got != tc.want) {
			t.Fatalf("%s → %d,%v（want %d,%v）", tc.url, got, ok, tc.want, tc.ok)
		}
	}
}

// 凭据类错误码要包成 ErrAuth：不包的话 supervisor 会一直重连一份永远不对的密钥。
func TestLarkAuthCodes(t *testing.T) {
	for _, code := range []int{10001, 10003, 10014, 10015, 99991663, 99991664} {
		err := withLarkAuth(errors.New("平台拒绝"), code)
		if !isFatalAuth(err) {
			t.Fatalf("code %d 应当被判为凭据错误", code)
		}
	}
	// 限流 / 内部错误不能当成凭据错误（否则网络恢复也不会自己好）。
	for _, code := range []int{0, 99991400, 500} {
		if err := withLarkAuth(errors.New("临时错误"), code); isFatalAuth(err) {
			t.Fatalf("code %d 不该被判为凭据错误", code)
		}
	}
}

// 飞书要有域名收敛：别的平台清空，飞书只认 feishu / lark。
func TestNormalizeDomain(t *testing.T) {
	if got := normalizeDomain(PlatformLark, ""); got != LarkDomainFeishu {
		t.Fatalf("默认域名 = %q", got)
	}
	if got := normalizeDomain(PlatformLark, "lark"); got != LarkDomainLark {
		t.Fatalf("lark = %q", got)
	}
	if got := normalizeDomain(PlatformLark, "乱填"); got != LarkDomainFeishu {
		t.Fatalf("认不出的 = %q", got)
	}
	if got := normalizeDomain(PlatformDingtalk, "lark"); got != "" {
		t.Fatalf("钉钉不该有域名 = %q", got)
	}
}

// 绑定要能按会话反查（审批通知靠它决定发到哪个聊天），并记下最后说话的人。
func TestStoreFindByConversationAndUserID(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "cli_x", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_1", "single", "老王", "", "conv-1", "ou_owner")

	owner, bind, ok := s.FindByConversation("conv-1")
	if !ok || owner.ID != "b1" || bind.ChatID != "oc_1" {
		t.Fatalf("反查 = %+v %+v %v", owner, bind, ok)
	}
	if bind.UserID != "ou_owner" {
		t.Fatalf("UserID = %q（审批通知要靠它寻址）", bind.UserID)
	}
	// 第二轮换了个人说话：UserID 要跟着更新，会话 id 不变。
	s.SetBindingChat("b1", "oc_1", "single", "老王", "", "conv-1", "ou_other")
	if _, bind, _ := s.FindByConversation("conv-1"); bind.UserID != "ou_other" {
		t.Fatalf("UserID 没更新 = %q", bind.UserID)
	}
	if _, _, ok := s.FindByConversation("conv-none"); ok {
		t.Fatal("不存在的会话不该反查出绑定")
	}
}

// 去重键要带聊天：两个聊天收到同一个 msg id 时不能互相顶掉。
func TestMarkSeenKeyIncludesChat(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	keyA := PlatformLark + "|b1|oc_a|msg-1"
	keyB := PlatformLark + "|b1|oc_b|msg-1"
	if !s.MarkSeen(keyA, time.Hour) {
		t.Fatal("第一条应当是新事件")
	}
	if s.MarkSeen(keyA, time.Hour) {
		t.Fatal("同一条重复应当被挡住")
	}
	if !s.MarkSeen(keyB, time.Hour) {
		t.Fatal("另一个聊天里的同 id 不该被顶掉")
	}
}

// --- 审批链路 ---------------------------------------------------------------

// fakeApprover 记录 supervisor 把哪一次审批回给了网关。
type fakeApprover struct {
	mu    sync.Mutex
	calls []approveCall
	err   error
}

type approveCall struct {
	sessionID string
	requestID string
	allow     bool
	answers   map[string]any
}

func (f *fakeApprover) ReplyBotPermission(_ context.Context, sessionID, requestID string, allow bool, answers map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, approveCall{sessionID, requestID, allow, answers})
	return f.err
}

func (f *fakeApprover) callsNow() []approveCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]approveCall(nil), f.calls...)
}

// **群聊不审批**：群里任何人点一下就是一次真实授权。即使有人把卡片转发进群，
// 按钮 value 跟着走了，也必须在这里被挡掉。
func TestOnActionRejectsGroupClicks(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeApprover{}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(fa)
	// 假装这张卡是发在一个单聊里的（supervisor 内部记的就是这个）。
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single", msgID: "om_1"}

	// 这张卡是发在一个**群聊**里的（pc.kind = group）：点击不该回包。
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "group"}
	sup.OnAction(Action{BotID: "b1", ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	if got := fa.callsNow(); len(got) != 0 {
		t.Fatalf("发在群聊里的卡片，点击不该回包，实际回了 %+v", got)
	}
	// 同一张卡如果是发在单聊里的：放行。
	// **判定以 pc.kind 为准，不信平台回调里的 Kind**：飞书的回调根本不带
	// chat_type，群与单聊的 chat id 前缀也一样，猜不出来。
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single"}
	sup.OnAction(Action{BotID: "b1", ChatID: "oc_dm", Kind: "group", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	if got := fa.callsNow(); len(got) != 1 || !got[0].allow || got[0].requestID != "r-1" {
		t.Fatalf("单聊点击应当回包，实际 %+v", got)
	}
}

// 卡片被转发到**另一个聊天**：value 里的 session/request 对得上，但聊天对不上，
// 必须拒绝——那份 value 是跟着卡片走的。
func TestOnActionRejectsWrongChat(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeApprover{}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(fa)
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single", msgID: "om_1"}

	sup.OnAction(Action{ChatID: "oc_other", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	if got := fa.callsNow(); len(got) != 0 {
		t.Fatalf("转发到别的聊天的卡片不该回包，实际 %+v", got)
	}
}

// 请求 id 对不上（旧卡片的残留点击）也不回包：那是过期结论。
func TestOnActionRejectsStaleRequest(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeApprover{}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(fa)
	sup.cards["r-new"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single", msgID: "om_1"}

	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-old", Allow: true})
	if got := fa.callsNow(); len(got) != 0 {
		t.Fatalf("过期的请求不该回包，实际 %+v", got)
	}
}

// 回包成功之后卡片要摘掉：同一张卡不能被点第二次（CLI 早就继续跑了）。
func TestOnActionClearsCardAfterSuccess(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(&fakeApprover{})
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single"}

	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: false})
	sup.mu.Lock()
	_, still := sup.cards["r-1"]
	sup.mu.Unlock()
	if still {
		t.Fatal("结论出来之后卡片应当被摘掉")
	}
}

// 没有 approver（网关没接上）时不能 panic，也不能假装成功。
func TestOnActionWithoutApproverIsNoop(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.cards["r-1"] = pendingCard{sessionID: "conv-1", chatID: "oc_dm", kind: "single"}
	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
}

// 群聊只提醒、不发按钮：按钮只在单聊且机器人开了 ApproveInChat 时出现。
func TestNotifyPermissionGroupOnlyWarns(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(filepath.Join(dir, "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_group", "group", "运维群", "", "conv-1", "ou_x")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformLark, fa)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{
		SessionID: "conv-1", RequestID: "r-1", Title: "Bash", Body: "rm -rf /x",
	})
	if err != nil || !ok {
		t.Fatalf("通知 = %v %v", ok, err)
	}
	fa.mu.Lock()
	sent := append([]string(nil), fa.sent...)
	fa.mu.Unlock()
	if len(sent) != 1 {
		t.Fatalf("应当发一条提醒，实际 %d 条", len(sent))
	}
	if !strings.Contains(sent[0], "群里不做审批") {
		t.Fatalf("群聊提醒要说明去 Web 端处理: %q", sent[0])
	}
	// 群里不该留下可点的卡片。
	sup.mu.Lock()
	_, hasCard := sup.cards["r-1"]
	sup.mu.Unlock()
	if hasCard {
		t.Fatal("群聊里不该记审批卡片")
	}
}

// 单聊但没开「单聊里审批」：只发一句话，不发卡片。
func TestNotifyPermissionSingleWithoutOptIn(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w"},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_dm", "single", "老王", "", "conv-1", "ou_x")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformLark, fa)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	if ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-1", RequestID: "r"}); err != nil || !ok {
		t.Fatalf("通知 = %v %v", ok, err)
	}
	fa.mu.Lock()
	sent := append([]string(nil), fa.sent...)
	fa.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "Web 端") {
		t.Fatalf("没开审批时应当只提醒: %+v", sent)
	}
	sup.mu.Lock()
	_, hasCard := sup.cards["r-1"]
	sup.mu.Unlock()
	if hasCard {
		t.Fatal("没开「单聊里审批」时不该发卡片")
	}
}

// 没有绑定过这条会话的聊天：什么都不发（用户可能只是在 Web 端点了一下）。
func TestNotifyPermissionUnboundIsSilent(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformLark, fa)
	defer registerAdapter(PlatformLark, larkAdapter{})
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-none", RequestID: "r"})
	if ok || err != nil {
		t.Fatalf("没有绑定应当安静返回: %v %v", ok, err)
	}
}

// fakeCardAdapter 是**支持卡片**的假适配器：只有它能真正验证「群聊只提醒、
// 单聊按开关发卡片」这两条分支（不支持卡片的假适配器会走「没有卡片能力」那条路，
// 断言碰巧也能过，但测的不是目标逻辑）。
type fakeCardAdapter struct {
	fakeAdapter
	mu      sync.Mutex
	cards   []Card
	updated []string
}

func (f *fakeCardAdapter) RunWithActions(ctx context.Context, b Bot, onMsg func(Inbound), _ func(Action), onState func(string, string)) error {
	return f.Run(ctx, b, onMsg, onState)
}

func (f *fakeCardAdapter) SendCard(_ context.Context, _ Bot, target SendTarget, card Card, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cards = append(f.cards, card)
	f.targets = append(f.targets, target)
	return "om_card_1", nil
}

func (f *fakeCardAdapter) UpdateCard(_ context.Context, _ Bot, _ SendTarget, messageID, _ string, _ Card) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updated = append(f.updated, messageID)
	return nil
}

func (f *fakeCardAdapter) cardsNow() []Card {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Card(nil), f.cards...)
}

// 群聊里**即使开了「单聊里审批」也不发卡片**：群成员点一下就是一次真实授权。
func TestNotifyPermissionGroupNeverSendsCard(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_group", "group", "运维群", "", "conv-1", "ou_x")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	if ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-1", RequestID: "r-1", Title: "Bash"}); err != nil || !ok {
		t.Fatalf("通知 = %v %v", ok, err)
	}
	if got := fc.cardsNow(); len(got) != 0 {
		t.Fatalf("群聊里不该发带按钮的卡片，实际 %+v", got)
	}
	fc.mu.Lock()
	sent := append([]string(nil), fc.sent...)
	fc.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "群里不做审批") {
		t.Fatalf("群聊应当只发一句提醒: %+v", sent)
	}
}

// 单聊 + 开了开关：发**带两个按钮**的卡片，并记下它的消息 id（点了要就地更新）。
func TestNotifyPermissionSingleSendsCard(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_dm", "single", "老王", "", "conv-1", "ou_x")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	if ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{
		SessionID: "conv-1", RequestID: "r-1", Title: "Bash", Body: "rm -rf /x",
	}); err != nil || !ok {
		t.Fatalf("通知 = %v %v", ok, err)
	}
	cards := fc.cardsNow()
	if len(cards) != 1 {
		t.Fatalf("单聊应当发一张卡片，实际 %d 张", len(cards))
	}
	if len(cards[0].Buttons) != 2 {
		t.Fatalf("按钮数 = %d", len(cards[0].Buttons))
	}
	if !cards[0].Buttons[0].Allow || cards[0].Buttons[1].Allow {
		t.Fatalf("按钮结论不对: %+v", cards[0].Buttons)
	}
	if !strings.Contains(cards[0].Body, "rm -rf /x") {
		t.Fatalf("卡片正文要带上要审批的动作: %q", cards[0].Body)
	}
	sup.mu.Lock()
	pc, ok := sup.cards["r-1"]
	sup.mu.Unlock()
	if !ok || pc.msgID != "om_card_1" || pc.sessionID != "conv-1" {
		t.Fatalf("卡片没被记下来（点了之后就没法更新）: %+v %v", pc, ok)
	}
}

// 点完按钮之后卡片要就地更新（按钮消失），否则同一张卡还能再点一次。
func TestOnActionUpdatesCard(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(&fakeApprover{})
	sup.cards["r-1"] = pendingCard{
		bot:       Bot{ID: "b1", Platform: PlatformLark, Label: "飞书"},
		sessionID: "conv-1", chatID: "oc_dm", kind: "single", msgID: "om_card_1",
	}
	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	fc.mu.Lock()
	updated := append([]string(nil), fc.updated...)
	fc.mu.Unlock()
	if len(updated) != 1 || updated[0] != "om_card_1" {
		t.Fatalf("卡片应当被更新一次，实际 %+v", updated)
	}
}

// **同一会话上可能同时挂着好几条审批**（两个 Bash 并行）：卡片按 request_id 记，
// 后一张不能顶掉前一张——否则先发出去那张卡上的按钮点了永远对不上记录。
func TestCardsKeyedByRequestNotSession(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_dm", "single", "老王", "", "conv-1", "ou_x")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	fa := &fakeApprover{}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(fa)
	for _, req := range []string{"r-1", "r-2"} {
		if _, err := sup.NotifyPermission(context.Background(), PermissionNotice{
			SessionID: "conv-1", RequestID: req, Title: "Bash",
		}); err != nil {
			t.Fatalf("通知 %s: %v", req, err)
		}
	}
	sup.mu.Lock()
	n := len(sup.cards)
	sup.mu.Unlock()
	if n != 2 {
		t.Fatalf("两条审批应当各记一张卡，实际 %d 张", n)
	}

	// 点第一条：只有它生效，第二条的卡片记录必须还在。
	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	calls := fa.callsNow()
	if len(calls) != 1 || calls[0].requestID != "r-1" {
		t.Fatalf("回包 = %+v", calls)
	}
	sup.mu.Lock()
	_, secondStillThere := sup.cards["r-2"]
	sup.mu.Unlock()
	if !secondStillThere {
		t.Fatal("点掉一条不该把另一条审批的卡片记录也摘掉")
	}

	// 第二条照样能点。
	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-2", Allow: false})
	if calls := fa.callsNow(); len(calls) != 2 || calls[1].requestID != "r-2" || calls[1].allow {
		t.Fatalf("第二次回包 = %+v", calls)
	}
}

// --- QQ 按钮 ----------------------------------------------------------------

// 键盘写错了平台只回一个笼统的 `40011000 请求数据异常`，从错误码看不出是哪一层错。
// 这里钉住三件必须对的事：
//  1. `action.permission` 显式给 `{type:2}`——留空不是「谁都能点」而是「谁也不许点」，
//     按钮渲染正常、点得下去，客户端回「无权限操作」，没有任何错误码；
//  2. `action.type` 是 1（回调），不是 0（打开网页）或 2（填输入框）；
//  3. 键盘是 `content.rows[].buttons[]` 的对象形状，直接给数组会被拒。
func TestQQCardBodyShape(t *testing.T) {
	card := Card{
		Title: "运维 · 需要审批",
		Body:  "rm -rf /x",
		Buttons: []CardButton{
			{Text: "允许", Allow: true, SessionID: "s", RequestID: "r"},
			{Text: "拒绝", Allow: false, Danger: true, SessionID: "s", RequestID: "r"},
		},
	}
	body := qqCardBody(card, "msg-1", "single")
	if body["msg_type"] != 2 {
		t.Fatalf("msg_type = %v（键盘只能挂在 markdown 上）", body["msg_type"])
	}
	if body["msg_id"] != "msg-1" {
		t.Fatalf("msg_id = %v（缺了就成了主动消息，有严格频控）", body["msg_id"])
	}
	md, _ := body["markdown"].(map[string]any)
	if !strings.Contains(md["content"].(string), "rm -rf /x") {
		t.Fatalf("正文 = %v", md)
	}

	kb, _ := body["keyboard"].(map[string]any)
	content, _ := kb["content"].(map[string]any)
	rows, _ := content["rows"].([]any)
	if len(rows) != 1 {
		t.Fatalf("行数 = %d", len(rows))
	}
	row, _ := rows[0].(map[string]any)
	buttons, _ := row["buttons"].([]any)
	if len(buttons) != 2 {
		t.Fatalf("按钮数 = %d", len(buttons))
	}
	allow, _ := buttons[0].(map[string]any)
	action, _ := allow["action"].(map[string]any)
	if action["type"] != 1 {
		t.Fatalf("action.type = %v（1 才是回调）", action["type"])
	}
	perm, _ := action["permission"].(map[string]any)
	if perm["type"] != 2 {
		t.Fatalf("permission = %v（留空 = 谁也不许点，且不报错）", perm)
	}
	if _, ok := action["unsupport_tips"]; !ok {
		t.Fatal("unsupport_tips 是平台必填项")
	}
	// data 是 `id:payload`，payload 里带 session / request / 结论。
	data, _ := action["data"].(string)
	i := strings.IndexByte(data, ':')
	if i < 0 {
		t.Fatalf("data 应当是 id:payload 形状: %q", data)
	}
	var p qqButtonPayload
	if err := json.Unmarshal([]byte(data[i+1:]), &p); err != nil {
		t.Fatalf("payload 不是 JSON: %v", err)
	}
	if p.SessionID != "s" || p.RequestID != "r" || !p.Allow {
		t.Fatalf("payload = %+v", p)
	}
	// 拒绝按钮标红。
	deny, _ := buttons[1].(map[string]any)
	rd, _ := deny["render_data"].(map[string]any)
	if rd["style"] != 3 {
		t.Fatalf("拒绝按钮配色 = %v", rd["style"])
	}
}

// 按钮 label 超过 10 个字要截断（平台限制），且按字符不按字节。
func TestQQButtonLabelTruncated(t *testing.T) {
	if got := truncateRunes("短", 10); got != "短" {
		t.Fatalf("短 label 不该变: %q", got)
	}
	got := truncateRunes("这是一个非常长的按钮标签超过限制", 10)
	if r := []rune(got); len(r) != 10 {
		t.Fatalf("截断后长度 = %d，应当正好 10 个字符: %q", len(r), got)
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("截断后应当带省略号: %q", got)
	}
}

// intents 必须**跟着开关走**：没开「单聊里审批」时不必请求按钮位。
func TestQQIntentsFollowApproveSwitch(t *testing.T) {
	off := qqIntentsFor(Bot{})
	if off&qqIntentC2C == 0 {
		t.Fatal("消息位总是要有")
	}
	if off&qqIntentInteraction != 0 {
		t.Fatal("没开「单聊里审批」时不该请求按钮位")
	}
	on := qqIntentsFor(Bot{Defaults: BotDefaults{ApproveInChat: true}})
	if on&qqIntentC2C == 0 || on&qqIntentInteraction == 0 {
		t.Fatalf("开了审批时两位都要有: %b", on)
	}
}

// 按钮点击解析：只认 type=11，且 data 要是我们自己塞的形状。
func TestQQActionOf(t *testing.T) {
	mk := func(typ int, data, extra string) json.RawMessage {
		return json.RawMessage(`{
			"id":"int-1","type":` + itoa(typ) + `,"chat_type":2,"scene":"c2c","user_openid":"u1",
			"data":{"resolved":{"message_id":"m1","button_data":` + data + `}}` + extra + `}`)
	}
	ok := mk(11, `"a:{\"s\":\"sess\",\"r\":\"req\",\"a\":true}"`, "")
	act, interactionID, found := qqActionOf("b1", ok)
	if !found {
		t.Fatal("应当识别为一次按钮点击")
	}
	if interactionID != "int-1" {
		t.Fatalf("interactionID = %q（回执要用它）", interactionID)
	}
	if act.SessionID != "sess" || act.RequestID != "req" || !act.Allow {
		t.Fatalf("Action = %+v", act)
	}
	if act.Kind != "single" || act.ChatID != "u1" {
		t.Fatalf("聊天 = %+v（chat_type=2 是单聊）", act)
	}
	if act.MessageID != "m1" {
		t.Fatalf("MessageID = %q", act.MessageID)
	}

	// 群聊（chat_type=1）：按 group_openid 寻址。
	group := json.RawMessage(`{
		"id":"int-2","type":11,"chat_type":1,"group_openid":"g1","group_member_openid":"mb1",
		"data":{"resolved":{"button_data":"d:{\"s\":\"s\",\"r\":\"r\",\"a\":false}"}}}`)
	if act, _, found := qqActionOf("b1", group); !found || act.Kind != "group" || act.ChatID != "g1" || act.SenderID != "mb1" {
		t.Fatalf("群聊点击 = %+v %v", act, found)
	}

	// 其它 type（快捷菜单 12、消息反馈…）不是我们能处理的动作，**不回执也不回包**。
	if _, _, found := qqActionOf("b1", mk(12, `"x"`, "")); found {
		t.Fatal("type=12 不该被当成按钮点击")
	}
	// 不是我们塞的 data（别人的键盘）：不认，绝不猜结论。
	if _, _, found := qqActionOf("b1", mk(11, `"other:payload"`, "")); found {
		t.Fatal("别人的按钮数据不该被当成审批")
	}
}

// 提问的选项按钮：点回来要带上 answers（`{问题原文: label}`），
// 否则回包只有 allow，模型一个答案都拿不到。
func TestQQActionCarriesAnswers(t *testing.T) {
	raw := json.RawMessage(`{
		"id":"int-3","type":11,"chat_type":2,"user_openid":"u1",
		"data":{"resolved":{"button_data":"a:{\"s\":\"s\",\"r\":\"r\",\"a\":true,\"ans\":{\"用哪个分支？\":\"main\"}}"}}}`)
	act, _, found := qqActionOf("b1", raw)
	if !found {
		t.Fatal("应当识别")
	}
	if act.Answers["用哪个分支？"] != "main" {
		t.Fatalf("answers = %+v", act.Answers)
	}
}

// 模型提问的卡片：选项变按钮，Allow 必须为 true（回答问题不是拒绝这次调用）。
func TestCardForAskQuestion(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	n := PermissionNotice{
		SessionID: "s1", RequestID: "r1",
		Questions: []AskQuestion{{
			Question: "用哪个分支？", Header: "分支", Options: []string{"main", "dev"},
		}},
	}
	card, ok := sup.cardFor(n, Bot{Label: "QQ"})
	if !ok {
		t.Fatal("单选题应当能发卡片")
	}
	if len(card.Buttons) != 2 {
		t.Fatalf("按钮数 = %d（每个选项一个）", len(card.Buttons))
	}
	for _, btn := range card.Buttons {
		if !btn.Allow {
			t.Fatalf("选项按钮的 Allow 必须为 true: %+v", btn)
		}
		if btn.Answers["用哪个分支？"] == "" {
			t.Fatalf("按钮要带上 answers: %+v", btn)
		}
	}
	if card.Buttons[0].Answers["用哪个分支？"] != "main" {
		t.Fatalf("第一个按钮应当对应第一个选项: %+v", card.Buttons[0])
	}
	if !strings.Contains(card.Body, "用哪个分支？") {
		t.Fatalf("卡片正文要带上题目: %q", card.Body)
	}

	// 多选题按钮表达不了：不发卡片（点一下只能表达一个选项，硬发出去只会得到半份答案）。
	multi := PermissionNotice{SessionID: "s1", RequestID: "r1", Questions: []AskQuestion{{
		Question: "要哪些？", Options: []string{"a", "b"}, MultiSelect: true,
	}}}
	if _, ok := sup.cardFor(multi, Bot{Label: "QQ"}); ok {
		t.Fatal("多选题不该发按钮卡片")
	}
	// 选项太多也一样。
	many := PermissionNotice{SessionID: "s1", RequestID: "r1", Questions: []AskQuestion{{
		Question: "选一个", Options: []string{"1", "2", "3", "4", "5", "6"},
	}}}
	if _, ok := sup.cardFor(many, Bot{Label: "QQ"}); ok {
		t.Fatal("选项超过上限不该发按钮卡片")
	}
	// 审批（不是提问）仍是允许 / 拒绝两个按钮。
	plain, ok := sup.cardFor(PermissionNotice{SessionID: "s", RequestID: "r", Title: "Bash"}, Bot{Label: "QQ"})
	if !ok || len(plain.Buttons) != 2 || !plain.Buttons[0].Allow || plain.Buttons[1].Allow {
		t.Fatalf("审批按钮 = %+v", plain.Buttons)
	}
	if len(plain.Buttons[0].Answers) != 0 {
		t.Fatal("审批按钮不该带 answers")
	}
}

// 提问卡片的几个选项按钮 **Allow 全是 true**：只按结论生成 id 的话它们会全叫
// 同一个名字，而平台要求同一键盘内的 id 唯一（重复会被拒，或点哪个都回来同一个）。
func TestQQButtonIDsAreUniquePerOption(t *testing.T) {
	card := Card{
		Title: "模型提问",
		Body:  "用哪个分支？",
		Buttons: []CardButton{
			{Text: "main", Allow: true, SessionID: "s", RequestID: "r", Answers: map[string]string{"用哪个分支？": "main"}},
			{Text: "dev", Allow: true, SessionID: "s", RequestID: "r", Answers: map[string]string{"用哪个分支？": "dev"}},
			{Text: "hotfix", Allow: true, SessionID: "s", RequestID: "r", Answers: map[string]string{"用哪个分支？": "hotfix"}},
		},
	}
	body := qqCardBody(card, "", "single")
	kb, _ := body["keyboard"].(map[string]any)
	content, _ := kb["content"].(map[string]any)
	rows, _ := content["rows"].([]any)
	row, _ := rows[0].(map[string]any)
	buttons, _ := row["buttons"].([]any)

	seen := map[string]bool{}
	for _, b := range buttons {
		bm, _ := b.(map[string]any)
		id, _ := bm["id"].(string)
		if id == "" {
			t.Fatal("按钮 id 不能为空")
		}
		if seen[id] {
			t.Fatalf("按钮 id 重复：%q（平台要求同一键盘内唯一）", id)
		}
		seen[id] = true
	}
	if len(seen) != 3 {
		t.Fatalf("三个选项应当有三个不同 id，实际 %d 个", len(seen))
	}
}

// 选项按钮的 **answers 必须写进 payload**：漏了它按钮点得动、回执也正常，
// 但模型拿不到任何答案（等于把题空着交上去）。
func TestQQOptionButtonCarriesAnswers(t *testing.T) {
	btn := CardButton{
		Text: "main", Allow: true, SessionID: "s", RequestID: "r",
		Answers: map[string]string{"用哪个分支？": "main"},
	}
	raw := qqButton(btn, 0)
	action, _ := raw["action"].(map[string]any)
	data, _ := action["data"].(string)
	i := strings.IndexByte(data, ':')
	var p qqButtonPayload
	if err := json.Unmarshal([]byte(data[i+1:]), &p); err != nil {
		t.Fatal(err)
	}
	if p.Answers["用哪个分支？"] != "main" {
		t.Fatalf("payload 里没有 answers: %+v", p)
	}

	// 审批按钮（没有 answers）不该凭空多出一个空 map。
	plain := qqButton(CardButton{Text: "允许", Allow: true, SessionID: "s", RequestID: "r"}, 0)
	pa, _ := plain["action"].(map[string]any)
	pd, _ := pa["data"].(string)
	j := strings.IndexByte(pd, ':')
	var pp qqButtonPayload
	if err := json.Unmarshal([]byte(pd[j+1:]), &pp); err != nil {
		t.Fatal(err)
	}
	if len(pp.Answers) != 0 {
		t.Fatalf("审批按钮不该带 answers: %+v", pp.Answers)
	}
}

// QQ 没有「编辑消息」，它的 UpdateCard 是「撤回 + 发一条结论」。所以**没有
// msgID 时也必须调用它**：结论是用户等的东西，撤回只是顺手。
// 飞书那边拿到空 msgID 会自己返回（PATCH 不了），所以统一不在这里判空。
func TestOnActionUpdatesCardWithoutMsgID(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.SetApprover(&fakeApprover{})
	sup.cards["r-1"] = pendingCard{
		bot:       Bot{ID: "b1", Platform: PlatformLark, Label: "飞书"},
		sessionID: "conv-1", chatID: "oc_dm", kind: "single",
		// msgID 为空：比如平台没回消息 id。
	}
	sup.OnAction(Action{ChatID: "oc_dm", Kind: "single", SessionID: "conv-1", RequestID: "r-1", Allow: true})
	fc.mu.Lock()
	n := len(fc.updated)
	fc.mu.Unlock()
	if n != 1 {
		t.Fatalf("没有 msgID 也要发结论，实际调用 %d 次", n)
	}
}

// 分支顺序：**能力检查必须在开关检查之前**。
//
// 反过来的话，开关没开的用户只会看到「请到 Web 端处理（去打开开关）」，完全
// 不知道这个平台本来就支持按钮——用户看到的现象就是「明明支持却一直只有文字」。
// 没能力才说「这个平台不支持」，有能力没开就说「去打开开关」，两句话必须分开。
func TestNotifyPermissionDistinguishesCapabilityFromSwitch(t *testing.T) {
	// 钉钉：没有卡片能力（它的按钮要先在卡片平台建模板）。
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w"},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "dm", "single", "老王", "", "conv-d", "u")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	if _, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-d", RequestID: "r"}); err != nil {
		t.Fatal(err)
	}
	fa.mu.Lock()
	sent := append([]string(nil), fa.sent...)
	fa.mu.Unlock()
	if len(sent) != 1 {
		t.Fatalf("应当发一条提醒，实际 %d", len(sent))
	}
	if strings.Contains(sent[0], "不支持") || !strings.Contains(sent[0], "单聊里审批") {
		t.Fatalf("钉钉现在支持文字审批，开关关着时应指出去打开「单聊里审批」: %q", sent[0])
	}

	// 飞书（有能力）+ 开关关着：要说「去打开开关」，不能说「不支持」。
	s2, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s2.Add(Bot{
		ID: "b2", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w"},
	}); err != nil {
		t.Fatal(err)
	}
	s2.SetBindingChat("b2", "dm", "single", "老王", "", "conv-l", "u")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup2 := NewSupervisor(s2, &fakeDeliverer{}, "", nil)
	if _, err := sup2.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-l", RequestID: "r"}); err != nil {
		t.Fatal(err)
	}
	fc.mu.Lock()
	sent2 := append([]string(nil), fc.sent...)
	fc.mu.Unlock()
	if len(sent2) != 1 {
		t.Fatalf("应当发一条提醒，实际 %d", len(sent2))
	}
	if strings.Contains(sent2[0], "这个平台不支持") {
		t.Fatalf("飞书是有能力的平台，不该说不支持: %q", sent2[0])
	}
	if !strings.Contains(sent2[0], "单聊里审批") {
		t.Fatalf("应当指出去打开那个开关: %q", sent2[0])
	}
}

// QQ 关闭帧必须把关闭码带进错误里，而不是一律 `return nil` 当成正常断开。
//
// 以前 `case wsClose: return nil` 把关闭码丢了：真正的拒绝（4013 无效 intents /
// 4014 无权限）被当成正常断开无限重连，排障时也看不出为什么断线；而偏离官方
// 口径的「首连失败就降级」反倒制造过一条假警报（见 qqIntentsFor）。
func TestQQCloseCodeClassification(t *testing.T) {
	mk := func(code uint16, reason string) []byte {
		b := []byte{byte(code >> 8), byte(code & 0xff)}
		return append(b, reason...)
	}
	// 没有关闭码（空帧 / 只有一个字节）按正常断开处理。
	if err := qqCloseError(nil); err != nil {
		t.Fatalf("空关闭帧应当返回 nil: %v", err)
	}
	if err := qqCloseError([]byte{0x0f}); err != nil {
		t.Fatalf("只有一个字节的关闭帧应当返回 nil: %v", err)
	}
	for _, code := range []uint16{4009, 4013, 4014, 4900} {
		err := qqCloseError(mk(code, "bye"))
		if err == nil {
			t.Fatalf("关闭码 %d 应当返回错误（让 supervisor 重连并记原因）", code)
		}
		if !strings.Contains(err.Error(), strconv.Itoa(int(code))) {
			t.Fatalf("错误里要带关闭码 %d: %v", code, err)
		}
		if !strings.Contains(err.Error(), "bye") {
			t.Fatalf("错误里要带关闭原因: %v", err)
		}
	}
	// 没带原因也要能出消息。
	if err := qqCloseError(mk(4014, "")); err == nil || !strings.Contains(err.Error(), "4014") {
		t.Fatalf("无原因的关闭帧也要带码: %v", err)
	}
}

// 被动回复按 `(msg_id, msg_seq)` 判重：同一个 id 的第二条回复必须换 seq，
// 否则被拒成 `40054005 消息被去重`。**seq 从 2 起**：平台把 1 当默认值。
func TestQQPassiveReplyIncrementsMsgSeq(t *testing.T) {
	first := qqMessageBody("第一条", "ROBOT1.0_seqtest", "single")
	if first["msg_seq"] != qqSeqBase {
		t.Fatalf("首条 seq = %v（应当从 %d 起）", first["msg_seq"], qqSeqBase)
	}
	second := qqMessageBody("第二条", "ROBOT1.0_seqtest", "single")
	if second["msg_seq"] == first["msg_seq"] {
		t.Fatalf("同一 id 的第二条回复必须换 seq，现在两条都是 %v", second["msg_seq"])
	}
	// 换一个 id 各自从 seqBase 开始。
	other := qqMessageBody("另一条", "ROBOT1.0_otherseq", "single")
	if other["msg_seq"] != qqSeqBase {
		t.Fatalf("不同 id 应当各自从 %d 起，得到 %v", qqSeqBase, other["msg_seq"])
	}
	// 卡片同样要带 seq（审批卡与文字回答共用同一个 id）。
	card := qqCardBody(Card{Title: "t", Body: "b"}, "ROBOT1.0_seqtest", "single")
	if card["msg_seq"] == nil {
		t.Fatal("卡片也必须带 msg_seq（否则与文字回答撞车被去重）")
	}
	// 主动消息（没有 id）不带 seq。
	if _, ok := qqMessageBody("主动", "", "single")["msg_seq"]; ok {
		t.Fatal("主动消息不该带 msg_seq")
	}
}

// **额度用尽后要改发主动消息**，不能再硬带 msg_id：平台会把超次数的回复整条
// 拒掉（`40034128`），而用户那边表现为「机器人不回我」。
func TestQQPassiveBudgetExhaustedFallsBackToActive(t *testing.T) {
	id := "ROBOT1.0_budget"
	// 单聊额度是 4 次。
	for i := 0; i < qqC2CReplies; i++ {
		body := qqMessageBody("第几条", id, "single")
		if body["msg_id"] != id {
			t.Fatalf("第 %d 次应当还是被动回复", i+1)
		}
	}
	// 第 5 次：额度用尽，不再挂 msg_id（改走主动消息）。
	over := qqMessageBody("超额", id, "single")
	if _, ok := over["msg_id"]; ok {
		t.Fatalf("额度用尽后不该再带 msg_id（会被平台拒掉整条）: %+v", over)
	}
	if _, ok := over["msg_seq"]; ok {
		t.Fatal("主动消息不该带 msg_seq")
	}
}

// 群聊与单聊的额度不同（群 5 次、单聊 4 次）。
func TestQQWindowForDiffersByChatKind(t *testing.T) {
	gw, gr := qqWindowFor("group")
	cw, cr := qqWindowFor("single")
	if gr != qqGroupReplies || cr != qqC2CReplies {
		t.Fatalf("额度 = 群 %d / 单聊 %d", gr, cr)
	}
	// 群聊窗口只有 5 分钟，单聊 60 分钟。
	if gw >= cw {
		t.Fatalf("群聊窗口应当短于单聊：%v vs %v", gw, cw)
	}
}

// 点按钮之后的结论消息要用 **event_id** 做被动回复（平台允许用事件 id 代替
// msg_id 回复一次互动）。不带的话结论就是主动消息——主动额度极紧（未认证
// 5/qps 且 30/qpm），「点了没反应」多半是那条被频控吞了。
func TestQQActionCarriesEventID(t *testing.T) {
	raw := json.RawMessage(`{
		"id":"int-abc","type":11,"chat_type":2,"user_openid":"u1",
		"data":{"resolved":{"button_data":"b0:{\"s\":\"s\",\"r\":\"r\",\"a\":true}"}}}`)
	act, interactionID, found := qqActionOf("b1", raw)
	if !found {
		t.Fatal("应当识别")
	}
	// event id 有两个用途：回执路径用 interactionID，结论消息用 Action.EventID。
	if interactionID != "int-abc" || act.EventID != "int-abc" {
		t.Fatalf("event id = %q / %q", interactionID, act.EventID)
	}
}

// 超长正文必须**先截断再发**：飞书的 post 上限是 30KB，超了平台拒绝整条消息，
// 用户什么都收不到（agent 一轮回答经常超过这个数）。
func TestLarkPostContentTruncates(t *testing.T) {
	long := strings.Repeat("这是一段很长的回答内容。", 4000) // 远超 28KB
	body := larkPostContent(long)
	zh, _ := body["zh_cn"].(map[string]any)
	paras, _ := zh["content"].([]any)
	joined := ""
	for _, p := range paras {
		seg, _ := p.([]any)[0].(map[string]any)
		joined += seg["content"].(string)
	}
	if len(joined) > larkPostMaxBytes+200 {
		t.Fatalf("截断后仍有 %d 字节，超过平台上限", len(joined))
	}
	// 必须告诉用户被截断了、去哪儿看全文。
	if !strings.Contains(joined, "完整回答见 Web 端") {
		t.Fatalf("截断处缺说明: %q", joined[len(joined)-80:])
	}
	// 截断不能切在半个汉字上（那会送出无效 UTF-8）。
	if !utf8.ValidString(joined) {
		t.Fatal("截断切断了 UTF-8 序列")
	}
}

// **每一个 DATA 帧都要单独 ACK**，不能等分片重组完再拿最后一帧去 ACK：
// 平台按帧计确认，前面几帧收不到 ACK 就会被当作没送到、反复重推。
//
// 这里钉住 ACK 与重组解耦这件事：重组用的帧带 message_id/sum/seq，
// 而 ACK 回写必须保留这些（平台靠它们对上号）。
func TestLarkAckPerFragmentFrame(t *testing.T) {
	// 一个分片帧：ACK 回写后 message_id / sum / seq 必须原样保留，另加 biz_rt。
	f := larkFrame{
		SeqID:  3,
		Method: larkMethodData,
		Headers: []larkHeader{
			{Key: larkHeaderType, Value: larkTypeEvent},
			{Key: larkHeaderMessageID, Value: "m-9"},
			{Key: larkHeaderSum, Value: "3"},
			{Key: larkHeaderSeq, Value: "1"},
		},
		Payload: []byte(`{"schema":"2.0"}`),
	}
	ack := f.withHeader(larkHeaderBizRT, "0")
	ack.Payload = larkAckBody(200, nil)
	if ack.get(larkHeaderMessageID) != "m-9" || ack.get(larkHeaderSum) != "3" || ack.get(larkHeaderSeq) != "1" {
		t.Fatalf("分片信息在 ACK 里丢了: %+v", ack.Headers)
	}
	if ack.get(larkHeaderBizRT) != "0" {
		t.Fatal("ACK 必须带 biz_rt")
	}
	if ack.SeqID != 3 || ack.Method != larkMethodData {
		t.Fatalf("ACK 应当是原帧回写: %+v", ack)
	}
}

// 卡片帧同样要 ACK（漏了平台会一直重推同一次点击）。带 toast 的那条是**追加**
// 一次回写，不是替代——第一次空 ACK 已经保证了「收到了」。
func TestLarkCardFrameAcked(t *testing.T) {
	f := larkFrame{
		Method:  larkMethodData,
		Headers: []larkHeader{{Key: larkHeaderType, Value: larkTypeCard}},
	}
	ack := f.withHeader(larkHeaderBizRT, "0")
	ack.Payload = larkAckBody(200, nil)
	if ack.get(larkHeaderType) != larkTypeCard {
		t.Fatal("卡片 ACK 应当保留 type")
	}
	// 带 toast 的那条：data 是 base64 的 JSON。
	withToast := larkAckBody(200, map[string]any{"toast": map[string]string{"type": "success", "content": "已允许"}})
	var body map[string]any
	if err := json.Unmarshal(withToast, &body); err != nil {
		t.Fatal(err)
	}
	if body["data"] == nil {
		t.Fatal("带 toast 的 ACK 应当有 data 字段")
	}
}
