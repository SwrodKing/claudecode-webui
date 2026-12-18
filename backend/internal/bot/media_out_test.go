package bot

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeMediaAdapter 既实现 Adapter 又实现 MediaAdapter，记录文本与媒体发送。
type fakeMediaAdapter struct {
	mu        sync.Mutex
	texts     []string
	media     []OutboundMedia
	replyTos  []string
	failMedia bool
	failCount int
}

func (f *fakeMediaAdapter) Run(context.Context, Bot, func(Inbound), func(string, string)) error {
	return nil
}

func (f *fakeMediaAdapter) Send(_ context.Context, _ Bot, _ SendTarget, text, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.texts = append(f.texts, text)
	return "t1", nil
}

func (f *fakeMediaAdapter) SendMedia(_ context.Context, _ Bot, _ SendTarget, media OutboundMedia, replyTo string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failMedia {
		f.failCount++
		return "", errors.New("platform rejected image")
	}
	f.media = append(f.media, media)
	f.replyTos = append(f.replyTos, replyTo)
	return "m1", nil
}

func TestSendReplyPushesResolvedImages(t *testing.T) {
	fa := &fakeMediaAdapter{}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	gotConv := ""
	sup.UseMediaProvider(MediaProvider{Resolve: func(conversationID, answer string) (string, []OutboundMedia) {
		gotConv = conversationID
		if !strings.Contains(answer, "![猫](generated-images/cat.png)") {
			t.Errorf("answer = %q", answer)
		}
		return "图在下面：", []OutboundMedia{{Name: "cat.png", MediaType: "image/png", Data: []byte("PNGDATA")}}
	}})

	sup.sendReply(pendingReply{
		bot:            Bot{Platform: PlatformTelegram, Label: "TG"},
		chatID:         "42",
		kind:           "single",
		msgID:          "7",
		conversationID: "conv-1",
	}, "图在下面：![猫](generated-images/cat.png)")

	fa.mu.Lock()
	defer fa.mu.Unlock()
	if gotConv != "conv-1" {
		t.Fatalf("resolve conversation id = %q", gotConv)
	}
	if len(fa.texts) != 1 || fa.texts[0] != "图在下面：" {
		t.Fatalf("文本 = %v", fa.texts)
	}
	if len(fa.media) != 1 || fa.media[0].Name != "cat.png" || string(fa.media[0].Data) != "PNGDATA" {
		t.Fatalf("图片 = %+v", fa.media)
	}
	if fa.replyTos[0] != "7" {
		t.Fatalf("replyTo = %q", fa.replyTos[0])
	}
}

func TestSendReplySkipsEmptyTextWhenImageOnly(t *testing.T) {
	fa := &fakeMediaAdapter{}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.UseMediaProvider(MediaProvider{Resolve: func(string, string) (string, []OutboundMedia) {
		return "", []OutboundMedia{{Name: "a.png", MediaType: "image/png", Data: []byte("x")}}
	}})
	sup.sendReply(pendingReply{
		bot: Bot{Platform: PlatformTelegram}, chatID: "1", kind: "single", conversationID: "conv-1",
	}, "![a](a.png)")
	if len(fa.texts) != 0 {
		t.Fatalf("纯图片回复不该再发空文本: %v", fa.texts)
	}
	if len(fa.media) != 1 {
		t.Fatalf("应发 1 张图: %+v", fa.media)
	}
}

func TestSendReplyImageFailureSendsFallbackNotice(t *testing.T) {
	fa := &fakeMediaAdapter{failMedia: true}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.UseMediaProvider(MediaProvider{Resolve: func(string, string) (string, []OutboundMedia) {
		return "答案", []OutboundMedia{{Name: "a.png", MediaType: "image/png", Data: []byte("x")}}
	}})
	sup.sendReply(pendingReply{
		bot: Bot{Platform: PlatformTelegram}, chatID: "1", kind: "single", conversationID: "conv-1",
	}, "答案![a](a.png)")
	if fa.failCount != 1 {
		t.Fatalf("应尝试发送一次图片, failCount=%d", fa.failCount)
	}
	if len(fa.texts) != 2 || !strings.Contains(fa.texts[1], "Web 端") {
		t.Fatalf("失败后应有兜底提示: %v", fa.texts)
	}
}

func TestSendReplyWithoutMediaAdapterLeavesTextUntouched(t *testing.T) {
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	called := false
	sup.UseMediaProvider(MediaProvider{Resolve: func(string, string) (string, []OutboundMedia) {
		called = true
		return "改过", nil
	}})
	text := "答案 ![x](a.png)"
	sup.sendReply(pendingReply{
		bot: Bot{Platform: PlatformDingtalk}, chatID: "c", kind: "group", conversationID: "conv-1",
	}, text)
	if called {
		t.Fatal("没有 MediaAdapter 的平台不该调用解析器")
	}
	if len(fa.sent) != 1 || fa.sent[0] != text {
		t.Fatalf("文本应原样发出: %v", fa.sent)
	}
}

func TestSendReplyPushesPresentedDeliveries(t *testing.T) {
	fa := &fakeMediaAdapter{}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	var gotConv, gotSess string
	var gotSince int
	sup.UseMediaProvider(MediaProvider{
		Resolve: func(conversationID, answer string) (string, []OutboundMedia) {
			return "正文", []OutboundMedia{{Name: "cat.png", MediaType: "image/png", Data: []byte("PNG"), Kind: OutboundMediaKindImage}}
		},
		Deliveries: func(conversationID, sessionID string, since int) ([]OutboundMedia, []string) {
			gotConv, gotSess, gotSince = conversationID, sessionID, since
			return []OutboundMedia{
				// 与正文图片同文件：合并时要按名字 + 内容去重。
				{Name: "cat.png", MediaType: "image/png", Data: []byte("PNG"), Kind: OutboundMediaKindImage},
				{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF"), Kind: OutboundMediaKindFile},
			}, []string{"[big.zip]（超过 30 MB，未随消息发送，请到 Web 端下载）"}
		},
	})
	sup.sendReply(pendingReply{
		bot:            Bot{Platform: PlatformTelegram, Label: "TG"},
		chatID:         "42",
		kind:           "single",
		msgID:          "7",
		conversationID: "conv-1",
		sessionID:      "sess-1",
		since:          5,
	}, "正文")

	fa.mu.Lock()
	defer fa.mu.Unlock()
	if gotConv != "conv-1" || gotSess != "sess-1" || gotSince != 5 {
		t.Fatalf("deliveries 参数 = %q %q %d", gotConv, gotSess, gotSince)
	}
	if len(fa.texts) != 1 || !strings.Contains(fa.texts[0], "正文") || !strings.Contains(fa.texts[0], "big.zip") {
		t.Fatalf("正文/提示 = %v", fa.texts)
	}
	if len(fa.media) != 2 || fa.media[0].Name != "cat.png" || fa.media[1].Name != "报告.pdf" ||
		fa.media[1].Kind != OutboundMediaKindFile || string(fa.media[1].Data) != "%PDF" {
		t.Fatalf("媒体 = %+v", fa.media)
	}
}

func TestSendReplyFileFailureSendsNotice(t *testing.T) {
	fa := &fakeMediaAdapter{failMedia: true}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.UseMediaProvider(MediaProvider{
		Deliveries: func(string, string, int) ([]OutboundMedia, []string) {
			return []OutboundMedia{{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF"), Kind: OutboundMediaKindFile}}, nil
		},
	})
	sup.sendReply(pendingReply{
		bot: Bot{Platform: PlatformTelegram, Label: "TG"}, chatID: "42", kind: "single",
		conversationID: "conv-1", sessionID: "sess-1",
	}, "答案")

	fa.mu.Lock()
	defer fa.mu.Unlock()
	if fa.failCount != 1 || len(fa.texts) != 2 || !strings.Contains(fa.texts[1], "文件「报告.pdf」发送失败") {
		t.Fatalf("失败提示 = %v (failCount=%d)", fa.texts, fa.failCount)
	}
}

func TestTurnEndWithoutAnswerStillDeliversFiles(t *testing.T) {
	fa := &fakeMediaAdapter{}
	registerAdapter(PlatformTelegram, fa)
	defer registerAdapter(PlatformTelegram, telegramAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.UseMediaProvider(MediaProvider{
		Deliveries: func(string, string, int) ([]OutboundMedia, []string) {
			return []OutboundMedia{{Name: "结果.pdf", MediaType: "application/pdf", Data: []byte("%PDF"), Kind: OutboundMediaKindFile}}, nil
		},
	})
	sup.mu.Lock()
	sup.replyFns["sess-1"] = pendingReply{
		bot: Bot{Platform: PlatformTelegram, Label: "TG"}, chatID: "42", kind: "single",
		conversationID: "sess-1", sessionID: "sess-1",
	}
	sup.mu.Unlock()
	sup.OnSessionTurnEnd("sess-1")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		fa.mu.Lock()
		n := len(fa.media)
		fa.mu.Unlock()
		if n == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("没有正文但声明了交付文件时仍应发送文件")
}
