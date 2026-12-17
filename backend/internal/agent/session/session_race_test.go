package session

import (
	"strings"
	"testing"
	"time"
)

// hookDuplex 在写 stdin 时插入检查（用来钉「写之前状态已就位」）。
type hookDuplex struct {
	*duplex
	onWrite func([]byte)
}

func (h *hookDuplex) Write(b []byte) (int, error) {
	h.onWrite(b)
	return h.duplex.Write(b)
}

// 写 stdin 之前就必须置 busy：否则 CLI 的快速 result 会先到、因 state 还是 ready
// 被 setState 吞掉，然后 busy 覆盖，会话永久卡死。
func TestPromptMarksBusyBeforeWrite(t *testing.T) {
	old := InitTimeout
	InitTimeout = 2 * time.Second
	t.Cleanup(func() { InitTimeout = old })

	sessSide, cliSide := newDuplex(t)
	rec := &recorder{}
	var sess *Session
	hooked := &hookDuplex{duplex: sessSide, onWrite: func(b []byte) {
		if strings.Contains(string(b), `"type":"user"`) && sess.State() != StateBusy {
			t.Errorf("写 user 行时状态 = %q，必须先置 busy 再写 stdin", sess.State())
		}
	}}
	sess = New("s1-race", "/tmp/work", hooked, rec.emit)
	fc := newFakeCLI(t, cliSide)
	done := make(chan error, 1)
	go func() { done <- sess.Start() }()
	fc.handshake()
	if err := <-done; err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer sess.Close()

	if err := sess.Prompt("你好"); err != nil {
		t.Fatalf("Prompt: %v", err)
	}
	msg := fc.next()
	if msg["type"] != "user" {
		t.Fatalf("写出的不是 user 帧: %v", msg)
	}
}

// 进程按组合档（readOnly）启动时，initialize 回包里的原生 dontAsk 要在 Start 内
// 就折回组合档，并随 session.ready 带上。
func TestStartResolvesLaunchModeInInitialize(t *testing.T) {
	old := InitTimeout
	InitTimeout = 2 * time.Second
	t.Cleanup(func() { InitTimeout = old })

	sessSide, cliSide := newDuplex(t)
	rec := &recorder{}
	sess := New("s2-mode", "/tmp/work", sessSide, rec.emit)
	sess.NoteLaunchMode(modeReadOnly)
	fc := newFakeCLI(t, cliSide)
	done := make(chan error, 1)
	go func() { done <- sess.Start() }()
	msg := fc.next()
	fc.respond(msg["request_id"].(string), map[string]any{
		"claude_code_version":     "2.1.325",
		"current_permission_mode": "dontAsk",
	})
	if err := <-done; err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer sess.Close()

	if got := sess.Mode(); got != modeReadOnly {
		t.Fatalf("Mode = %q，want %q", got, modeReadOnly)
	}
	ev, ok := rec.wait(KindSessionReady, time.Second)
	if !ok {
		t.Fatal("没收到 session.ready")
	}
	if !strings.Contains(string(ev.Data), `"mode":"readOnly"`) {
		t.Fatalf("session.ready 未带折算后的 mode: %s", ev.Data)
	}
}

// Close 之后读循环里残留的行不能再产出事件/审批；Close 返回时读循环已退出。
func TestHandleLineAfterCloseIsIgnored(t *testing.T) {
	sess, _, rec := startSession(t)
	sess.Close()

	before := len(rec.evs)
	sess.handleLine([]byte(`{"type":"control_request","request_id":"p9","request":{"subtype":"can_use_tool","tool_name":"Bash"}}`))
	if len(rec.evs) != before {
		t.Fatalf("关闭后仍产出了事件: %+v", rec.evs[before:])
	}
	select {
	case <-sess.readLoopDone:
	default:
		t.Fatal("Close 返回时读循环还没退出")
	}
}

// 切换模式失败要恢复之前的意图，不能把启动档位清成空串（否则下次 CLI 报原生值
// 会被当成真事实、组合档丢失）。
func TestSetPermissionModeFailureRestoresPreviousIntent(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()
	sess.NoteLaunchMode(modeReadOnly)

	done := make(chan error, 1)
	go func() { done <- sess.SetPermissionMode("plan") }()
	msg := fc.next()
	id := msg["request_id"].(string)
	fc.send(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "error",
			"request_id": id,
			"error":      "must be one of ...",
		},
	})
	if err := <-done; err == nil {
		t.Fatal("失败的切换应返回错误")
	}
	if got := sess.resolveReportedMode("dontAsk"); got != modeReadOnly {
		t.Fatalf("失败后启动档位丢了: resolveReportedMode(dontAsk) = %q", got)
	}
}

// 审批载荷里 CLI 新增的未知字段必须原样透传。
func TestPermPayloadKeepsUnknownFields(t *testing.T) {
	sess, fc, rec := startSession(t)
	defer sess.Close()
	fc.send(map[string]any{
		"type":       "control_request",
		"request_id": "p-extra",
		"request": map[string]any{
			"subtype":     "can_use_tool",
			"tool_name":   "Bash",
			"future_flag": map[string]any{"k": "v"},
		},
	})
	ev, ok := rec.wait(KindPermission, 2*time.Second)
	if !ok {
		t.Fatal("未收到 permission 事件")
	}
	if !strings.Contains(string(ev.Data), `"future_flag":{"k":"v"}`) {
		t.Fatalf("未知字段被丢弃: %s", ev.Data)
	}
}
