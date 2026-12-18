package bot

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDingTalkReactions(t *testing.T) {
	origOAuth, origReply, origRecall := dingtalkOAuth, dingtalkEmotionReplyURL, dingtalkEmotionRecallURL
	t.Cleanup(func() {
		dingtalkOAuth, dingtalkEmotionReplyURL, dingtalkEmotionRecallURL = origOAuth, origReply, origRecall
	})
	dingtalkTokens.Lock()
	dingtalkTokens.cache = map[string]cachedToken{}
	dingtalkTokens.Unlock()
	t.Cleanup(func() {
		dingtalkTokens.Lock()
		dingtalkTokens.cache = map[string]cachedToken{}
		dingtalkTokens.Unlock()
	})

	var mu sync.Mutex
	var calls []struct {
		path string
		auth string
		body map[string]any
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/accessToken":
			_, _ = w.Write([]byte(`{"accessToken":"v1-token","expireIn":7200}`))
		case "/emotion/reply", "/emotion/recall":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			calls = append(calls, struct {
				path string
				auth string
				body map[string]any
			}{path: r.URL.Path, auth: r.Header.Get("x-acs-dingtalk-access-token"), body: body})
			mu.Unlock()
			_, _ = w.Write([]byte(`{"success":true,"result":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	dingtalkOAuth = srv.URL + "/oauth2/accessToken"
	dingtalkEmotionReplyURL = srv.URL + "/emotion/reply"
	dingtalkEmotionRecallURL = srv.URL + "/emotion/recall"

	b := Bot{Platform: PlatformDingtalk, AppID: "ding-app", Secret: "sec"}
	target := SendTarget{ChatID: "conv-1", Kind: "group"}
	id, err := (dingtalkAdapter{}).AddReaction(context.Background(), b, target, "msg-1", dingtalkThinkingReaction)
	if err != nil || id != dingtalkThinkingReaction {
		t.Fatalf("AddReaction = %q %v", id, err)
	}
	if err := (dingtalkAdapter{}).RemoveReaction(context.Background(), b, target, "msg-1", id); err != nil {
		t.Fatalf("RemoveReaction: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 2 {
		t.Fatalf("calls = %d", len(calls))
	}
	reply := calls[0]
	if reply.path != "/emotion/reply" || reply.auth != "v1-token" {
		t.Fatalf("reply = %+v", reply)
	}
	if reply.body["robotCode"] != "ding-app" || reply.body["openMsgId"] != "msg-1" ||
		reply.body["openConversationId"] != "conv-1" || reply.body["emotionName"] != dingtalkThinkingReaction {
		t.Fatalf("reply body = %v", reply.body)
	}
	if reply.body["emotionType"].(float64) != 2 {
		t.Fatalf("emotionType = %v", reply.body["emotionType"])
	}
	if calls[1].path != "/emotion/recall" || calls[1].body["emotionName"] != dingtalkThinkingReaction {
		t.Fatalf("recall = %+v", calls[1])
	}
	// 平台状态表情名字按平台区分。
	p, s, e := statusReactionNames(PlatformDingtalk)
	if p != "🤔思考中" || s != "✅已完成" || e != "❌处理失败" {
		t.Fatalf("dingtalk reaction names = %q %q %q", p, s, e)
	}
	// 空消息 id 直接报错、不发请求。
	if _, err := (dingtalkAdapter{}).AddReaction(context.Background(), b, target, "", "x"); err == nil {
		t.Fatal("空消息 id 应报错")
	}
}

func TestDingTalkAICardFlow(t *testing.T) {
	origOAuth, origCreate, origStream, origInstance := dingtalkOAuth, dingtalkCardCreateURL, dingtalkCardStreamURL, dingtalkCardInstanceURL
	t.Cleanup(func() {
		dingtalkOAuth, dingtalkCardCreateURL, dingtalkCardStreamURL, dingtalkCardInstanceURL = origOAuth, origCreate, origStream, origInstance
	})
	dingtalkTokens.Lock()
	dingtalkTokens.cache = map[string]cachedToken{}
	dingtalkTokens.Unlock()
	t.Cleanup(func() {
		dingtalkTokens.Lock()
		dingtalkTokens.cache = map[string]cachedToken{}
		dingtalkTokens.Unlock()
	})

	var (
		mu      sync.Mutex
		created map[string]any
		streams []map[string]any
		updates []map[string]any
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		switch r.URL.Path {
		case "/oauth2/accessToken":
			_, _ = w.Write([]byte(`{"accessToken":"v1-token","expireIn":7200}`))
			mu.Unlock()
			return
		case "/card/create":
			created = body
		case "/card/stream":
			streams = append(streams, body)
		case "/card/instances":
			updates = append(updates, body)
		default:
			mu.Unlock()
			http.NotFound(w, r)
			return
		}
		mu.Unlock()
		_, _ = w.Write([]byte(`{"success":true,"result":{"deliverResults":[{"carrierId":"c1"}]}}`))
	}))
	defer srv.Close()
	dingtalkOAuth = srv.URL + "/oauth2/accessToken"
	dingtalkCardCreateURL = srv.URL + "/card/create"
	dingtalkCardStreamURL = srv.URL + "/card/stream"
	dingtalkCardInstanceURL = srv.URL + "/card/instances"

	b := Bot{Platform: PlatformDingtalk, AppID: "ding-app", Secret: "sec"}
	target := SendTarget{ChatID: "cidGroup", Kind: "group"}
	id, err := (dingtalkAdapter{}).SendReplyCard(context.Background(), b, target, "第一版", "")
	if err != nil || !strings.HasPrefix(id, "ccweb_") {
		t.Fatalf("SendReplyCard = %q %v", id, err)
	}
	if err := (dingtalkAdapter{}).UpdateReplyCard(context.Background(), b, target, id, "第二版"); err != nil {
		t.Fatalf("UpdateReplyCard: %v", err)
	}
	if err := (dingtalkAdapter{}).FinalizeReplyCard(context.Background(), b, target, id, "最终版"); err != nil {
		t.Fatalf("FinalizeReplyCard: %v", err)
	}

	mu.Lock()
	if created == nil {
		t.Fatal("没有创建卡片")
	}
	if created["cardTemplateId"] != dingtalkAICardTemplateID || created["openSpaceId"] != "dtv1.card//IM_GROUP.cidGroup" ||
		created["callbackType"] != "STREAM" || created["outTrackId"] != id {
		t.Fatalf("create body = %v", created)
	}
	deliver := created["imGroupOpenDeliverModel"].(map[string]any)
	if deliver["robotCode"] != "ding-app" {
		t.Fatalf("deliver model = %v", deliver)
	}
	params := created["cardData"].(map[string]any)["cardParamMap"].(map[string]any)
	if params["flowStatus"] != "2" || !strings.Contains(params["msgContent"].(string), "第一版") {
		t.Fatalf("cardParamMap = %v", params)
	}
	if len(streams) < 3 {
		t.Fatalf("stream 请求数 = %d", len(streams))
	}
	// create 后的启动流式 + UpdateReplyCard 两版都不该 finalize；终稿才 finalize。
	if streams[len(streams)-1]["isFinalize"] != true {
		t.Fatalf("最后一次 streaming 应 isFinalize=true: %v", streams[len(streams)-1])
	}
	if streams[0]["key"] != "msgContent" || streams[0]["isFinalize"] != false {
		t.Fatalf("stream body = %v", streams[0])
	}
	if len(updates) != 1 {
		t.Fatalf("instances update 数 = %d", len(updates))
	}
	if updates[0]["outTrackId"] != id {
		t.Fatalf("instances body = %v", updates[0])
	}
	up := updates[0]["cardData"].(map[string]any)["cardParamMap"].(map[string]any)
	if up["flowStatus"] != "3" || !strings.Contains(up["msgContent"].(string), "最终版") {
		t.Fatalf("finished cardData = %v", up)
	}
	mu.Unlock()
	// 单聊目标走 IM_ROBOT + userId。
	if _, err := (dingtalkAdapter{}).SendReplyCard(context.Background(), b, SendTarget{ChatID: "cid1", Kind: "single", UserID: "staff-1"}, "单聊", ""); err != nil {
		t.Fatalf("single SendReplyCard: %v", err)
	}
	mu.Lock()
	if created["openSpaceId"] != "dtv1.card//IM_ROBOT.staff-1" {
		t.Fatalf("single openSpaceId = %v", created["openSpaceId"])
	}
	mu.Unlock()
}

func TestDingTalkCardMarkdown(t *testing.T) {
	got := dingtalkCardMarkdown("第一行\n第二行\n- 列表\n```go\nfmt.Println(1)\nfmt.Println(2)\n```\n结尾")
	if !strings.Contains(got, "第一行<br>第二行\n- 列表<br>") {
		t.Fatalf("普通行应折成 <br>，列举行前保留换行: %q", got)
	}
	if !strings.Contains(got, "```go\nfmt.Println(1)\nfmt.Println(2)\n```") {
		t.Fatalf("代码块不应插入 <br>: %q", got)
	}
}

func TestTelegramStartTyping(t *testing.T) {
	var mu sync.Mutex
	var actions []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/sendChatAction") {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			actions = append(actions, body["action"].(string)+":"+body["chat_id"].(string))
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
	}))
	defer srv.Close()
	origBase, origKeep := telegramBaseURL, telegramTypingKeepalive
	telegramBaseURL = srv.URL
	telegramTypingKeepalive = 20 * time.Millisecond
	t.Cleanup(func() { telegramBaseURL, telegramTypingKeepalive = origBase, origKeep })

	stop := (telegramAdapter{}).StartTyping(Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}, SendTarget{ChatID: "-1001:42", Kind: "group"}, "", "")
	if stop == nil {
		t.Fatal("StartTyping 返回 nil")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(actions)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	stop()
	mu.Lock()
	defer mu.Unlock()
	if len(actions) < 2 {
		t.Fatalf("应按保活间隔重复发送 typing: %v", actions)
	}
	if actions[0] != "typing:-1001" {
		t.Fatalf("chat/action = %q", actions[0])
	}
}

func TestQQStartTyping(t *testing.T) {
	origToken, origAPI := qqTokenURL, qqAPIBase
	t.Cleanup(func() { qqTokenURL, qqAPIBase = origToken, origAPI })
	qqTokens.Lock()
	qqTokens.cache = map[string]cachedToken{}
	qqTokens.Unlock()
	t.Cleanup(func() {
		qqTokens.Lock()
		qqTokens.cache = map[string]cachedToken{}
		qqTokens.Unlock()
	})
	gotC := make(chan map[string]any, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/app/getAppAccessToken"):
			_, _ = w.Write([]byte(`{"access_token":"tok","expires_in":"7200"}`))
		case strings.HasSuffix(r.URL.Path, "/v2/users/u1/messages"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotC <- body
			_, _ = w.Write([]byte(`{"id":"x"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	qqTokenURL = srv.URL + "/app/getAppAccessToken"
	qqAPIBase = srv.URL

	stop := (qqAdapter{}).StartTyping(Bot{Label: "QQ", Platform: PlatformQQ, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "u1", Kind: "single"}, "", "in-1")
	if stop == nil {
		t.Fatal("私聊应启动输入状态")
	}
	defer stop()
	select {
	case body := <-gotC:
		if body["msg_type"].(float64) != 6 || body["msg_id"] != "in-1" || body["msg_seq"] == nil {
			t.Fatalf("输入状态请求 = %v", body)
		}
		notify := body["input_notify"].(map[string]any)
		if notify["input_type"].(float64) != 1 || notify["input_second"].(float64) != 60 {
			t.Fatalf("input_notify = %v", notify)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("没有发出 QQ 输入状态")
	}
	// 群聊不支持输入状态接口。
	if stop := (qqAdapter{}).StartTyping(Bot{Platform: PlatformQQ}, SendTarget{ChatID: "g1", Kind: "group"}, "", "in-2"); stop != nil {
		t.Fatal("群聊不该启动输入状态")
	}
}
