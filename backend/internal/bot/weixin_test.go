package bot

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 微信凭据只有 bot_token：扫码之后 AppID / Secret 都是空也能存（新建时还没扫码）。
func TestWeixinBotAllowsEmptyCredentials(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.Add(Bot{ID: "w1", Platform: PlatformWeixin, Label: "微信"})
	if err != nil {
		t.Fatalf("新建微信机器人不该要求 AppID / Secret: %v", err)
	}
	if b.AppID != "" || b.Secret != "" {
		t.Fatalf("凭据应为空: %+v", b)
	}
	// 两条都没有凭据的微信机器人不能互相撞「AppID 重复」。
	if _, err := s.Add(Bot{ID: "w2", Platform: PlatformWeixin, Label: "微信2"}); err != nil {
		t.Fatalf("第二条空凭据微信机器人: %v", err)
	}
}

// 扫码拿到的凭据要能写回机器人（只动 AppID / Secret，不碰名称与默认设置）。
func TestWeixinSetCredentialsKeepsOtherFields(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "w1", Platform: PlatformWeixin, Label: "微信",
		Defaults: BotDefaults{Workspace: "/w/proj", PermissionMode: "readOnly"},
	}); err != nil {
		t.Fatal(err)
	}
	got, err := s.SetWeixinCredentials("w1", "abc@im.bot", "bot-token-xyz")
	if err != nil {
		t.Fatalf("写回凭据: %v", err)
	}
	if got.AppID != "abc@im.bot" || got.Secret != "bot-token-xyz" {
		t.Fatalf("凭据没写进去: %+v", got)
	}
	if got.Label != "微信" || got.Defaults.Workspace != "/w/proj" || got.Defaults.PermissionMode != "readOnly" {
		t.Fatalf("其它字段被动了: %+v", got)
	}
	// 凭据不全要拒绝。
	if _, err := s.SetWeixinCredentials("w1", "", "tok"); err == nil {
		t.Fatal("空 AppID 应被拒")
	}
	// 同一个 ilink_bot_id 不能绑到两条机器人上。
	if _, err := s.Add(Bot{ID: "w2", Platform: PlatformWeixin, Label: "微信2"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetWeixinCredentials("w2", "abc@im.bot", "other"); err == nil {
		t.Fatal("重复的 ilink_bot_id 应被拒")
	}
}

// 编辑微信机器人时留空凭据框 = 不改凭据（编辑表单里根本没有这两个框）。
func TestWeixinUpdateKeepsCredentialsWhenBlank(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "w1", Platform: PlatformWeixin, Label: "微信"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetWeixinCredentials("w1", "abc@im.bot", "tok"); err != nil {
		t.Fatal(err)
	}
	up, err := s.Update("w1", Bot{Label: "改个名"})
	if err != nil {
		t.Fatalf("改名称: %v", err)
	}
	if up.AppID != "abc@im.bot" || up.Secret != "tok" {
		t.Fatalf("凭据被清掉了: %+v", up)
	}
}

// context_token 是回复的门票：必须记进 Binding.LastReplyToken（与 QQ 的 LastMsgID 分开）。
func TestWeixinBindingStoresReplyToken(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "w1", Platform: PlatformWeixin, Label: "微信"}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChatReply("w1", "user@im.wechat", "single", "老王", "", "conv-1", "user@im.wechat", "client-1", "ctx-token-1")
	_, bind, ok := s.FindByChat("user@im.wechat")
	if !ok {
		t.Fatal("绑定没建出来")
	}
	if bind.LastReplyToken != "ctx-token-1" {
		t.Fatalf("context_token 没记下来: %+v", bind)
	}
	if bind.LastMsgID != "client-1" {
		t.Fatalf("MsgID 没记下来: %+v", bind)
	}
}

// 入站解析：文本 / 引用 / 图片 / 语音转写 / 文件 / 视频 / 空消息。
func TestWeixinInboundOf(t *testing.T) {
	m := ilinkMessage{
		FromUserID:   "user@im.wechat",
		ClientID:     "client-1",
		ContextToken: "ctx-1",
		MessageType:  1,
		CreateTimeMs: 1700000000000,
		ItemList: []ilinkMessageItem{
			{Type: 1, TextItem: &ilinkTextItem{Text: "帮我看下这个"}},
		},
	}
	in, ok := ilinkInboundOf("w1", m)
	if !ok {
		t.Fatal("文本消息应能解析")
	}
	if in.Text != "帮我看下这个" || in.ChatID != "user@im.wechat" || in.Kind != "single" {
		t.Fatalf("解析结果 = %+v", in)
	}
	if in.ReplyToken != "ctx-1" {
		t.Fatalf("context_token 没带出来: %q", in.ReplyToken)
	}
	if in.MsgID != "client-1" {
		t.Fatalf("MsgID 应为 client_id: %q", in.MsgID)
	}
	if in.At.UnixMilli() != 1700000000000 {
		t.Fatalf("时间 = %v", in.At)
	}

	// 纯图片消息（Text 空、Media 非空）必须能进对话。
	img := ilinkMessage{
		FromUserID: "user@im.wechat", ClientID: "client-2",
		ItemList: []ilinkMessageItem{{
			Type: 2,
			ImageItem: &ilinkImageItem{
				Media: &ilinkCDNMedia{EncryptQueryParam: "enc-1", AESKey: "a2V5", EncryptType: 1},
			},
		}},
	}
	in, ok = ilinkInboundOf("w1", img)
	if !ok || in.Text != "" || len(in.Media) != 1 {
		t.Fatalf("纯图片消息 = %+v ok=%v", in, ok)
	}
	if in.Media[0].Kind != MediaImage || in.Media[0].MessageID != "enc-1" {
		t.Fatalf("媒体描述 = %+v", in.Media[0])
	}

	// 语音：微信自带转文字时直接用；没有转写又没音频时折成一句人话。
	voice := ilinkMessage{
		FromUserID: "u", ClientID: "c",
		ItemList: []ilinkMessageItem{{Type: 3, VoiceItem: &ilinkVoiceItem{Text: "明天九点开会"}}},
	}
	in, ok = ilinkInboundOf("w1", voice)
	if !ok || !strings.Contains(in.Text, "明天九点开会") {
		t.Fatalf("语音转写 = %+v ok=%v", in, ok)
	}
	voiceNoText := ilinkMessage{
		FromUserID: "u", ClientID: "c",
		ItemList: []ilinkMessageItem{{Type: 3, VoiceItem: &ilinkVoiceItem{}}},
	}
	in, ok = ilinkInboundOf("w1", voiceNoText)
	if !ok || in.Text == "" {
		t.Fatalf("无转写语音应折成占位文案: %+v ok=%v", in, ok)
	}

	// 视频：没有下载地址时折成占位文案。
	video := ilinkMessage{
		FromUserID: "u", ClientID: "c",
		ItemList: []ilinkMessageItem{{Type: 5, VideoItem: &ilinkVideoItem{}}},
	}
	in, ok = ilinkInboundOf("w1", video)
	if !ok || in.Text == "" {
		t.Fatalf("视频应折成占位文案: %+v ok=%v", in, ok)
	}

	// 完全没有内容 → 返回 false（调用方留痕）。
	if _, ok := ilinkInboundOf("w1", ilinkMessage{FromUserID: "u"}); ok {
		t.Fatal("空消息不该能解析")
	}
	// 没有 from_user_id → 返回 false。
	if _, ok := ilinkInboundOf("w1", ilinkMessage{ItemList: []ilinkMessageItem{{Type: 1, TextItem: &ilinkTextItem{Text: "x"}}}}); ok {
		t.Fatal("没有发送者不该能解析")
	}
}

// 引用消息：被引用的正文要折成 `[引用: …]` 前缀。
func TestWeixinInboundQuote(t *testing.T) {
	m := ilinkMessage{
		FromUserID: "u", ClientID: "c",
		ItemList: []ilinkMessageItem{{
			Type:     1,
			TextItem: &ilinkTextItem{Text: "这句什么意思"},
			RefMsg: &ilinkRefMsg{
				Title:       "老王",
				MessageItem: &ilinkMessageItem{Type: 1, TextItem: &ilinkTextItem{Text: "原文在这"}},
			},
		}},
	}
	in, ok := ilinkInboundOf("w1", m)
	if !ok || !strings.Contains(in.Text, "[引用:") || !strings.Contains(in.Text, "原文在这") {
		t.Fatalf("引用没折进去: %q", in.Text)
	}
	if !strings.Contains(in.Text, "这句什么意思") {
		t.Fatalf("正文丢了: %q", in.Text)
	}
}

// 去重键：client_id 优先；没有时用 seq 加前缀（**不能用 message_id**，它会溢出）。
func TestWeixinMessageKey(t *testing.T) {
	if k := ilinkMessageKey(ilinkMessage{ClientID: "c1", MessageID: "9007199254740993"}); k != "c1" {
		t.Fatalf("有 client_id 时应用它: %q", k)
	}
	if k := ilinkMessageKey(ilinkMessage{Seq: 42, MessageID: "9007199254740993"}); k != "seq:42" {
		t.Fatalf("没有 client_id 时用 seq: %q", k)
	}
	if k := ilinkMessageKey(ilinkMessage{MessageID: "9007199254740993"}); k != "" {
		t.Fatalf("两者都没有时返回空串: %q", k)
	}
}

// **message_id 在服务端是 JSON 数字**（官方类型 `message_id?: number`）：解进
// string 会让整批 getupdates 响应解析失败，表现是「已连接但一条消息都收不到」。
// 数字与字符串两种形态都要能解，且不能因 float64 舍入丢精度。
func TestWeixinMessageIDUnmarshalsNumberAndString(t *testing.T) {
	raw := `{"ret":0,"get_updates_buf":"b1","msgs":[
		{"seq":1,"message_id":9007199254740993,"from_user_id":"u1","message_type":1,"context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"你好"}}]},
		{"seq":2,"message_id":"123456789","from_user_id":"u1","message_type":1,"context_token":"ctx-2","item_list":[{"type":1,"text_item":{"text":"字符串 id"}}]}
	]}`
	var resp ilinkGetUpdatesResp
	if err := json.Unmarshal([]byte(raw), &resp); err != nil {
		t.Fatalf("数字 message_id 不该让响应解析失败: %v", err)
	}
	if len(resp.Msgs) != 2 {
		t.Fatalf("消息条数 = %d", len(resp.Msgs))
	}
	if got := resp.Msgs[0].MessageID.String(); got != "9007199254740993" {
		t.Fatalf("数字 message_id 应按原文保留（不能舍入成 float64）: %q", got)
	}
	if got := resp.Msgs[1].MessageID.String(); got != "123456789" {
		t.Fatalf("字符串 message_id = %q", got)
	}
	// sendmessage 的响应同样是数字。
	var sent ilinkSendMessageResp
	if err := json.Unmarshal([]byte(`{"ret":0,"message_id":9007199254740993}`), &sent); err != nil {
		t.Fatalf("sendmessage 响应的数字 message_id 解析失败: %v", err)
	}
	if sent.MessageID.String() != "9007199254740993" {
		t.Fatalf("sendmessage message_id = %q", sent.MessageID)
	}
}

// AES-128-ECB 加解密往返；aes_key 两种编码都要认。
func TestWeixinAESKeyParsing(t *testing.T) {
	raw := []byte("0123456789abcdef")
	// 编码一：base64(raw 16 bytes)（图片）。
	b64raw := base64.StdEncoding.EncodeToString(raw)
	got, err := parseILinkAESKey(b64raw)
	if err != nil || string(got) != string(raw) {
		t.Fatalf("base64(raw) 解析 = %x err=%v", got, err)
	}
	// 编码二：base64(hex string)（文件 / 语音 / 视频）。
	b64hex := base64.StdEncoding.EncodeToString([]byte(hex.EncodeToString(raw)))
	got, err = parseILinkAESKey(b64hex)
	if err != nil || string(got) != string(raw) {
		t.Fatalf("base64(hex) 解析 = %x err=%v", got, err)
	}
	// 非法值报错。
	if _, err := parseILinkAESKey(base64.StdEncoding.EncodeToString([]byte("short"))); err == nil {
		t.Fatal("非法 key 应报错")
	}
}

func TestWeixinAESECBRoundTrip(t *testing.T) {
	key := []byte("0123456789abcdef")
	plain := []byte("这是一段要被加密的内容，带中文和 emoji 😀")
	cipher, err := encryptAESECB(plain, key)
	if err != nil {
		t.Fatalf("加密: %v", err)
	}
	if len(cipher) != aesECBPaddedSize(len(plain)) {
		t.Fatalf("密文长度 %d != padded size %d", len(cipher), aesECBPaddedSize(len(plain)))
	}
	got, err := decryptAESECB(cipher, key)
	if err != nil || string(got) != string(plain) {
		t.Fatalf("解密 = %q err=%v", got, err)
	}
	// 恰好 16 字节的明文要多补一整块（PKCS7）。
	if n := aesECBPaddedSize(16); n != 32 {
		t.Fatalf("16 字节明文的填充长度 = %d，应为 32", n)
	}
}

// Send 没有 context_token 时直接报错（微信不能主动推送），不发请求。
func TestWeixinSendRequiresContextToken(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	ilinkBaseURL = "http://127.0.0.1:1" // 连不上：有请求就会失败

	a := ilinkAdapter{}
	_, err := a.Send(context.Background(), Bot{Platform: PlatformWeixin, Secret: "tok"},
		SendTarget{ChatID: "u@im.wechat", Kind: "single"}, "hi", "")
	if err == nil || !strings.Contains(err.Error(), "context_token") {
		t.Fatalf("没有 context_token 应报错: %v", err)
	}
}

// Send 带 context_token 时请求体形状要对（msg 包裹 + client_id + message_type=2）。
func TestWeixinSendBodyShape(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	var got map[string]any
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &got)
		_, _ = w.Write([]byte(`{"ret":0,"message_id":"123"}`))
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	a := ilinkAdapter{}
	id, err := a.Send(context.Background(), Bot{Platform: PlatformWeixin, Secret: "bot-token"},
		SendTarget{ChatID: "u@im.wechat", Kind: "single"}, "你好", "ctx-1")
	if err != nil {
		t.Fatalf("发送: %v", err)
	}
	if id == "" {
		t.Fatal("应返回 client_id")
	}
	if gotAuth != "Bearer bot-token" {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	msg, _ := got["msg"].(map[string]any)
	if msg == nil {
		t.Fatalf("请求体缺 msg 包裹: %v", got)
	}
	if msg["context_token"] != "ctx-1" || msg["to_user_id"] != "u@im.wechat" {
		t.Fatalf("msg = %v", msg)
	}
	if msg["message_type"].(float64) != 2 || msg["message_state"].(float64) != 2 {
		t.Fatalf("message_type / state = %v", msg)
	}
	items, _ := msg["item_list"].([]any)
	if len(items) != 1 {
		t.Fatalf("item_list = %v", msg["item_list"])
	}
	item := items[0].(map[string]any)
	if item["type"].(float64) != 1 {
		t.Fatalf("item type = %v", item["type"])
	}
	base, _ := got["base_info"].(map[string]any)
	if base["channel_version"] != ilinkChannelVersion {
		t.Fatalf("base_info = %v", got["base_info"])
	}
}

// ret=-2 / -14 必须显式包 ErrAuth（supervisor 凭 errors.Is 判断，不看文本）。
func TestWeixinRetErrAuth(t *testing.T) {
	for _, ret := range []int{-2, -14} {
		err := ilinkRetErr(ret, "")
		if err == nil || !strings.Contains(err.Error(), "ret=") {
			t.Fatalf("ret=%d 应返回错误: %v", ret, err)
		}
		if !isFatalAuth(err) {
			t.Fatalf("ret=%d 应包 ErrAuth", ret)
		}
	}
	if err := ilinkRetErr(0, ""); err != nil {
		t.Fatalf("ret=0 不该报错: %v", err)
	}
	if err := ilinkRetErr(-1, "参数错"); err == nil || isFatalAuth(err) {
		t.Fatalf("ret=-1 不该算凭据错误: %v", err)
	}
}

// 长轮询：游标回传 + 消息分派 + 跳过机器人自己的消息。
func TestWeixinRunPollsAndDispatches(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	var calls atomic.Int32
	var lastCursor string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if c, ok := body["get_updates_buf"].(string); ok && c != "" {
			lastCursor = c
		}
		if calls.Add(1) == 1 {
			_, _ = w.Write([]byte(`{"ret":0,"get_updates_buf":"cursor-1","msgs":[
				{"seq":1,"client_id":"c1","from_user_id":"u1","message_type":1,"context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"你好"}}]},
				{"seq":2,"client_id":"c2","from_user_id":"u1","message_type":2,"context_token":"ctx-2","item_list":[{"type":1,"text_item":{"text":"我是机器人自己"}}]}
			]}`))
			return
		}
		// 第二轮：让 Run 退出（返回错误）。
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	got := make(chan Inbound, 4)
	done := make(chan error, 1)
	go func() {
		done <- ilinkAdapter{}.Run(ctx, Bot{ID: "w1", Platform: PlatformWeixin, Secret: "tok"}, func(in Inbound) {
			got <- in
		}, func(string, string) {})
	}()
	select {
	case in := <-got:
		if in.Text != "你好" || in.ReplyToken != "ctx-1" || in.ChatID != "u1" {
			t.Fatalf("入站 = %+v", in)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("没收到消息")
	}
	select {
	case in := <-got:
		t.Fatalf("机器人自己的消息不该被分派: %+v", in)
	case <-time.After(300 * time.Millisecond):
	}
	cancel()
	<-done
	if lastCursor != "cursor-1" {
		t.Fatalf("游标没回传: %q", lastCursor)
	}
}

// 扫码登录：start 拿到二维码；poll 走到 confirmed 时返回 bot_token。
func TestWeixinLoginFlow(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	var status atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/ilink/bot/get_bot_qrcode"):
			_, _ = w.Write([]byte(`{"ret":0,"qrcode":"qr-key-1","qrcode_img_content":"https://liteapp.weixin.qq.com/q/xxx?qrcode=qr-key-1"}`))
		case strings.HasPrefix(r.URL.Path, "/ilink/bot/get_qrcode_status"):
			if status.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"status":"scaned"}`))
				return
			}
			_, _ = w.Write([]byte(`{"status":"confirmed","bot_token":"tok-abc","ilink_bot_id":"bot@im.bot","ilink_user_id":"user@im.wechat","baseurl":"` + srvURL(r) + `"}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	id, qrURL, err := StartILinkLogin(context.Background())
	if err != nil || id == "" || qrURL == "" {
		t.Fatalf("start: id=%q url=%q err=%v", id, qrURL, err)
	}
	st, err := PollILinkLogin(context.Background(), id)
	if err != nil || st.Status != "scaned" || st.Done {
		t.Fatalf("第一次 poll = %+v err=%v", st, err)
	}
	st, err = PollILinkLogin(context.Background(), id)
	if err != nil || st.Status != "confirmed" || !st.Done {
		t.Fatalf("第二次 poll = %+v err=%v", st, err)
	}
	if st.BotToken != "tok-abc" || st.BotID != "bot@im.bot" || st.UserID != "user@im.wechat" {
		t.Fatalf("凭据 = %+v", st)
	}
	// 会话用掉就没了。
	if _, err := PollILinkLogin(context.Background(), id); err == nil {
		t.Fatal("confirmed 之后会话应被清掉")
	}
}

// srvURL 是给登录响应里的 baseurl 用的（测试服务器地址）。
func srvURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

// 扫码过期时自动换一张新二维码，并把新链接记下来。
func TestWeixinLoginExpiredRefreshes(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	var qrCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/ilink/bot/get_bot_qrcode"):
			n := qrCalls.Add(1)
			_, _ = w.Write([]byte(`{"ret":0,"qrcode":"qr-` + string(rune('0'+n)) + `","qrcode_img_content":"https://liteapp.weixin.qq.com/q/` + string(rune('0'+n)) + `"}`))
		case strings.HasPrefix(r.URL.Path, "/ilink/bot/get_qrcode_status"):
			_, _ = w.Write([]byte(`{"status":"expired"}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	id, _, err := StartILinkLogin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	st, err := PollILinkLogin(context.Background(), id)
	if err != nil || st.Status != "expired" || st.Done {
		t.Fatalf("expired 应换一张新二维码而不是结束: %+v err=%v", st, err)
	}
	if qrCalls.Load() != 2 {
		t.Fatalf("应重新取了一次二维码: %d", qrCalls.Load())
	}
	if qr := ILinkLoginQRCode(id); !strings.Contains(qr, "/q/2") {
		t.Fatalf("新二维码没记下来: %q", qr)
	}
}

// 凭据错误（-2 / -14）的 Run 要返回 ErrAuth，supervisor 才会停止重连。
func TestWeixinRunAuthErrorStopsRetry(t *testing.T) {
	orig := ilinkBaseURL
	defer func() { ilinkBaseURL = orig }()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ret":0,"errcode":-14,"errmsg":"session expired"}`))
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	err := ilinkAdapter{}.Run(context.Background(), Bot{ID: "w1", Platform: PlatformWeixin, Secret: "tok"},
		func(Inbound) {}, func(string, string) {})
	if err == nil || !isFatalAuth(err) {
		t.Fatalf("errcode=-14 应返回 ErrAuth: %v", err)
	}
}

// 媒体下载：CDN 密文 → 解密回明文；full_url 缺失时按 CDN 基址拼。
func TestWeixinFetchMediaDecrypts(t *testing.T) {
	key := []byte("0123456789abcdef")
	plain := []byte("PNGDATA-假图片字节")
	cipher, err := encryptAESECB(plain, key)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(cipher)
	}))
	defer srv.Close()

	origCDN := ilinkCDNURL
	defer func() { ilinkCDNURL = origCDN }()
	ilinkCDNURL = srv.URL

	// media.aes_key 的两种编码都要能解。
	for _, encoded := range []string{
		base64.StdEncoding.EncodeToString(key),
		base64.StdEncoding.EncodeToString([]byte(hex.EncodeToString(key))),
	} {
		got, _, err := ilinkAdapter{}.FetchMedia(context.Background(), Bot{Secret: "tok"},
			Media{Kind: MediaImage, MediaType: "image/png", MessageID: "enc-param", FileKey: encoded}, 1<<20)
		if err != nil {
			t.Fatalf("FetchMedia(%q): %v", encoded, err)
		}
		if string(got) != string(plain) {
			t.Fatalf("解密结果 = %q，期望 %q", got, plain)
		}
	}
}

// 媒体下载：超过上限要报错（与其它平台同一条）。
func TestWeixinFetchMediaLimit(t *testing.T) {
	origCDN := ilinkCDNURL
	defer func() { ilinkCDNURL = origCDN }()
	key := []byte("0123456789abcdef")
	cipher, _ := encryptAESECB([]byte(strings.Repeat("x", 4096)), key)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(cipher)
	}))
	defer srv.Close()
	ilinkCDNURL = srv.URL

	_, _, err := ilinkAdapter{}.FetchMedia(context.Background(), Bot{Secret: "tok"},
		Media{Kind: MediaImage, MessageID: "enc-param", FileKey: base64.StdEncoding.EncodeToString(key)}, 1024)
	if err == nil {
		t.Fatal("超过上限应报错")
	}
}

// 图片的 aeskey 字段（hex）优先于 media.aes_key：转成 base64 塞进同一个字段。
func TestWeixinImageAESKeyHexPreferred(t *testing.T) {
	raw := []byte("0123456789abcdef")
	m := ilinkMessage{
		FromUserID: "u", ClientID: "c",
		ItemList: []ilinkMessageItem{{
			Type: 2,
			ImageItem: &ilinkImageItem{
				AESKey: hex.EncodeToString(raw),
				Media:  &ilinkCDNMedia{EncryptQueryParam: "enc", AESKey: "旧值"},
			},
		}},
	}
	in, ok := ilinkInboundOf("w1", m)
	if !ok || len(in.Media) != 1 {
		t.Fatalf("解析 = %+v ok=%v", in, ok)
	}
	// FileKey 应是 raw 的 base64（不是 hex 的 base64）。
	want := base64.StdEncoding.EncodeToString(raw)
	if in.Media[0].FileKey != want {
		t.Fatalf("FileKey = %q，期望 %q", in.Media[0].FileKey, want)
	}
}

// 上传媒体：getuploadurl 的 aeskey 是 hex、CDN 上传拿到 x-encrypted-param、
// sendmessage 的 image_item.media.aes_key 是 base64(raw)。
func TestWeixinSendMediaFlow(t *testing.T) {
	origBase, origCDN := ilinkBaseURL, ilinkCDNURL
	defer func() { ilinkBaseURL, ilinkCDNURL = origBase, origCDN }()

	var (
		uploadReq  map[string]any
		sendReq    map[string]any
		cdnGotBody []byte
	)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnGotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("x-encrypted-param", "dl-param-1")
		w.WriteHeader(http.StatusOK)
	}))
	defer cdn.Close()
	ilinkCDNURL = cdn.URL

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/getuploadurl"):
			_ = json.Unmarshal(raw, &uploadReq)
			_, _ = w.Write([]byte(`{"ret":0,"upload_param":"up-param-1"}`))
		case strings.HasSuffix(r.URL.Path, "/sendmessage"):
			_ = json.Unmarshal(raw, &sendReq)
			_, _ = w.Write([]byte(`{"ret":0,"message_id":"m1"}`))
		}
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	data := []byte("PNGDATA")
	ma, ok := MediaAdapterFor(PlatformWeixin)
	if !ok {
		t.Fatal("微信适配器应实现 MediaAdapter")
	}
	if _, err := ma.SendMedia(context.Background(), Bot{Platform: PlatformWeixin, Secret: "tok"},
		SendTarget{ChatID: "u@im.wechat", Kind: "single"},
		OutboundMedia{Name: "a.png", MediaType: "image/png", Data: data}, "ctx-1"); err != nil {
		t.Fatalf("发送媒体: %v", err)
	}
	if uploadReq["media_type"].(float64) != 1 {
		t.Fatalf("图片的 media_type 应为 1: %v", uploadReq["media_type"])
	}
	if uploadReq["rawfilemd5"] != hex.EncodeToString(md5Sum(data)) {
		t.Fatalf("rawfilemd5 = %v", uploadReq["rawfilemd5"])
	}
	if len(cdnGotBody) != aesECBPaddedSize(len(data)) {
		t.Fatalf("CDN 上传的是密文: %d 字节", len(cdnGotBody))
	}
	msg := sendReq["msg"].(map[string]any)
	items := msg["item_list"].([]any)
	item := items[0].(map[string]any)
	if item["type"].(float64) != 2 {
		t.Fatalf("图片 item type 应为 2: %v", item["type"])
	}
	media := item["image_item"].(map[string]any)["media"].(map[string]any)
	if media["encrypt_query_param"] != "dl-param-1" {
		t.Fatalf("encrypt_query_param = %v", media["encrypt_query_param"])
	}
	// 出站 aes_key 必须是 base64(32 个 hex 字符)，不是 base64(raw 16 字节)：
	// 解出 32 字节 hex 再解 hex 才是 16 字节原始 key。
	hexKey, err := base64.StdEncoding.DecodeString(media["aes_key"].(string))
	if err != nil || len(hexKey) != 32 {
		t.Fatalf("aes_key 应为 base64(hex)：%v (decoded=%d) err=%v", media["aes_key"], len(hexKey), err)
	}
	rawKey, err := hex.DecodeString(string(hexKey))
	if err != nil || len(rawKey) != 16 {
		t.Fatalf("aes_key 里的 hex 解出来应是 16 字节: %v err=%v", rawKey, err)
	}
	// image_item 字段按官方硬规格：只放 media 与 mid_size，media 必须有 encrypt_type，
	// 顶层不能出现 aeskey（多一个都会让客户端显示灰块/不显示）。
	if media["encrypt_type"].(float64) != 1 {
		t.Fatalf("media.encrypt_type 应为 1: %v", media)
	}
	if _, has := media["full_url"]; has {
		t.Fatalf("media 不该带空 full_url: %v", media)
	}
	if _, has := item["aeskey"]; has {
		t.Fatalf("image_item 顶层不能带 aeskey: %v", item)
	}
	if _, has := item["thumb_media"]; has {
		t.Fatalf("没传缩略图时不该带 thumb_media: %v", item)
	}
	imageItem := item["image_item"].(map[string]any)
	if int(imageItem["mid_size"].(float64)) != aesECBPaddedSize(len(data)) {
		t.Fatalf("mid_size = %v, want %d", imageItem["mid_size"], aesECBPaddedSize(len(data)))
	}
}

func md5Sum(b []byte) []byte {
	s := md5.Sum(b)
	return s[:]
}
