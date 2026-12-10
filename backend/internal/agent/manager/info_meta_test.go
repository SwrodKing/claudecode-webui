package manager

import (
	"testing"

	"ccweb/backend/internal/agent/session"
)

// Info / infoByID / List 三个出口必须都带上 meta 里的启动参数。
//
// 回归用例（真实缺陷）：这三处以前各写一遍「Provider/Model/Effort/Mode」，
// `PermissionMode` 在 infoByID 与 List 里都漏了，createWith 更是一个都没补。
// 最要命的是 createWith：网关 `handleForkConversation` 拿 `info.PermissionMode`
// 落盘，那个字段恒为空 → 分叉出来的「仅查看」对话下一次被拉起时回落全局默认
// （无沙箱、可写），而界面上仍写着只读。
func TestInfoExitsCarryPermissionMode(t *testing.T) {
	const id = "11111111-2222-4333-8444-555555555555"
	newMgr := func() *Manager {
		m := &Manager{
			sessions:        map[string]*session.Session{},
			metas:           map[string]meta{},
			closingSessions: map[string]chan struct{}{},
		}
		s := session.New(id, "/tmp", nopTransport{}, nil)
		m.sessions[id] = s
		m.metas[id] = meta{
			Provider:       "p1",
			Model:          "m1",
			Effort:         "high",
			Mode:           ModeMinimal,
			PermissionMode: ModeReadOnly,
		}
		return m
	}

	m := newMgr()
	if info, ok := m.Info(id); !ok || info.PermissionMode != ModeReadOnly {
		t.Fatalf("Info().PermissionMode = %q，want %q", info.PermissionMode, ModeReadOnly)
	}
	if info, ok := m.infoByID(id); !ok || info.PermissionMode != ModeReadOnly {
		t.Fatalf("infoByID().PermissionMode = %q，want %q", info.PermissionMode, ModeReadOnly)
	}
	list := m.List()
	if len(list) != 1 || list[0].PermissionMode != ModeReadOnly {
		t.Fatalf("List()[0].PermissionMode = %+v，want %q", list, ModeReadOnly)
	}

	// 四个字段一起校验，别只盯 PermissionMode：这四份以前是各写一遍的。
	info, _ := m.Info(id)
	if info.Provider != "p1" || info.Model != "m1" || info.Effort != "high" || info.Mode != ModeMinimal {
		t.Fatalf("meta 字段没带全: %+v", info)
	}
}

// 没有 meta 时（单元测试装配）不该 panic，也不该编造值。
func TestInfoWithMetaWithoutMeta(t *testing.T) {
	const id = "11111111-2222-4333-8444-555555555555"
	m := &Manager{
		sessions:        map[string]*session.Session{},
		metas:           map[string]meta{},
		closingSessions: map[string]chan struct{}{},
	}
	m.sessions[id] = session.New(id, "/tmp", nopTransport{}, nil)

	info, ok := m.Info(id)
	if !ok {
		t.Fatal("会话存在却报 not ok")
	}
	if info.Provider != "" || info.PermissionMode != "" {
		t.Fatalf("没有 meta 时不该编造字段: %+v", info)
	}
}

// createOnce 的清理必须在 defer 里：fn panic 时不能让同 key 的等待者永久阻塞。
//
// 回归用例（真实缺陷）：delete(m.creating, key) 与 close(cur.done) 以前都写在
// fn() 之后，panic 展开时两者都不执行 → 该 key 永久残留，之后所有同 id / 同 cwd 的
// Resume / StartFresh / Ensure 都卡在 <-prev.done 上（没有超时），HTTP 请求永久
// 挂起、该 id 再也起不来进程，只能重启 ccweb。
func TestCreateOncePanicDoesNotBlockWaiters(t *testing.T) {
	m := &Manager{creating: map[string]*pendingCreate{}}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = m.createOnce("id:x", func() (Info, error) {
			panic("boom")
		})
	}()
	<-done

	// key 必须已经摘掉：再调一次应当**重新执行 fn**，而不是卡在旧的 done 上。
	ran := false
	_, err := m.createOnce("id:x", func() (Info, error) {
		ran = true
		return Info{}, nil
	})
	if !ran {
		t.Fatal("panic 之后同 key 的调用卡住了（key 没被摘掉）")
	}
	if err != nil {
		t.Fatalf("第二次调用不该报错: %v", err)
	}
}
