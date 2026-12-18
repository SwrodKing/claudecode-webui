package bot

import (
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"ccweb/backend/internal/history"
)

func TestPendingDeliveryStoreLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bots.json")
	s, _ := Open(path)
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	p1 := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		Since: 3, At: time.Now(),
	})
	if p1.ID == "" {
		t.Fatal("应生成 pending id")
	}
	if !s.HasPendingDelivery(p1.ID) {
		t.Fatal("刚刚写入的记录应存在")
	}
	// 同一聊天的新消息替换旧记录。
	p2 := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		Since: 7, At: time.Now(),
	})
	if p2.ID == p1.ID {
		t.Fatal("新记录应换新 id（防止恢复方误删）")
	}
	list := s.ListPendingDeliveries()
	if len(list) != 1 || list[0].ID != p2.ID || list[0].Since != 7 {
		t.Fatalf("pending = %+v", list)
	}
	// 重新打开仍能读回。
	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := s2.ListPendingDeliveries(); len(got) != 1 || got[0].ID != p2.ID {
		t.Fatalf("重开 pending = %+v", got)
	}
	if s2.HasPendingDelivery(p1.ID) {
		t.Fatal("被替换的旧 id 不应还在")
	}
	s2.DeletePendingDelivery(p2.ID)
	if len(s2.ListPendingDeliveries()) != 0 {
		t.Fatal("删除后不应再有记录")
	}
}

func TestSupervisorRecoversPendingOnStart(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	rec := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		MsgID: "m1", Since: 2, At: time.Now(),
	})
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(dir, id string, since int) (string, error) {
		if id != "conv-1" || since != 2 {
			t.Errorf("After 参数 = %q %d", id, since)
		}
		return "重启前那一轮的答案", nil
	}})
	sup.Start()
	waitUntil(t, func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		return len(fa.sent) == 1 && fa.sent[0] == "重启前那一轮的答案"
	}, "启动后补发答案")
	if s.HasPendingDelivery(rec.ID) {
		t.Fatal("补发成功后应删除待回复记录")
	}
	sup.Stop()
}

func TestSupervisorRecoveryRetriesUntilAnswer(t *testing.T) {
	origPoll := botRecoveryPoll
	botRecoveryPoll = 10 * time.Millisecond
	t.Cleanup(func() { botRecoveryPoll = origPoll })

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1", Since: 0, At: time.Now(),
	})
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	var calls atomic.Int32
	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
		if calls.Add(1) == 1 {
			return "", history.ErrNoAnswer
		}
		return "晚到的答案", nil
	}})
	sup.Start()
	waitUntil(t, func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		return len(fa.sent) == 1 && fa.sent[0] == "晚到的答案"
	}, "轮询到答案后补发")
	if calls.Load() < 2 {
		t.Fatalf("应重试过: calls=%d", calls.Load())
	}
	sup.Stop()
}

func TestSupervisorRecoveryDropsStaleAndRebound(t *testing.T) {
	origMax := botRecoveryMaxAge
	botRecoveryMaxAge = time.Minute
	t.Cleanup(func() { botRecoveryMaxAge = origMax })

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-new"}); err != nil {
		t.Fatal(err)
	}
	stale := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-new", SessionID: "conv-new",
		At: time.Now().Add(-2 * time.Hour),
	})
	rebound := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c2", Kind: "group", ConversationID: "conv-old", SessionID: "conv-old", At: time.Now(),
	})
	if _, err := s.Bind("b1", Binding{ChatID: "c2", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-new"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
		t.Error("过期 / 换绑的记录不应去读答案")
		return "", errors.New("unexpected")
	}})
	sup.Start()
	waitUntil(t, func() bool {
		return !s.HasPendingDelivery(stale.ID) && !s.HasPendingDelivery(rebound.ID)
	}, "过期与换绑记录被丢弃")
	sup.Stop()
}
