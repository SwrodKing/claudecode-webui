package gateway

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
)

// 列表必须带上「这条对话有几条审批挂起」（`pending`）。
//
// 会话通道上的 `permission` 事件只发给订阅了这条对话的连接：没打开它（定时任务
// 投递的、别的设备上新建的）或者刷新过页面的标签页，列表是唯一能知道「它卡住了」
// 的地方。少了这个字段，前端就只能等用户自己点回那条对话才发现 CLI 一直在等回包。
func TestListConversationsCarriesPendingApprovals(t *testing.T) {
	live := startLiveSession(t, "live-1")
	defer live.sess.Close()

	// 假 CLI 发一条 can_use_tool：会话把它记进挂起表。
	live.send(t, `{"type":"control_request","request_id":"p1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf /tmp/x"}}}`)

	deadline := time.Now().Add(2 * time.Second)
	for len(live.sess.PendingPermissions()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n := len(live.sess.PendingPermissions()); n != 1 {
		t.Fatalf("挂起的审批 = %d，want 1", n)
	}

	srv, fake := newTestServer(t, "")
	fake.listed = []manager.Info{{ID: "live-1", Cwd: live.sess.Cwd, State: "busy"}}
	srv.d.Manager = &sessionMgr{fakeMgr: fake, sess: live.sess}

	if got := listPendingByID(t, srv)["live-1"]; got != 1 {
		t.Fatalf("pending = %d，want 1", got)
	}

	// 审批被做掉之后要回到 0：提示不能一直挂着。
	if err := live.sess.ReplyPermission("p1", session.PermissionReply{Allow: true}); err != nil {
		t.Fatalf("ReplyPermission: %v", err)
	}
	if got := listPendingByID(t, srv)["live-1"]; got != 0 {
		t.Fatalf("回包之后 pending = %d，want 0", got)
	}
}

// liveSession 是一条会真正读「stdin」的会话（假 CLI 在另一头）。
type liveSession struct {
	sess *session.Session
	// cliW 是假 CLI 的 stdout（会话那侧在读它）。
	cliW *os.File
	sc   *bufio.Scanner
}

// pipeDuplex 把两条单向管道拼成会话需要的 io.ReadWriteCloser。
type pipeDuplex struct {
	r *os.File
	w *os.File
}

func (d pipeDuplex) Read(b []byte) (int, error)  { return d.r.Read(b) }
func (d pipeDuplex) Write(b []byte) (int, error) { return d.w.Write(b) }
func (d pipeDuplex) Close() error                { return d.w.Close() }

// startLiveSession 建一条读循环已跑起来的会话（initialize 由这里代答）。
//
// 走完整的 `session.Start()` 才有关键的一半：`can_use_tool` 要经过读循环才会被
// 记进挂起表，而「列表里的 pending」读的正是那张表。
func startLiveSession(t *testing.T, id string) *liveSession {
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
	sess := session.New(id, t.TempDir(), pipeDuplex{r: sessR, w: sessW}, nil)
	go func() { _ = sess.Start() }()

	sc := bufio.NewScanner(cliR)
	sc.Buffer(make([]byte, 0, 4096), 1<<20)
	if !sc.Scan() {
		t.Fatalf("没读到 initialize: %v", sc.Err())
	}
	var init map[string]any
	if err := json.Unmarshal(sc.Bytes(), &init); err != nil {
		t.Fatalf("initialize 解析失败: %v", err)
	}
	rid, _ := init["request_id"].(string)
	// 载荷必须非空，否则会话把这次握手判成失败（见 session.Start）。
	if _, err := fmt.Fprintf(cliW, `{"type":"control_response","response":{"subtype":"success","request_id":%q,"response":{"session_id":%q}}}`+"\n", rid, id); err != nil {
		t.Fatalf("回 initialize: %v", err)
	}
	return &liveSession{sess: sess, cliW: cliW, sc: sc}
}

// send 往会话的「stdout」写一行（会话那侧正在读）。
func (l *liveSession) send(t *testing.T, line string) {
	t.Helper()
	if _, err := l.cliW.Write([]byte(line + "\n")); err != nil {
		t.Fatalf("写 CLI 帧: %v", err)
	}
}

// listPendingByID 调一次列表接口，返回 `id → pending`。
func listPendingByID(t *testing.T, srv *Server) map[string]int {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败 %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID      string `json:"id"`
			Pending int    `json:"pending"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析列表: %v", err)
	}
	out := make(map[string]int, len(body.Conversations))
	for _, c := range body.Conversations {
		out[c.ID] = c.Pending
	}
	return out
}
