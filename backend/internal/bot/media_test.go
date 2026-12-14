// 入站媒体：解析（只记描述）→ 取字节 → 折成附件，以及取不到时的提示。
//
// 这些用例守的是「发图没反应」那一类故障：任何一处静默丢弃都会让用户看不到
// 任何线索，而日志里往往也是安静的。
package bot

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

// --- 解析：三个平台都要把媒体描述带出来 -----------------------------------------

// 钉钉：三种形状（picture / file / richText）都要解出 downloadCode。
func TestDingtalkContentOfExtractsMedia(t *testing.T) {
	// 纯图片：正文为空、媒体一条。**以前这条消息整条被丢掉**。
	text, media := dingtalkContentOf(dingtalkMessage{
		MsgType: "picture", DownloadCode: "dc-1", RobotCode: "ding-code",
	})
	if text != "" || len(media) != 1 {
		t.Fatalf("图片消息 = %q %+v", text, media)
	}
	if m := media[0]; m.Kind != MediaImage || m.DownloadCode != "dc-1" || m.RobotCode != "ding-code" {
		t.Fatalf("图片媒体 = %+v", m)
	}

	// 文件：要带上 fileName（提示里要用它）。
	_, media = dingtalkContentOf(dingtalkMessage{
		MsgType: "file", DownloadCode: "dc-2", FileName: "报表.csv", RobotCode: "rc",
	})
	if len(media) != 1 || media[0].Kind != MediaFile || media[0].Name != "报表.csv" {
		t.Fatalf("文件媒体 = %+v", media)
	}

	// 富文本：文字与图片混排，顺序要保住（文字拼正文、图片进媒体）。
	var rich dingtalkMessage
	rich.MsgType = "richText"
	rich.RobotCode = "rc"
	rich.Content.RichText = []dingtalkRichItem{
		{Text: "@机器人 看下这张图"},
		{DownloadCode: "dc-3", Type: "picture"},
		{Text: "谢谢"},
	}
	text, media = dingtalkContentOf(rich)
	if text != "看下这张图\n谢谢" {
		t.Fatalf("富文本正文 = %q（@ 前缀要去掉、段落要换行）", text)
	}
	if len(media) != 1 || media[0].DownloadCode != "dc-3" {
		t.Fatalf("富文本里的图片 = %+v", media)
	}

	// 语音 / 视频：**不进 Media**（没有进对话的路，收进来只是白下载）。
	_, media = dingtalkContentOf(dingtalkMessage{MsgType: "audio", DownloadCode: "dc-4"})
	if len(media) != 0 {
		t.Fatalf("语音不该收成媒体: %+v", media)
	}
}

// QQ：图片与文件都在 `attachments[]` 里，`content` 是空串——这正是「发图没反应」
// 与「引用文件收不到」的来源。
func TestQQInboundExtractsImageAttachments(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"id":           "m1",
		"content":      "",
		"group_openid": "g1",
		"attachments": []map[string]any{
			{"url": "https://cdn.example/a.png", "filename": "a.png", "content_type": "image/png", "size": 1234},
			{"url": "https://cdn.example/v.mp4", "content_type": "video/mp4"},
			{"url": "https://cdn.example/f.zip", "content_type": "file"},
		},
	})
	in, ok := qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", raw)
	if !ok {
		t.Fatal("纯图片消息应当进对话（以前按正文为空判无效）")
	}
	// 图片与文件都收；视频不收（没有进对话的路，且体积大得多）。
	if len(in.Media) != 2 {
		t.Fatalf("应当收图片 + 文件两条，实际 = %+v", in.Media)
	}
	if m := in.Media[0]; m.URL != "https://cdn.example/a.png" || m.MediaType != "image/png" || m.Kind != MediaImage {
		t.Fatalf("图片媒体 = %+v", m)
	}
	if m := in.Media[1]; m.Kind != MediaFile || m.Name != "file" {
		t.Fatalf("群文件媒体 = %+v", m)
	}
	// 只有视频、没有正文也没有文件：仍然不投递（没有能进对话的内容）。
	onlyVideo, _ := json.Marshal(map[string]any{
		"id": "m2", "group_openid": "g1",
		"attachments": []map[string]any{{"url": "https://cdn.example/v.mp4", "content_type": "video/mp4"}},
	})
	if _, ok := qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", onlyVideo); ok {
		t.Fatal("只有不支持的附件时不该投递")
	}
}

// 飞书富文本（post）：段落里的图片与文件都要收，文本节点拼回正文。
func TestLarkPostExtractsMedia(t *testing.T) {
	raw := `{
		"title": "构建结果",
		"content": [
			[{"tag":"text","text":"看下这个 "},{"tag":"img","image_key":"img_1"}],
			[{"tag":"text","text":"日志在附件"}]
		]
	}`
	text, media := larkContentOf("post", raw, "om_9", nil)
	if text != "看下这个\n日志在附件" {
		t.Fatalf("正文 = %q", text)
	}
	if len(media) != 1 || media[0].FileKey != "img_1" || media[0].MessageID != "om_9" {
		t.Fatalf("富文本里的图片 = %+v", media)
	}
}

// 语言包装：读取类接口返回的 post 会按 `zh_cn` 包一层，接收事件是裸的。
// 只认一种的话，另一种形状的富文本会**整条收不到**（不报错，见坑库 bots.md）。
func TestLarkPostAcceptsLocaleWrapper(t *testing.T) {
	raw := `{
		"zh_cn": {
			"title": "周报",
			"content": [[{"tag":"text","text":"进度 80%"},{"tag":"img","image_key":"img_2"}]]
		}
	}`
	text, media := larkContentOf("post", raw, "om_10", nil)
	if text != "进度 80%" {
		t.Fatalf("带语言包装的正文 = %q", text)
	}
	if len(media) != 1 || media[0].FileKey != "img_2" || media[0].MessageID != "om_10" {
		t.Fatalf("带语言包装的图片 = %+v", media)
	}
}

// 钉钉图片消息的两个下载码字段名。
//
// **只认 `downloadCode` 的代价是整条消息消失**：拿不到码 → Media 为空 → 正文也是空
// → `handleInbound` 判「没有内容」丢掉，日志一片安静。症状就是「单聊发图不能唤醒对话」。
// 平台按场景给其中一个名字，所以两个都要认。
func TestDingtalkPictureDownloadCodeFieldNames(t *testing.T) {
	cases := []struct {
		name string
		msg  dingtalkMessage
	}{
		{"downloadCode", dingtalkMessage{MsgType: "picture", DownloadCode: "dc-a"}},
		{"pictureDownloadCode", dingtalkMessage{MsgType: "picture", PictureDownloadCode: "dc-b"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			text, media := dingtalkContentOf(c.msg)
			if text != "" {
				t.Fatalf("纯图片消息不该有正文: %q", text)
			}
			if len(media) != 1 {
				t.Fatalf("图片消息必须解出媒体（否则整条被当成空消息丢掉）: %+v", media)
			}
			if media[0].Kind != MediaImage || media[0].DownloadCode == "" {
				t.Fatalf("媒体 = %+v", media[0])
			}
		})
	}
	// 两个都空：确实没有媒体，返回空是正确行为。
	if _, media := dingtalkContentOf(dingtalkMessage{MsgType: "picture"}); len(media) != 0 {
		t.Fatalf("没有下载码时不该凭空造媒体: %+v", media)
	}
}

// 引用图片：`msgtype` 是 text，被引用的图在 `text.repliedMsg` 里。
//
// 这是「群聊里引用图片 @机器人 收不到图」的成因：只读 `text.content` 的话，模型
// 只拿到「这张图片是什么问题？」这句话，图整个丢了。
// 样本取自真实回调（AstrBot #9463 的脱敏结构）。
func TestDingtalkReplyCarriesQuotedImage(t *testing.T) {
	var m dingtalkMessage
	raw := `{
		"conversationId": "cid", "conversationType": "2", "msgId": "m1",
		"robotCode": "robot-code", "msgtype": "text",
		"text": {
			"content": "这张图片是什么问题？",
			"isReplyMsg": true,
			"repliedMsg": {
				"msgType": "picture", "msgId": "quoted-1",
				"senderNick": "张三",
				"content": {"downloadCode": "quoted-dc"}
			}
		}
	}`
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatal(err)
	}
	text, media := dingtalkContentOf(m)
	if len(media) != 1 {
		t.Fatalf("引用图片必须解出媒体（否则模型只看到半句话）: %+v", media)
	}
	if m2 := media[0]; m2.Kind != MediaImage || m2.DownloadCode != "quoted-dc" || m2.RobotCode != "robot-code" {
		t.Fatalf("被引用的图片 = %+v", m2)
	}
	// 正文要保住用户问的那句话（引用说明是追加，不是替换）。
	if !strings.Contains(text, "这张图片是什么问题？") {
		t.Fatalf("用户的问题丢了: %q", text)
	}

	// 引用文本：内容要作为上下文带进来，而不是被丢掉。
	var textReply dingtalkMessage
	rawText := `{
		"msgtype": "text",
		"text": {
			"content": "能详细说说吗",
			"isReplyMsg": true,
			"repliedMsg": {"msgType": "text", "content": "这个产品接入了哪些模型？"}
		}
	}`
	if err := json.Unmarshal([]byte(rawText), &textReply); err != nil {
		t.Fatal(err)
	}
	text, media = dingtalkContentOf(textReply)
	if len(media) != 0 {
		t.Fatalf("引用文本不该造出媒体: %+v", media)
	}
	if !strings.Contains(text, "这个产品接入了哪些模型？") || !strings.Contains(text, "能详细说说吗") {
		t.Fatalf("引用上下文丢了: %q", text)
	}

	// 引用文件：要带上文件名与下载码（走文本文件那条路）。
	var fileReply dingtalkMessage
	rawFile := `{
		"msgtype": "text",
		"robotCode": "rc",
		"text": {
			"content": "这份日志哪一行报错",
			"isReplyMsg": true,
			"repliedMsg": {
				"msgType": "file",
				"content": {"fileName": "build.log", "downloadCode": "file-dc"}
			}
		}
	}`
	if err := json.Unmarshal([]byte(rawFile), &fileReply); err != nil {
		t.Fatal(err)
	}
	_, media = dingtalkContentOf(fileReply)
	if len(media) != 1 || media[0].Kind != MediaFile || media[0].Name != "build.log" {
		t.Fatalf("被引用的文件 = %+v", media)
	}
}

// 引用富文本里的图片：图片在 `repliedMsg.content.richText`。
func TestDingtalkReplyCarriesQuotedRichText(t *testing.T) {
	var m dingtalkMessage
	raw := `{
		"msgtype": "text",
		"robotCode": "rc",
		"text": {
			"content": "这里怎么了",
			"isReplyMsg": true,
			"repliedMsg": {
				"msgType": "richText",
				"content": {"richText": [
					{"text": "部署失败了"},
					{"downloadCode": "rt-dc", "type": "picture"}
				]}
			}
		}
	}`
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatal(err)
	}
	text, media := dingtalkContentOf(m)
	if len(media) != 1 || media[0].DownloadCode != "rt-dc" {
		t.Fatalf("引用富文本里的图片 = %+v", media)
	}
	if !strings.Contains(text, "部署失败了") {
		t.Fatalf("引用富文本的文字丢了: %q", text)
	}
}

// QQ 引用消息：`content` 常常只有一个空格，内容全在 `msg_elements[]` 里。
//
// 用户报的「群聊引用对话 @机器人、不附带额外消息就不触发」就是它：只读 `content`
// 时正文为空、`attachments` 也为空，整条被判「空消息」丢掉。
// 样本取自官方文档的引用消息示例（示例 3）与 pi-qqbot 的真机记录。
func TestQQInboundQuoteWithoutOwnText(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"id":           "m-quote",
		"content":      " ", // ← 用户没打任何字
		"group_openid": "g1",
		"message_type": 103,
		"msg_elements": []map[string]any{
			{"content": "今天的学习计划已完成", "message_type": 0},
		},
	})
	in, ok := qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", raw)
	if !ok {
		t.Fatal("引用 @ 机器人（不附带正文）必须能进对话")
	}
	if !strings.Contains(in.Text, "今天的学习计划已完成") {
		t.Fatalf("被引用的正文丢了: %q", in.Text)
	}

	// 引用里带图片：附件要一起带进来（用户「引用一张图 + @机器人」的用法）。
	rawImg, _ := json.Marshal(map[string]any{
		"id":           "m-quote-img",
		"content":      "",
		"group_openid": "g1",
		"message_type": 103,
		"msg_elements": []map[string]any{
			{
				"content":      "",
				"message_type": 0,
				"attachments": []map[string]any{
					{"url": "https://cdn.example/q.png", "content_type": "image/png", "filename": "q.png"},
				},
			},
		},
	})
	in, ok = qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", rawImg)
	if !ok {
		t.Fatal("引用图片必须能进对话")
	}
	if len(in.Media) != 1 || in.Media[0].URL != "https://cdn.example/q.png" {
		t.Fatalf("被引用的图片 = %+v", in.Media)
	}

	// 引用 + 自己的正文：两段都要在（用户问的那句不能被引用顶掉）。
	rawBoth, _ := json.Marshal(map[string]any{
		"id":           "m-both",
		"content":      "<@!123> 这张图里是什么",
		"group_openid": "g1",
		"message_type": 103,
		"msg_elements": []map[string]any{{"content": "一张风景照", "message_type": 0}},
	})
	in, ok = qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", rawBoth)
	if !ok {
		t.Fatal("引用 + 正文应当能进对话")
	}
	if !strings.Contains(in.Text, "这张图里是什么") || !strings.Contains(in.Text, "一张风景照") {
		t.Fatalf("正文与引用要都在: %q", in.Text)
	}
}

// 钉钉图片拿不到下载码时**仍然要进对话**（给一句占位），不能整条丢掉。
//
// 这是「单聊只发图片不能触发回复」的最后一道兜底：即使平台没给码（字段名又变了、
// 或这条消息类型就不带码），也要让这一轮跑起来，而不是静默消失。
func TestDingtalkPictureWithoutDownloadCodeStillDelivers(t *testing.T) {
	text, media := dingtalkContentOf(dingtalkMessage{MsgType: "picture"})
	if len(media) != 0 {
		t.Fatalf("没有下载码时不该凭空造媒体: %+v", media)
	}
	if strings.TrimSpace(text) == "" {
		t.Fatal("没有下载码时也要有一句占位，否则整条消息会被判「没有内容」丢掉")
	}
}

// --- 折成附件：类型与体积是两道闸 -----------------------------------------------

func TestToAttachmentTypeAndSize(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 64))
	att, note := toAttachment(Media{Kind: MediaImage, Name: "a.png"}, png, "", 0)
	if note != "" {
		t.Fatalf("正常图片不该有提示: %q", note)
	}
	if att.MediaType != "image/png" || len(att.Data) != len(png) {
		t.Fatalf("附件 = %+v", att)
	}

	// 超 5MB 的图：**给一句人话**，不是静默丢掉。
	big := make([]byte, MaxInboundImageBytes+1)
	copy(big, png)
	_, note = toAttachment(Media{Kind: MediaImage, Name: "huge.png"}, big, "image/png", 0)
	if !strings.Contains(note, "超过 5MB") || !strings.Contains(note, "huge.png") {
		t.Fatalf("超大图片的提示 = %q", note)
	}

	// 文本文件：能按 UTF-8 解码才收。
	if _, note := toAttachment(Media{Kind: MediaFile, Name: "a.txt"}, []byte("hello"), "text/plain", 0); note != "" {
		t.Fatalf("文本文件不该被拒: %q", note)
	}
	if _, note := toAttachment(Media{Kind: MediaFile, Name: "a.bin"}, []byte{0xff, 0xfe, 0x00}, "text/plain", 0); !strings.Contains(note, "UTF-8") {
		t.Fatalf("非 UTF-8 的提示 = %q", note)
	}

	// 语音 / 视频明确说「暂不支持」，而不是含糊的「不支持的类型」。
	if _, note := toAttachment(Media{Kind: MediaFile, Name: "v.mp4"}, []byte("x"), "video/mp4", 0); !strings.Contains(note, "暂不支持视频") {
		t.Fatalf("视频的提示 = %q", note)
	}

	// 总预算：一条消息 10MB。
	if _, note := toAttachment(Media{Kind: MediaImage, Name: "b.png"}, png, "image/png", MaxInboundTotalBytes-1); !strings.Contains(note, "10MB") {
		t.Fatalf("超出总预算的提示 = %q", note)
	}
}

// --- 投递：取到的进附件，取不到的进正文 -----------------------------------------

type mediaAdapter struct {
	fakeAdapter
	// fetch 按 DownloadCode 返回字节（或错误）；没列出的就是取不到。
	fetch map[string][]byte
	typ   string
}

func (a *mediaAdapter) FetchMedia(_ context.Context, _ Bot, m Media) ([]byte, string, error) {
	data, ok := a.fetch[m.DownloadCode]
	if !ok {
		return nil, "", errors.New("下载失败（404）")
	}
	return data, a.typ, nil
}

func TestSupervisorFetchesMediaIntoAttachments(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "app", Secret: "sec",
		Defaults: BotDefaults{Workspace: "/w/proj", PermissionMode: "readOnly"},
	}); err != nil {
		t.Fatal(err)
	}
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	ad := &mediaAdapter{fetch: map[string][]byte{"dc-ok": png}, typ: "image/png"}
	registerAdapter(PlatformDingtalk, ad)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	gotC := make(chan DeliverRequest, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		return DeliverResult{SessionID: "c1", ConversationID: "c1"}, nil
	}}, "", nil)

	// 一句正文 + 一张取得到的图 + 一张取不到的图。
	sup.handleInbound(s.List()[0], Inbound{
		ChatID: "cid", Kind: "single", MsgID: "m1", Text: "看下这两张",
		Media: []Media{
			{Kind: MediaImage, Name: "ok.png", DownloadCode: "dc-ok"},
			{Kind: MediaImage, Name: "gone.png", DownloadCode: "dc-gone"},
		},
	})

	select {
	case req := <-gotC:
		if len(req.Attachments) != 1 || req.Attachments[0].MediaType != "image/png" {
			t.Fatalf("取到的图应当进附件: %+v", req.Attachments)
		}
		// 取不到的那条要**说清楚**，否则用户看到的是「发了图没反应」。
		if !strings.Contains(req.Text, "gone.png") || !strings.Contains(req.Text, "404") {
			t.Fatalf("取不到时正文里要有原因: %q", req.Text)
		}
		if !strings.HasPrefix(req.Text, "看下这两张") {
			t.Fatalf("原正文要保住: %q", req.Text)
		}
	default:
		t.Fatal("应当被投递")
	}
}

// 纯图片消息且**取成功了**：正文是空串，但必须照样投递。
//
// 这是 IM 里最常见的用法（用户只发一张截图），也是最容易写成「判成没有内容、
// 静默丢掉」的一处：`Text == ""` 与「没有可投的内容」不是一回事。
func TestSupervisorMediaOnlyWithFetchedImage(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "app", Secret: "sec",
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 16))
	registerAdapter(PlatformDingtalk, &mediaAdapter{fetch: map[string][]byte{"dc": png}, typ: "image/png"})
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	gotC := make(chan DeliverRequest, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		return DeliverResult{SessionID: "c1", ConversationID: "c1"}, nil
	}}, "", nil)
	sup.handleInbound(s.List()[0], Inbound{
		ChatID: "cid", Kind: "single", MsgID: "m3",
		Media: []Media{{Kind: MediaImage, Name: "shot.png", DownloadCode: "dc"}},
	})
	select {
	case req := <-gotC:
		if len(req.Attachments) != 1 {
			t.Fatalf("图片应当进附件: %+v", req.Attachments)
		}
		if strings.TrimSpace(req.Text) != "" {
			t.Fatalf("纯图片消息不该凭空多出正文: %q", req.Text)
		}
	default:
		t.Fatal("纯图片消息（取成功）必须投递——这是最常见的用法")
	}
}

// 纯媒体消息但全都取不到：提示本身就是正文（CLI 不收空消息）。
func TestSupervisorMediaOnlyMessageHasText(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "app", Secret: "sec",
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	// 适配器不实现 Fetcher：走「这个平台不支持」那条分支。
	registerAdapter(PlatformDingtalk, &fakeAdapter{runC: make(chan struct{}, 1)})
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	gotC := make(chan DeliverRequest, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		return DeliverResult{SessionID: "c1", ConversationID: "c1"}, nil
	}}, "", nil)
	sup.handleInbound(s.List()[0], Inbound{
		ChatID: "cid", Kind: "single", MsgID: "m2",
		Media: []Media{{Kind: MediaImage, Name: "a.png", DownloadCode: "dc"}},
	})
	select {
	case req := <-gotC:
		if strings.TrimSpace(req.Text) == "" {
			t.Fatal("纯媒体消息也要有正文（CLI 不收空消息）")
		}
		if !strings.Contains(req.Text, "暂不支持") {
			t.Fatalf("不支持时要说清楚原因: %q", req.Text)
		}
	default:
		t.Fatal("应当被投递")
	}
}

// 飞书富文本里的 `at` 节点：**接收侧 `text` 是空的，姓名在 `user_name`**。
//
// 官方「接收消息内容结构」：`at` 节点的 `user_id` 是 `@_user_1` 这种序号，
// 姓名在 `user_name`，`text` 不返回。只取 `text` 的话，句子会缺一块
// （「请 看一下」——被 @ 的人变成空串），而且不报错。
func TestLarkPostRendersAtNode(t *testing.T) {
	raw := `{
		"content": [[
			{"tag":"text","text":"请 "},
			{"tag":"at","user_id":"@_user_1","user_name":"张三"},
			{"tag":"text","text":" 看一下"}
		]]
	}`
	text, _ := larkContentOf("post", raw, "om_1", nil)
	if !strings.Contains(text, "@张三") {
		t.Fatalf("at 节点要渲染出姓名: %q", text)
	}
	// 没有 user_name 时退回 user_id，而不是留空。
	rawNoName := `{"content":[[{"tag":"at","user_id":"@_user_2"}]]}`
	text, _ = larkContentOf("post", rawNoName, "om_2", nil)
	if !strings.Contains(text, "@_user_2") {
		t.Fatalf("没有姓名时至少要有 id: %q", text)
	}
}

// 飞书文件消息带 `file_name`（官方「接收消息内容结构」的 file 示例）。
func TestLarkFileCarriesName(t *testing.T) {
	raw := `{"file_key":"file_v2_abc","file_name":"test.txt"}`
	text, media := larkContentOf("file", raw, "om_3", nil)
	if text != "" || len(media) != 1 {
		t.Fatalf("文件消息 = %q %+v", text, media)
	}
	if media[0].Name != "test.txt" || media[0].Kind != MediaFile || media[0].FileKey != "file_v2_abc" {
		t.Fatalf("文件媒体 = %+v", media[0])
	}
}

// 钉钉 `msgtype` 缺失但顶层带下载码：这是媒体消息，不能按纯文本解。
//
// 只按 text 解的话媒体被悄悄丢掉，而正文恰好也是空 → 整条消息消失。
func TestDingtalkMissingMsgTypeWithDownloadCode(t *testing.T) {
	text, media := dingtalkContentOf(dingtalkMessage{DownloadCode: "dc-x"})
	if len(media) != 1 || media[0].DownloadCode != "dc-x" {
		t.Fatalf("msgtype 缺失时也要认出媒体: %+v", media)
	}
	if text != "" {
		t.Fatalf("没有正文时不该编出正文: %q", text)
	}
	// 纯文本消息（没有下载码）不受影响。
	text, media = dingtalkContentOf(dingtalkMessage{Text: dingtalkText{Content: "你好"}})
	if media != nil || text != "你好" {
		t.Fatalf("纯文本 = %q %+v", text, media)
	}
}

// QQ 群文件：`content_type` 是裸的 `file`（没有 MIME 前缀），不能按前缀一刀切。
//
// 只挑 `image/` 的话，用户发来的文档会被整条丢掉——**引用一条文件消息时模型
// 收不到**就是它。官方「富媒体」文档：文件支持任意格式、上限 200MB。
func TestQQFileAttachmentIsKept(t *testing.T) {
	atts := []qqAttachment{
		{URL: "https://cdn.example/doc.pdf", FileName: "报告.pdf", ContentType: "file"},
		{URL: "https://cdn.example/pic.png", FileName: "a.png", ContentType: "image/png"},
		{URL: "https://cdn.example/v.mp4", ContentType: "video/mp4"},
		{URL: "https://cdn.example/a.silk", ContentType: "voice"},
	}
	media := qqMediaOf(atts)
	if len(media) != 2 {
		t.Fatalf("应当收图片 + 文件两条，实际 %d: %+v", len(media), media)
	}
	if media[0].Kind != MediaFile || media[0].Name != "报告.pdf" {
		t.Fatalf("群文件 = %+v", media[0])
	}
	// **MediaType 留空**：`file` 不含类型信息，交给字节嗅探。
	if media[0].MediaType != "" {
		t.Fatalf("file 附件不该带假 MIME: %q", media[0].MediaType)
	}
	if media[1].Kind != MediaImage || media[1].MediaType != "image/png" {
		t.Fatalf("图片 = %+v", media[1])
	}
}

// 引用里的文件同样要收（`msg_elements[].attachments`）。
func TestQQQuotedFileAttachment(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"id":           "m-qf",
		"content":      "",
		"group_openid": "g1",
		"message_type": 103,
		"msg_elements": []map[string]any{{
			"attachments": []map[string]any{
				{"url": "https://cdn.example/日志.log", "filename": "日志.log", "content_type": "file"},
			},
		}},
	})
	in, ok := qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", raw)
	if !ok {
		t.Fatal("引用文件必须能进对话")
	}
	if len(in.Media) != 1 || in.Media[0].Kind != MediaFile || in.Media[0].Name != "日志.log" {
		t.Fatalf("被引用的文件 = %+v", in.Media)
	}
}

// **PDF 走 8MB 那道闸，不是 1MB**。
//
// `case` 是顺序求值的，而 PDF 也属于 MediaFile：把它排在「普通文件」后面时，
// 1.5MB 的 PDF 会落到「超过 1MB」那条——给 PDF 留的 8MB 额度永远用不到。
// 实测踩过：用户发来 1.5MB 的论文，界面回「超过 1MB 未随消息发送」。
func TestPDFUsesEightMegabyteLimit(t *testing.T) {
	pdf := append([]byte("%PDF-1.4\n"), make([]byte, 1_500_000)...)
	att, note := toAttachment(Media{Kind: MediaFile, Name: "论文.pdf"}, pdf, "", 0)
	if note != "" {
		t.Fatalf("1.5MB 的 PDF 不该被拒: %q", note)
	}
	if att.MediaType != "application/pdf" {
		t.Fatalf("PDF 类型判丢了: %q", att.MediaType)
	}

	// 超过 8MB 才拒，且提示说的是 8MB。
	big := append([]byte("%PDF-1.4\n"), make([]byte, MaxInboundPDFBytes+1)...)
	_, note = toAttachment(Media{Kind: MediaFile, Name: "big.pdf"}, big, "", 0)
	if !strings.Contains(note, "8MB") {
		t.Fatalf("超大 PDF 的提示 = %q（应当说 8MB，不是 1MB）", note)
	}

	// 普通文本文件仍然是 1MB 那道闸。
	txt := append([]byte("hello"), make([]byte, MaxInboundFileBytes)...)
	_, note = toAttachment(Media{Kind: MediaFile, Name: "a.txt"}, txt, "", 0)
	if !strings.Contains(note, "1MB") {
		t.Fatalf("超大的文本文件应当按 1MB 拒: %q", note)
	}
}
