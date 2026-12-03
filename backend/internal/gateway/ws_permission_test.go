package gateway

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/wsframe"
)

// pipeCLI 是一条已经完成握手、并把**两侧管道都留给测试**的假 claude。
//
// ws_sync_test.go 里的 fakeCLI 只留了「写」那一半（它只关心会话吐出来的事件），
// 而这里要回一条控制请求的包，所以得自己拿读端。
type pipeCLI struct {
	sess *session.Session
	in   *bufio.Scanner // 会话 → CLI：控制请求与提示词
	out  *os.File       // CLI → 会话：事件与控制回包
}

// startPipeCLI 拉起一条完成 initialize 握手的会话。
func startPipeCLI(t *testing.T, id string) *pipeCLI {
	t.Helper()
	sessR, cliW, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	cliR, sessW, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	t.Cleanup(func() {
		_ = sessR.Close()
		_ = sessW.Close()
		_ = cliR.Close()
		_ = cliW.Close()
	})
	sess := session.New(id, "/tmp", &pipeTransport{r: sessR, w: sessW}, nil)
	t.Cleanup(func() { _ = sess.Close() })

	sc := bufio.NewScanner(cliR)
	sc.Buffer(make([]byte, 0, 4096), 1<<20)

	done := make(chan error, 1)
	go func() { done <- sess.Start() }()

	// 读 initialize 请求并回包，否则 Start 会一直等到 InitTimeout。
	if !sc.Scan() {
		t.Fatalf("没收到 initialize: %v", sc.Err())
	}
	var req struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(sc.Bytes(), &req); err != nil {
		t.Fatalf("解析 initialize: %v", err)
	}
	resp, _ := json.Marshal(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "success",
			"request_id": req.RequestID,
			"response":   map[string]any{"claude_code_version": "2.1.328"},
		},
	})
	if _, err := cliW.Write(append(resp, '\n')); err != nil {
		t.Fatalf("写 initialize 回包: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Start: %v", err)
	}
	return &pipeCLI{sess: sess, in: sc, out: cliW}
}

// awaitControl 读一行，返回 subtype 与 request_id；跳过非控制请求的行。
//
// **不接收 *testing.T**：它要在子 goroutine 里跑（控制请求是网关异步发的），
// 而 `t.Fatalf` 只能由测试自己的 goroutine 调用——在子 goroutine 里调它只会
// `Goexit` 掉那一个 goroutine，测试照样「通过」。所以错误一律往上传。
func (p *pipeCLI) awaitControl() (subtype, requestID string, err error) {
	if !p.in.Scan() {
		return "", "", fmt.Errorf("读会话输出: %v", p.in.Err())
	}
	var msg struct {
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
		Request   struct {
			Subtype string `json:"subtype"`
		} `json:"request"`
	}
	if err := json.Unmarshal(p.in.Bytes(), &msg); err != nil {
		return "", "", fmt.Errorf("解析 CLI 输入: %w", err)
	}
	if msg.Type != "control_request" {
		return "", "", fmt.Errorf("期望 control_request，收到 %q", msg.Type)
	}
	return msg.Request.Subtype, msg.RequestID, nil
}

// reply 回一条成功的控制响应。
func (p *pipeCLI) reply(requestID string) error {
	resp, err := json.Marshal(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "success",
			"request_id": requestID,
			"response":   map[string]any{},
		},
	})
	if err != nil {
		return err
	}
	_, err = p.out.Write(append(resp, '\n'))
	return err
}

// 新对话（还没有 conversations.json 记录）里切权限档位不能回一条 error。
//
// 报错本身只是一句话，但代价是连锁的：
//  1. `permission_mode` 分支在 CLI 切档成功之后写盘，空对话按约定**不落元数据**
//     （AGENTS 4.4），于是 `SetPermissionMode` 回 `conversation.ErrNotFound`；
//  2. 前端把它当成一条 `error` 事件追加进消息流（`appendError`）；
//  3. 而「这条是不是空对话」的判据是 `isNewChat`——「本地有没有内容」。
//     多出那条红字之后它不再算空对话，再点「新对话」复用不到它，侧栏里就堆出一串
//     同名「新对话」，每一条都占一个常驻会话槽位（用户截图复现过）。
//
// 所以这条路径必须安静：记录不存在是**正常状态**，真写到一半失败照样要报。
func TestPermissionModeOnBlankConversationDoesNotError(t *testing.T) {
	cli := startPipeCLI(t, "blank-1")

	srv, fake := newTestServer(t, "secret")
	srv.d.Manager = &sessionMgr{fakeMgr: fake, sess: cli.sess}
	// 装一个**空的** store：真实部署里它总是开着，而这条路径正是「记录还不存在」。
	// 不装的话 `Conversations == nil` 直接跳过整段，测试就测不到那个误报。
	withConversationStore(t, srv)

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	conn, r := dialWS(t, ts.Listener.Addr().String(), "/ws?id=blank-1&token=secret")
	defer conn.Close()

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := wsframe.ReadMessage(r, wsframe.DefaultMaxMessageBytes); err != nil {
		t.Fatalf("读快照: %v", err)
	}

	// 切档请求由网关在自己的 goroutine 里发、并等回包；这里同样异步应答。
	// 结果走 buffered channel：主流程可能先因为「没收到错误」而收工，此时子 goroutine
	// 还在 scan 上等着，cleanup 关掉管道它才返回——所以这里不能阻塞发送。
	ctl := make(chan error, 1)
	go func() {
		subtype, id, err := cli.awaitControl()
		if err != nil {
			ctl <- err
			return
		}
		if subtype != "set_permission_mode" {
			ctl <- fmt.Errorf("控制请求 subtype = %q，want set_permission_mode", subtype)
			return
		}
		ctl <- cli.reply(id)
	}()

	if _, err := conn.Write(wsframe.Encode(wsframe.OpText,
		[]byte(`{"kind":"permission_mode","mode":"readOnly"}`))); err != nil {
		t.Fatalf("写模式命令: %v", err)
	}

	// 800ms 内不该出现任何 error 事件。
	_ = conn.SetReadDeadline(time.Now().Add(800 * time.Millisecond))
	for {
		_, payload, err := wsframe.ReadMessage(r, wsframe.DefaultMaxMessageBytes)
		if err != nil {
			break // 读超时 = 一条错误都没有，正是期望
		}
		var ev WireEvent
		if err := json.Unmarshal(payload, &ev); err != nil {
			t.Fatalf("解析帧: %v", err)
		}
		if ev.Kind == "error" {
			t.Fatalf("空对话切档位不该报错，收到: %s", payload)
		}
	}

	// 应答那一路也得成功：否则「没报错」可能只是因为它压根没走到写盘（甚至没发控制请求）。
	select {
	case err := <-ctl:
		if err != nil {
			t.Fatalf("回包链路: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("没等到切档控制请求的应答")
	}
}
