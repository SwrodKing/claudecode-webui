package gateway

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/protocol"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/attachstore"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/gitctl"
	"ccweb/backend/internal/wsframe"
)

// writeTimeout 是单帧写超时：一个不读数据的客户端不能让写循环永久阻塞。
const writeTimeout = 5 * time.Second

// readIdleTimeout 是「完全没有上行帧」的容忍时间。
//
// WS 建在 unix socket 上，Go 的 TCP keepalive 保护不适用，代码里也没有读超时：
// 手机丢网、webview 被系统挂起这类半开连接既不报错也不关闭，handler 一直挂着。
// 前端每 20–25 秒发一次 ping，所以两分钟足够宽松，超时即让 handler 返回。
const readIdleTimeout = 2 * time.Minute

// sendQueueLen 是每个连接的上行队列长度。
//
// 关键约束：hub.Broadcast 跑在 session 的读循环 goroutine 上，所以 SendJSON
// 绝不能碰网络。事件只入队，真正的写由 writeLoop 负责；队列满说明客户端不读数据，
// 直接判连接不可用（hub 会退订并关闭它），代价只落在这个客户端身上。
const sendQueueLen = 256

// wsClient 是一条浏览器 WebSocket 连接，同时实现 hub.Client。
type wsClient struct {
	conn net.Conn
	r    *bufio.Reader
	// topic 是这条连接当前订阅的会话 topic。**会被 hub.Rekey 改**（`/clear` 换了
	// 会话 id），所以读写都要经过 topicMu：断开时 Unsubscribe 必须用**当前**那个，
	// 用旧的话新 topic 里会留下一条死连接。
	topicMu sync.Mutex
	topic   string

	out  chan []byte
	done chan struct{}

	wmu       sync.Mutex
	closed    atomic.Bool
	closeOnce sync.Once

	// watchMu 保护 watchSet / watchCancel：系统通道上的 Git 订阅（git.watch）。
	// 一个连接**可以同时盯多个仓库**（分栏后两栏各一个 Git 面板，可能看着不同仓库），
	// 但只用一个监督协程顺序读取：每个仓库一个协程会在 NAS 上并发跑多条 git status，
	// 退订其中一个时也容易把另一个的状态搅乱。
	watchMu  sync.Mutex
	watchSet map[string]bool
	// watchAlias 记住「真实路径 → 客户端发来的写法」：订阅键是 EvalSymlinks 之后的
	// realpath（与 /api/git/* 同一条围栏），而前端是按它自己那份路径比对 git.changed 的。
	// 工作区本身是软链时（`/data/ws -> /vol1/ws`）两者字面不同，不翻译的话面板收不到
	// 推送——看起来就是「改完文件，Git 面板一直不动」。
	watchAlias  map[string]string
	watchCancel context.CancelFunc
}

// addWatch 记录一个要盯的仓库；返回 true 表示这条连接还没有监督协程，需要启动。
// alias 是客户端发来的原始写法（推送时原样回给它）。
func (c *wsClient) addWatch(cwd, alias string) bool {
	c.watchMu.Lock()
	defer c.watchMu.Unlock()
	c.watchSet[cwd] = true
	if alias != "" {
		c.watchAlias[cwd] = alias
	}
	return c.watchCancel == nil
}

// watchLabel 把监听到的仓库路径翻回客户端认得的写法。
func (c *wsClient) watchLabel(cwd string) string {
	c.watchMu.Lock()
	defer c.watchMu.Unlock()
	if alias, ok := c.watchAlias[cwd]; ok {
		return alias
	}
	return cwd
}

// setWatchCancel 记下监督协程的取消函数（由启动方在 addWatch 返回 true 后调用）。
func (c *wsClient) setWatchCancel(cancel context.CancelFunc) {
	c.watchMu.Lock()
	c.watchCancel = cancel
	c.watchMu.Unlock()
}

// removeWatch 取消一个仓库；全部退订时顺带停掉监督协程。
func (c *wsClient) removeWatch(cwd string) {
	c.watchMu.Lock()
	delete(c.watchSet, cwd)
	delete(c.watchAlias, cwd)
	cancel := c.watchCancel
	if len(c.watchSet) > 0 {
		cancel = nil
	}
	if cancel != nil {
		c.watchCancel = nil
	}
	c.watchMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// watchRepos 返回当前要盯的仓库快照；监督协程每轮读一次。
func (c *wsClient) watchRepos() []string {
	c.watchMu.Lock()
	out := make([]string, 0, len(c.watchSet))
	for cwd := range c.watchSet {
		out = append(out, cwd)
	}
	c.watchMu.Unlock()
	return out
}

// clearWatches 停掉全部观察者（连接断开 / 全局退订）。
func (c *wsClient) clearWatches() {
	c.watchMu.Lock()
	cancel := c.watchCancel
	c.watchCancel = nil
	c.watchSet = make(map[string]bool)
	c.watchAlias = make(map[string]string)
	c.watchMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// newWSClient 建一条连接并启动写循环。
func newWSClient(conn net.Conn, r *bufio.Reader, topic string) *wsClient {
	c := &wsClient{
		conn:       conn,
		r:          r,
		topic:      topic,
		out:        make(chan []byte, sendQueueLen),
		done:       make(chan struct{}),
		watchSet:   make(map[string]bool),
		watchAlias: make(map[string]string),
	}
	go c.writeLoop()
	return c
}

// Retopic 由 hub.Rekey 在搬订阅时调用：`/clear` 之后这条连接收的是新会话 id 的事件，
// 断开时也要按新 topic 退订。（实现 hub.Retopical。）
func (c *wsClient) Retopic(topic string) {
	if topic == "" {
		return
	}
	c.topicMu.Lock()
	c.topic = topic
	c.topicMu.Unlock()
}

// currentTopic 返回连接当前订阅的 topic。
func (c *wsClient) currentTopic() string {
	c.topicMu.Lock()
	defer c.topicMu.Unlock()
	return c.topic
}

// writeLoop 串行写帧。写失败（含 5s 超时）就直接关 socket 退出：
// 读循环那边会立刻拿到错误并走 close()，两边都不会把广播拖住。
func (c *wsClient) writeLoop() {
	for {
		select {
		case <-c.done:
			return
		case frame := <-c.out:
			c.wmu.Lock()
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			_, err := c.conn.Write(frame)
			c.wmu.Unlock()
			if err != nil {
				c.closed.Store(true)
				_ = c.conn.Close()
				return
			}
		}
	}
}

// SendJSON 发送一条事件；实现 hub.Client。
func (c *wsClient) SendJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeFrame(wsframe.OpText, b)
}

// writeFrame 把一帧放进发送队列（不阻塞调用方）。
func (c *wsClient) writeFrame(op byte, payload []byte) error {
	if c.closed.Load() {
		return errors.New("ws: 连接已关闭")
	}
	frame := wsframe.Encode(op, payload)
	select {
	case c.out <- frame:
		return nil
	default:
		// 队列满 = 客户端长期不读数据。直接关 socket：写循环会退出、读循环立刻拿到
		// 错误，handler 随之返回并释放 hub 订阅，不会留下半死不活的连接。
		c.closed.Store(true)
		_ = c.conn.Close()
		return errors.New("ws: 发送队列已满，客户端未消费数据")
	}
}

func (c *wsClient) close() {
	// 写失败会把 closed 置位（见 writeFrame）。此时 close() 仍然必须关闭 socket：
	// hijack 出来的连接不归 net/http 管，没人关它就一直占着 fd，长期运行会把
	// 进程的 fd 耗光（accept 报 too many open files，整个服务不可用）。
	// 所以这里的 once 只管「socket 只关一次」，不拿 closed 当早退条件。
	already := c.closed.Swap(true)
	c.closeOnce.Do(func() {
		close(c.done)
		if !already {
			c.wmu.Lock()
			_ = c.conn.SetWriteDeadline(time.Now().Add(time.Second))
			_, _ = c.conn.Write(wsframe.EncodeClose(1000))
			c.wmu.Unlock()
		}
		_ = c.conn.Close()
	})
}

// wireAttachment 是前端上行的一条附件。
//
// 两种形态二选一：
//   - `ID` 非空：字节已由流式上传通道落盘，这里只是内容地址引用（`sha256:<hex>`）；
//   - `Data` 非空：内联 base64（老客户端 / 测试；发送时仍然接受）。
type wireAttachment struct {
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	ID        string `json:"id,omitempty"`
	Data      string `json:"data,omitempty"`
}

// clientCmd 是前端上行命令。
type clientCmd struct {
	Kind               string           `json:"kind"`
	Cwd                string           `json:"cwd,omitempty"`
	Text               string           `json:"text,omitempty"`
	Priority           string           `json:"priority,omitempty"`
	Attachments        []wireAttachment `json:"attachments,omitempty"`
	Model              string           `json:"model,omitempty"`
	Mode               string           `json:"mode,omitempty"`
	RequestID          string           `json:"request_id,omitempty"`
	Allow              *bool            `json:"allow,omitempty"`
	UpdatedInput       json.RawMessage  `json:"updated_input,omitempty"`
	UpdatedPermissions json.RawMessage  `json:"updated_permissions,omitempty"`
	Message            string           `json:"message,omitempty"`
	// Since 只用于 sync：前端已经处理过的最大事件序号，后端据此补发断线期间的缺口。
	Since uint64 `json:"since,omitempty"`
	// Epoch 只用于 sync：前端记下的会话身份（见 session.Session.Epoch）。
	Epoch string `json:"epoch,omitempty"`
}

// replayPayload 把补发的事件包成一帧。
//
// 每条保留自己的 kind 与 seq：前端按顺序喂回原来那条 apply 路径，不需要为补发
// 再写一套解析。逐条 SendJSON 会让它们与实时广播交错（都只是入队），顺序会乱。
func replayPayload(events []session.Event) json.RawMessage {
	type wireReplayEvent struct {
		Kind string          `json:"kind"`
		Seq  uint64          `json:"seq"`
		Data json.RawMessage `json:"data,omitempty"`
	}
	out := make([]wireReplayEvent, 0, len(events))
	for _, e := range events {
		out = append(out, wireReplayEvent{Kind: e.Kind, Seq: e.Seq, Data: e.Data})
	}
	b, _ := json.Marshal(map[string]any{"events": out})
	return b
}

// promptEcho 是广播给同一会话其他连接的「这条提示词已经发出去了」。
//
// 为什么需要它：用户气泡是**本地乐观插入**的（sendPrompt 先 appendUser 再等 CLI），
// 而 CLI 不带 `--replay-user-messages` 时不会回显 stdin 里的消息。于是别的设备/
// 标签只看到模型突然开始思考，用户发的那句话凭空消失——这正是「另一台设备上看不到
// 我刚发的内容」。这里在写进 stdin 成功后把它广播出去，别的连接按内容去重后补一条
// 气泡（已经本地插过的连接会命中 samePromptEcho，不会重复）。
//
// 带上附件名与图片：图片本体走 data URL（与 UserBubble 的渲染输入一致），
// 不带的话对方只能看到「图片」占位。「附件：」这类文案由前端按自己的界面语言拼。
type promptEcho struct {
	// ID 是这条提示词的 uuid（= CLI 写进转录的 user 行 uuid）。前端用它跟转录
	// 回放 / 之前补过的 echo 去重：快照重发、迟连上来的订阅者都不会重复出气泡。
	ID    string      `json:"id,omitempty"`
	Text  string      `json:"text"`
	Files []string    `json:"files,omitempty"`
	Image []echoImage `json:"images,omitempty"`
	// At 是提示词发出的时刻（毫秒）：前端气泡的 ts 用它，与转录里的原始时间戳
	// 对齐（用到达时刻会让合并时两边差出网络延迟，甚至落到下一轮之后）。
	At int64 `json:"at,omitempty"`
	// Interjected 标记这条是插话（priority=now）：别的设备收到后要把它并进当前回合，
	// 而不是当成新的一轮——按它切轮会把这一轮的思考与工具调用劈成两半。
	Interjected bool `json:"interjected,omitempty"`
}

type echoImage struct {
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
}

// handleWS 处理 /ws。
//
//	/ws?id=<session>  会话通道：该会话的事件（当前唯一的业务通道）
//	/ws               系统通道：只收应用级事件（claude 更新、对话列表变化），
//	                  并接受 git.watch / git.unwatch 两条订阅命令（推送 git.changed）
//
// 系统通道是独立一条连接，而不是把系统事件挂到会话通道上：会话连接随对话开关
// （关掉对话、换工作区、删对话都会断），而「有新版本」这件事与对话无关，
// 没有打开任何对话时也要能到。共用 /ws 而不是再开一个 SSE：鉴权（?token=）、
// 心跳、指数重连都已经在这里且经过前置网关注入的验证。
func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !s.d.Guard.Check(channelOf(r), r.Header.Get("Authorization"), r.URL.Query().Get("token")) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	id := r.URL.Query().Get("id")
	var sess *session.Session
	if id != "" {
		got, ok := s.d.Manager.Get(id)
		if !ok {
			http.Error(w, "session not found", http.StatusNotFound)
			return
		}
		sess = got
	}
	conn, reader, err := upgradeWebSocket(w, r)
	if err != nil {
		return
	}

	topic := id
	if topic == "" {
		topic = systemTopic
	}
	c := newWSClient(conn, reader, topic)
	s.d.Hub.Subscribe(topic, c)
	defer func() {
		// 从所有 topic 退订（不依赖客户端记的 topic）：`/clear` 换 id 时 hub.Rekey
		// 与 Retopic 之间有一个窗口，按旧 topic 退订会漏掉新 topic 里的自己。
		s.d.Hub.UnsubscribeClient(c)
		// 连接断了就没人看图了：不停掉观察者，它会一直每几秒 spawn 一次 git。
		c.clearWatches()
		c.close()
	}()

	// 系统通道没有会话快照：连上即可用，首次状态由前端启动时的 /api/claude/status 拉。
	if sess == nil {
		for {
			_ = c.conn.SetReadDeadline(time.Now().Add(readIdleTimeout))
			op, payload, err := wsframe.ReadMessage(c.r, wsframe.DefaultMaxMessageBytes)
			if err != nil {
				return
			}
			switch op {
			case wsframe.OpText, wsframe.OpBinary:
				s.dispatch(c, nil, "", payload)
			case wsframe.OpPing:
				if err := c.writeFrame(wsframe.OpPong, payload); err != nil {
					return
				}
			case wsframe.OpClose:
				return
			}
		}
	}

	// 先发快照：后加入的连接也能立刻渲染出历史与 UI 目录。
	snapshotData := map[string]any{
		"info": map[string]any{
			"id":    id,
			"cwd":   sess.Cwd,
			"state": sess.State(),
			// 重连后界面要显示「现在真的是哪个模式」，不能拿启动时的快照顶替：
			// 用户可能在会话里切过，模型也可能自己 ExitPlanMode。
			"mode": sess.Mode(),
		},
		"init": sess.InitPayload(),
		// 挂起审批要一起重放：刷新/重连后若拿不到它们，用户就再也点不到，
		// 而 CLI 一直挂在 can_use_tool 上等回包。
		"permissions": sess.PendingPermissions(),
		// 还没结束的后台任务（task_id ↔ tool_use_id）。列表仍由前端从消息流现算，
		// 但 task_id 只在实时的 task_started 里出现——中途连上来的设备只有转录回放，
		// 拿不到它就没法中止「进行中」的后台操作。
		"tasks": sess.LiveTasks(),
		// 「CLI 在自己进程里干活」的状态（压缩中 / hook 在跑）：压缩途中刷新页面时
		// 前端拿不到那条 `status: compacting`（只发一次、不进转录），没有它就会把
		// 压缩误报成「上游 Ns 没有响应」。
		"busy": sess.LocalBusy(),
		// seq/epoch 是会话的事件序号与身份：前端拿它当基准，下一次重连据此补空缺。
		"seq":   sess.Seq(),
		"epoch": sess.Epoch(),
	}
	// 用量投影（对齐 DSH）：上下文占用 / 会话累计 / 解码速度由 host 结算并落盘，
	// 连上来直接给当前快照，不依赖客户端从帧里自己攒。
	if usage := s.usageSnapshotForSession(id); usage != nil {
		snapshotData["usage"] = usage
	}
	// prompt.echo 不进会话的事件重放缓冲；把最近几条随快照带上，补「广播早于
	// 订阅建立」时丢掉的用户气泡。前端按 `id`（= 转录 user 行 uuid）与转录回放
	// 及本地气泡去重，旧轮次的重复不会多出气泡。
	if echoes := sess.PromptEchoes(); len(echoes) > 0 {
		snapshotData["prompt_echoes"] = echoes
	}
	snapshot, _ := json.Marshal(snapshotData)
	if err := c.SendJSON(WireEvent{Kind: "session.snapshot", SID: id, Data: snapshot}); err != nil {
		return
	}

	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(readIdleTimeout))
		op, payload, err := wsframe.ReadMessage(c.r, wsframe.DefaultMaxMessageBytes)
		if err != nil {
			return
		}
		switch op {
		case wsframe.OpText, wsframe.OpBinary:
			s.dispatch(c, sess, id, payload)
		case wsframe.OpPing:
			if err := c.writeFrame(wsframe.OpPong, payload); err != nil {
				return
			}
		case wsframe.OpClose:
			return
		}
	}
}

// upgradeWebSocket 完成 RFC 6455 握手并交出原始连接。
//
// 与 /ws 共用：浏览器无法给 WebSocket 设置自定义头，鉴权必须在调用方
// 借 ?token= 完成后再升级。
func upgradeWebSocket(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.Reader, error) {
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, nil, errors.New("missing Sec-WebSocket-Key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return nil, nil, errors.New("hijack unsupported")
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return nil, nil, err
	}
	handshake := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + wsframe.AcceptKey(key) + "\r\n\r\n"
	_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	if _, err := conn.Write([]byte(handshake)); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	_ = conn.SetWriteDeadline(time.Time{})
	return conn, brw.Reader, nil
}

func (s *Server) dispatch(c *wsClient, sess *session.Session, id string, payload []byte) {
	var cmd clientCmd
	if err := json.Unmarshal(payload, &cmd); err != nil {
		s.sendError(c, "命令解析失败: "+err.Error())
		return
	}
	if sess == nil {
		// 系统通道没有会话：只认心跳与 Git 订阅。其余命令一律报错，绝不能让
		// prompt 之类落到 nil 会话上——那是 panic，会带走整个网关进程。
		//
		// Git 订阅挂在系统通道而不是会话通道：Git 面板与「打开的是哪个对话」无关，
		// 而会话连接会随对话开关（关对话、换工作区、删对话）断开重连，
		// 那时订阅要重新建立一遍，面板会短暂失去推送。
		switch cmd.Kind {
		case "ping":
			_ = c.SendJSON(WireEvent{Kind: "pong"})
			return
		case "git.watch":
			// 与 /api/git/* 同一条围栏：只有授权目录里的仓库能被盯。
			cwd, cwdErr := s.authorizedCwd(cmd.Cwd)
			if cwdErr != nil {
				s.sendError(c, cwdErr.Error())
				return
			}
			// 仓库根也必须在授权范围内：`ReadStatus` 同样以仓库根为 `-C`，
			// 不挡的话工作区外的文件改动会被推成 git.changed（见 gitRootAuthorized）。
			if root := gitctl.EnclosingRepo(cwd); root != "" && root != cwd {
				if err := s.ensureCwdAuthorized(root); err != nil {
					s.sendError(c, "该目录属于授权工作区之外的 Git 仓库（"+root+"），不能监视")
					return
				}
			}
			s.startGitWatch(c, cwd, strings.TrimSpace(cmd.Cwd))
			return
		case "git.unwatch":
			// 带 cwd 只停那一个仓库：分栏后另一栏可能还在看别的仓库。
			// 不带 cwd（旧客户端 / 全局退订）停掉这条连接上的全部观察者。
			if strings.TrimSpace(cmd.Cwd) == "" {
				c.clearWatches()
			} else {
				// 必须用与 git.watch **同一套**规范化：订阅键是 realpath，拿原始字符串
				// 去删是删不掉的——工作区本身是软链时，退订永远失败，监督协程会一直在
				// 没人看的时候每 3 秒跑一次 git（正是 AGENTS 禁止的那类空跑）。
				// 这里不再做授权检查：目录可能刚被撤销，那时更要能退掉。
				c.removeWatch(watchKey(cmd.Cwd))
			}
			return
		}
		s.sendError(c, fmt.Sprintf("系统通道不接受命令 %q", cmd.Kind))
		return
	}
	var err error
	switch cmd.Kind {
	case "prompt":
		if cmd.Text == "" && len(cmd.Attachments) == 0 {
			s.sendError(c, "prompt 不能为空")
			return
		}
		atts, attErr := s.decodeAttachments(id, cmd.Attachments)
		if attErr != nil {
			s.sendError(c, attErr.Error())
			return
		}
		// 发 prompt **之前**有没有转录：决定这一轮要不要等「首条消息落盘」再推一次
		// 列表（标题从转录首条消息算）。发出去之后再查可能已经落盘了，那样就永远
		// 不会为这条对话起探针——正是「要等回合结束才有标题」的来源。
		hadTranscript := s.hasTranscript(id)
		// 发话**之前**记下游标：轮末 IM 推送要从这一行之后读答案。
		//
		// 只有这条对话绑定过聊天时才取：取游标要扫一遍转录，而绝大多数对话
		// 根本没绑定（`answerTailFor` 里没有绑定检查，这里挡一次免得白扫）。
		pushSince := 0
		if s.boundToBotChat(id) {
			pushSince = s.answerTailFor(id)
		}
		// priority=now 是「插话」：立刻写进 stdin 并要求 CLI 在当前回合读到它。
		// 只认这一个值——别的取值语义（later）前端用不到，静默降级会骗人。
		var promptID string
		switch cmd.Priority {
		case "":
			// 写 stdin 之前拍一份仓库基线：轮末改动卡据此算「这一轮改了哪些文件」，
			// 把 Bash / 子代理 / MCP 的改动也算进去（见 turn_changes.go）。
			s.NoteTurnStart(sess.CurrentID(), sess.Cwd)
			promptID, err = sess.PromptWithAttachmentsID(cmd.Text, atts)
		case "now":
			promptID, err = sess.PromptInterjectID(cmd.Text, atts)
		default:
			s.sendError(c, fmt.Sprintf("未知的 priority %q（只支持 now）", cmd.Priority))
			return
		}
		if err == nil {
			// 广播必须**先于**下面所有记账工作（touchConversation 会读改写整个
			// conversations.json 并 fsync，NAS 上要几十毫秒）。这条广播是发送方之外
			// 所有设备的「气泡来源」，而前端对它的去重按「上一条 result」切边界：
			// 插话打断一个正在跑的回合时，CLI 几毫秒内就发交棒 result（实测
			// 2.1.335，stdin 写完 ~10ms）；广播要是排在 result 之后到达，去重边界
			// 已经被 result 切走，它会被当成新一轮的回显补出第二条气泡——转录里
			// 只有一条，刷新后又只剩一条，界面与模型两头错乱（用户截图复现过）。
			// 写完 stdin 就广播，磁盘 I/O 放到后面。
			echo := promptEchoOf(cmd, s.attachmentBytes)
			echo.ID = promptID
			echo.At = time.Now().UnixMilli()
			s.broadcastPromptEcho(sess, echo)
			// 首条消息把对话落进持久化列表；**只有用户真的发话才推进列表时间**
			// （打开对话不算，见 `noteConversationMessage`）。
			if info, ok := s.conversationInfo(id); ok {
				created := s.touchConversation(info)
				s.noteConversationMessage(info.ID, time.Now())
				// 这条对话此前不在列表里（新对话的首条消息）：别的设备上还没有
				// 这一行，不广播就只能等它下次自己刷新列表才看得到。
				if created {
					s.BroadcastConversationsChanged()
				}
				// 还没有转录 = 标题还没定：等这一轮跑完（转录落盘）再推一次，
				// 否则别处那行会一直停在「新对话」。**只在有这一层需要时才记**，
				// 逐条 prompt 都记等于每回合让所有连接重扫一遍全部转录。
				if created || !hadTranscript {
					s.watchPendingTurn(id, pendingTurn{})
				}
				if !hadTranscript {
					// 标题是从转录首条消息算的，落盘比回合结束早得多：等它出现就
					// 推一次，别让别的设备在整轮跑完之前一直看到「新对话」。
					s.watchFirstTranscript(id)
				}
				// AI 标题：首条消息（first-prompt）或每条消息（every-prompt）后
				// 直接请求对话模型，不等 CLI、不等回合结束。插话不算「用户发了一轮」。
				if cmd.Priority == "" {
					s.maybeGenerateTitle(id, info.Provider, info.Model, cmd.Text, !hadTranscript)
				}
			}
			// **这一轮的答案也推回绑定过的 IM 聊天**（用户要求：「在 agent 中对话，
			// 回答直接推到机器人」）。
			//
			// 两个前提缺一不可：
			//   - 这条对话绑定过聊天（`PushTurnEnd` 内部查绑定，查不到就什么都不做）。
			//     没绑定就推等于把内容发到用户没预期的聊天里，比不推更糟；
			//   - **不是插话**（`priority=now`）：插话并进当前回合，轮末那条 result
			//     只是交棒，这时候推会把半截答案发出去。
			//
			// 被动回复的窗口从「用户发消息」算起，所以这里只记 since，由轮末的
			// `OnSessionTurnEnd` 统一读答案——与 IM 投递走同一条路，不重复实现一遍。
			if cmd.Priority == "" && s.d.BotsSupervisor != nil {
				s.d.BotsSupervisor.PushTurnEnd(id, pushSince)
			}
		}
	case "interrupt":
		err = sess.Interrupt()
	case "model":
		err = sess.SetModel(cmd.Model)
		if err == nil {
			// meta 不会跟着控制请求变：不补这一下，refreshSessions 报的还是旧模型，
			// 菜单会退回去（多设备也会各说各话）。id 用**当前**会话 id：
			// `/clear` 之后 CLI 换了 id，连接上的参数还是切换前那个。
			s.d.Manager.NoteModelSwitch(sess.CurrentID(), cmd.Model)
		}
	case "permission_mode":
		// **不能在这个读循环上等 CLI 的回包**（SetPermissionMode 会等，最长 ModeTimeout）。
		// 读循环是每条连接单线程的：等的时候同一连接后面的帧全被挡住，而其中最要命的
		// 是审批回包——CLI 可能正挂在 can_use_tool 上等它，于是「切模式」要等审批、
		// 「审批」要等切模式，白等一个超时。
		// 前端本来就不等这个结果：模式以 CLI 上报的 system/status 为准，
		// 失败用 error 事件回（writeFrame 只入队，从别的 goroutine 调是安全的）。
		go func(id, mode string) {
			if err := sess.SetPermissionMode(mode); err != nil {
				s.sendError(c, err.Error())
				return
			}
			// 记进对话元数据：沙箱是进程启动参数，这条对话下次被拉起时按哪个档位起
			// 由这里决定。不记的话，「切了仅查看 → 空闲回收 → 重开」会静默退回全局
			// 默认，而界面上什么都没变（见 conversation.Record.PermissionMode）。
			//
			// **还没有记录的对话不是失败**：新建后还没发过消息的空对话按约定不落
			// 元数据（见 AGENTS 4.4），它的档位此刻只体现在进程与 `settings.permission_mode`
			// 上，下一次建会话时按后者起。把 ErrNotFound 报成「保存权限档位失败」的话，
			// 这个错误会以一条 `error` 事件进消息流，而 `isNewChat` 的判据是「本地有没有
			// 内容」——那条空对话就此不再算空对话，再点「新对话」会又建一条，侧栏里
			// 堆出一串同名「新对话」（截图复现过）。所以这里只吞掉「记录还不存在」，
			// 真写到一半失败（磁盘满、JSON 坏掉）照旧要报出来。
			if s.d.Conversations != nil && id != "" {
				if err := s.d.Conversations.SetPermissionMode(id, mode); err != nil &&
					!errors.Is(err, conversation.ErrNotFound) {
					s.sendError(c, "保存权限档位失败: "+err.Error())
				}
			}
		}(id, cmd.Mode)
		return
	case "permission":
		if cmd.RequestID == "" || cmd.Allow == nil {
			s.sendError(c, "permission 需要 request_id 与 allow")
			return
		}
		err = sess.ReplyPermission(cmd.RequestID, session.PermissionReply{
			Allow:              *cmd.Allow,
			UpdatedInput:       cmd.UpdatedInput,
			UpdatedPermissions: cmd.UpdatedPermissions,
			Message:            cmd.Message,
		})
	case "ping":
		err = c.SendJSON(WireEvent{Kind: "pong", SID: id})
	case "sync":
		// 断线重连补空缺：前端带上会话身份与已经处理过的最大序号，后端把之后的事件
		// 按原顺序补回。补不齐（缓冲淘汰 / 进程重开过）时回 session.resync，让前端
		// 整份重放转录——宁可重画一遍，也不要给一段中间有空缺的消息流。
		events, ok := sess.Replay(cmd.Epoch, cmd.Since)
		if !ok {
			// 必须带上当前序号与身份：前端要据此把水位对齐到今天，否则它下次重连
			// 还会拿一个过时的 since 来，又被判为补不齐，来回 resync 死循环。
			resync, _ := json.Marshal(map[string]any{"seq": sess.Seq(), "epoch": sess.Epoch()})
			_ = c.SendJSON(WireEvent{Kind: "session.resync", SID: id, Data: resync})
			return
		}
		// 一次一帧：逐条 SendJSON 会把补发的历史与此刻正在广播的实时事件交错在一起
		// （两者都只是往发送队列里塞），前端收到的事件顺序就不再是产生顺序。
		//
		// **补 0 条也要回这一帧**：前端在发出 sync 之后就进了「对齐窗口」，实时事件
		// 全压着等这帧到来（1 秒兜底计时器才放行）。不发的话明明没缺口，界面也要
		// 白停一秒。
		if err := c.SendJSON(WireEvent{Kind: "session.replay", SID: id, Data: replayPayload(events)}); err != nil {
			s.sendError(c, err.Error())
		}
		return
	default:
		s.sendError(c, fmt.Sprintf("未知命令 %q", cmd.Kind))
		return
	}
	if err != nil {
		s.sendError(c, err.Error())
	}
}

// decodeAttachments 把前端上行的附件整理成 `protocol.Attachment`。
//
// ## 两条输入形态（都可以）
//
//  1. **内容地址引用**（`ID` 非空）：字节已经由流式上传通道落盘（`PUT/POST
//     /api/attachments/upload`）。这里**不重传字节、不 decode base64**——按 id 从
//     attachstore 索引取回名字/类型/大小，再 `Pin` 登记 `sent:` 引用并建可读别名。
//     这是对齐 dsh 的那条路：上传是独立通道（无类型/大小上限），发送只带引用。
//  2. **内联 base64**（`Data` 非空，老客户端 / 测试）：解码后落盘同上。
//
// ## 不再有类型与大小闸门
//
// 以前这里只收图片 / PDF / 文本，并卡 5MB / 8MB / 1MB / 总量 10MB——那是迁就
// WS 帧 base64 上行（16MB 帧上限）的约束。上传改走流式 HTTP 之后约束不存在了，
// 闸门跟着撤掉（对齐 dsh：`saveFile` 不拒绝任何字节内容与长度）。**别再按
// mediaType 拒收**：压缩包、二进制、视频都能传，模型拿到路径自己处理。
//
// ## 三种附件的路径策略不变（见 `protocol.UserMessageWith`）
//
//   - **图片**（原生 image block 的白名单那四种）：照旧给原生 image block +
//     一条只读路径旁注；
//   - **PDF**：有路径就给路径（8MB 内联太贵），没有才内联 document block；
//   - **其余一切（文本、二进制、压缩包…）**：有路径就只给 `fileHandleText` 路径
//     引用，不内联内容；没有路径才内联 `<file name=…>`。
//
// 建别名失败（存储没启用 / 磁盘满）时**静默退回内联**：给模型一个读不到的路径
// 比多花几个 token 糟得多。
func (s *Server) decodeAttachments(sessionID string, in []wireAttachment) ([]protocol.Attachment, error) {
	if len(in) == 0 {
		return nil, nil
	}
	out := make([]protocol.Attachment, 0, len(in))
	for _, a := range in {
		name := strings.TrimSpace(a.Name)
		if name == "" {
			name = "attachment"
		}
		if len(name) > 200 {
			name = name[:200]
		}
		mediaType := strings.ToLower(strings.TrimSpace(a.MediaType))
		if mediaType == "" {
			mediaType = "application/octet-stream"
		}
		// **引用形态**：字节已由上传通道落盘，按 id 查索引 + Pin。
		if id := strings.TrimSpace(a.ID); id != "" {
			if s.d.Attachments == nil {
				return nil, errors.New("附件存储未启用，无法提交已上传的附件")
			}
			meta, err := s.d.Attachments.Adopt(id, "", name, mediaType)
			if err != nil {
				if errors.Is(err, attachstore.ErrNotFound) {
					return nil, fmt.Errorf("附件 %s 的字节不存在（上传未完成或已被删除）", name)
				}
				return nil, err
			}
			att := protocol.Attachment{Name: meta.Name, MediaType: meta.MediaType, Size: meta.Size}
			// 光栅图片必须拿到**字节**才能进原生 image block（`protocol.UserMessageWith`
			// 要 base64 的 source）。只对这四种读字节，其余（zip / pdf / 二进制…）一律
			// 走路径引用，不把 GB 级文件读进内存。
			if isRasterImageType(meta.MediaType) {
				data, err := s.d.Attachments.Get(id)
				if err != nil {
					return nil, fmt.Errorf("附件 %s 的字节读取失败: %w", meta.Name, err)
				}
				att.Data = data
				att.Size = int64(len(data))
			}
			att.Path = s.readableAttachmentPathByID(sessionID, meta)
			// 没有可读路径（聊天模式没有文件工具 / Pin 失败）时 `UserMessageWith`
			// 会退回内联——那就必须把字节取回来，否则内联的是空内容（文本变空
			// `<file>`、PDF 变空 document）。路径存在时保持不读，省内存。
			if att.Path == "" && att.Data == nil {
				data, err := s.d.Attachments.Get(id)
				if err != nil {
					return nil, fmt.Errorf("附件 %s 的字节读取失败: %w", meta.Name, err)
				}
				att.Data = data
				att.Size = int64(len(data))
			}
			out = append(out, att)
			continue
		}
		// **内联形态**（老客户端 / 测试）：解码后落盘。
		data, err := base64.StdEncoding.DecodeString(a.Data)
		if err != nil {
			return nil, fmt.Errorf("附件 %s 解码失败: %w", name, err)
		}
		if len(data) == 0 {
			return nil, fmt.Errorf("附件 %s 为空", name)
		}
		att := protocol.Attachment{Name: name, MediaType: mediaType, Data: data}
		att.Path = s.readableAttachmentPath(sessionID, name, mediaType, data)
		out = append(out, att)
	}
	return out, nil
}

// isRasterImageType 判断是不是能进原生 image block 的四种光栅格式。
//
// **只认这四种**（CLI 的 `ImageMediaType`）：svg / bmp / tiff 等其它 `image/*`
// 走路径引用，塞进原生块会被上游拒绝（`image media type not supported`）。
func isRasterImageType(mediaType string) bool {
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	}
	return false
}

// readableAttachmentPathByID 与 readableAttachmentPath 同一语义，但字节已在存储里。
//
// 聊天模式同样返回空串：那边没有文件工具，路径引用是一条不可能执行的指令。
func (s *Server) readableAttachmentPathByID(sessionID string, meta attachstore.Meta) string {
	if s.conversationIsChat(sessionID) || s.d.Attachments == nil {
		return ""
	}
	path, err := s.d.Attachments.Pin(meta.ID, meta.Name, meta.MediaType, sessionID, nil)
	if err != nil {
		return ""
	}
	return path
}

// readableAttachmentPath 把字节钉住并返回可读路径；失败返回空串（退回内联）。
//
// 存两份是刻意的：blob（裸 sha 名，内容寻址的唯一真源）+ `files/<sha>/<原名>` 硬链接
// （给模型看的可读名）。硬链接不额外占空间，删掉任一个都不影响另一个。
//
// **必须登记一个 `sent:` 永久引用**（`attachstore.Pin`），不能只写字节：
//
//	文本附件的路径进了消息正文，就与转录同寿。前端发送时会 `Unref` 掉草稿键
//	（那是「输入框不要了」），如果这里没有第二个引用，最后一个引用消失时后端会
//	把字节连同索引条目一起删掉——于是历史对话里那条路径永远 404，而界面上什么
//	都看不出来。踩过一次：发出去的文本附件在索引里消失、`files/` 里留下一个
//	谁都不认识的文件（硬链接数从 2 变 1，`DeleteOrphans` 也扫不到它）。
//
// **聊天模式返回空串**（不建路径、不 Pin）：那里没有文件工具，路径引用的
// `fileHandleText` 是一条不可能执行的指令（见 docs/pitfalls/session-modes.md 4.24）。
// 返回空串后 `protocol.UserMessageWith` 会把文本 / PDF 就地内联（`<file name=…>` /
// document block），图片也只保留原生 image block（不再附 `imageHandleText` 那条
// 「用路径去改图」的旁注）。空对话还没有 conversations.json 记录时，看进程报的
// 模式（`Info.Mode`）；没有进程时按标准算。
func (s *Server) readableAttachmentPath(sessionID, name, mediaType string, data []byte) string {
	if s.conversationIsChat(sessionID) {
		return ""
	}
	if s.d.Attachments == nil {
		return ""
	}
	id := attachstore.Hash(data)
	path, err := s.d.Attachments.Pin(id, name, mediaType, sessionID, data)
	if err != nil {
		return ""
	}
	return path
}

// conversationIsChat 报告这条对话是不是聊天模式（理由见 readableAttachmentPath）。
//
// 与 `conversationMode` 同一口径：记录优先、没有记录才落到进程报的。
func (s *Server) conversationIsChat(sessionID string) bool {
	if sessionID == "" {
		return false
	}
	fallback := ""
	if info, ok := s.conversationInfo(sessionID); ok {
		fallback = info.Mode
	}
	return s.conversationMode(sessionID, fallback) == manager.ModeChat
}

// attachmentBytes 按内容地址从附件存储读一份字节；存储没启用或读不到返回 nil。
//
// 给 `promptEchoOf` 取图片字节用（流式上传形态下 wireAttachment 不带 data）。
func (s *Server) attachmentBytes(id string) []byte {
	if s.d.Attachments == nil {
		return nil
	}
	data, err := s.d.Attachments.Get(id)
	if err != nil {
		return nil
	}
	return data
}

// broadcastPromptEcho 把一条刚写进 stdin 的提示词广播给同一会话的其他连接。
//
// 前端的气泡是本地乐观插入的，而 CLI 不带 `--replay-user-messages` 时不会把 stdin
// 里的消息回显回来：不广播的话，另一台设备/另一个标签只会看到模型突然开始思考，
// 用户刚发的那句话凭空消失。
//
// 只在写 stdin 成功后调用；发送方自己的连接也会收到，前端按内容去重（已经本地插过
// 那条气泡）直接丢弃，所以不需要区分「除我之外」。
//
// 同时记在会话上：进程刚被拉起时前端要等 `conversation.state` 推送才去连会话 WS，
// 广播可能早于订阅建立——迟连上来的连接从 `session.snapshot` 里的 `prompt_echoes`
// 拿到它（见 Session.RecordPromptEcho）。
func (s *Server) broadcastPromptEcho(sess *session.Session, echo promptEcho) {
	if s.d.Hub == nil || sess == nil {
		return
	}
	topic := sess.CurrentID()
	if topic == "" {
		return
	}
	b, err := json.Marshal(echo)
	if err != nil {
		return
	}
	sess.RecordPromptEcho(b)
	s.d.Hub.Broadcast(topic, WireEvent{Kind: "prompt.echo", SID: topic, Data: b})
}

// broadcastPromptEchoText 把一条**没人亲手发**的投递补成用户气泡广播。
//
// 这条链路是给 IM 机器人（`DeliverBotChat`）与自动化任务（`DeliverScheduledTask`）
// 用的：两者都不走浏览器的上行命令，而前端的气泡只有两个来源——本机乐观插入
// （`appendUser`）与这条广播（`appendPromptEcho`）。少了广播，正开着这条对话的
// 设备上只会看到模型突然开始回答，用户发的那句话不出现；更糟的是**没有 user 条目
// 就不切轮**（`isTurnHead` 只认 `kind === "user"`），新一轮的正文被并进上一轮，
// 界面看起来就是「这一轮永远跑不完、后面的话全挤在一起」。
//
// CLI 的 `--replay-user-messages` 回显帮不上忙：后端认出来（`protocol.ReplayUserUUID`）
// 之后**有意不再转给前端**，那是为了本机乐观气泡去重，对「没人乐观插入过」的
// 投递恰恰什么都不剩。
//
// **图片要一起广播**：IM 里发的图在别的设备上看不到的话，界面上就只剩一句
// 「这张图里的报错是什么」，而模型显然看到了图——用户会以为图丢了。
// 文件只报名字（与 `promptEchoOf` 同一口径：前端按名字画「附件：xxx」）。
//
// 这条路径的竞态最明显：进程往往正是这次投递才被拉起来的（空闲回收后 / 首次），
// 前端收到启动推送才去订阅，几乎必输给广播——所以 id / At 与快照补齐缺一不可。
func (s *Server) broadcastPromptEchoText(sess *session.Session, text, promptID string, attachments []protocol.Attachment, interjected bool) {
	if sess == nil || (text == "" && len(attachments) == 0) {
		return
	}
	echo := promptEcho{ID: promptID, Text: text, At: time.Now().UnixMilli(), Interjected: interjected}
	for _, a := range attachments {
		mediaType := strings.ToLower(strings.TrimSpace(a.MediaType))
		if strings.HasPrefix(mediaType, "image/") {
			echo.Image = append(echo.Image, echoImage{
				Name: a.Name, MediaType: mediaType, Data: base64.StdEncoding.EncodeToString(a.Data),
			})
			continue
		}
		echo.Files = append(echo.Files, a.Name)
	}
	s.broadcastPromptEcho(sess, echo)
}

// promptEchoOf 把上行命令里的正文与附件整理成广播载荷。
//
// 图片要带字节（data URL）：流式上传形态下 `Data` 是空的，得按 `ID` 从存储读；
// 读不到就退回名字（宁可别处少一张图，也别发空 base64 造出一张破图）。
// 只对光栅图片读字节，其余一律只报名字。
func promptEchoOf(cmd clientCmd, loadImage func(id string) []byte) promptEcho {
	echo := promptEcho{Text: cmd.Text, Interjected: cmd.Priority == "now"}
	for _, a := range cmd.Attachments {
		mediaType := strings.ToLower(strings.TrimSpace(a.MediaType))
		if strings.HasPrefix(mediaType, "image/") {
			data := a.Data
			if data == "" && a.ID != "" && loadImage != nil {
				if raw := loadImage(a.ID); len(raw) > 0 {
					data = base64.StdEncoding.EncodeToString(raw)
				}
			}
			if data != "" {
				echo.Image = append(echo.Image, echoImage{Name: a.Name, MediaType: mediaType, Data: data})
				continue
			}
		}
		echo.Files = append(echo.Files, a.Name)
	}
	return echo
}

func (s *Server) sendError(c *wsClient, msg string) {
	b, _ := json.Marshal(map[string]string{"message": msg})
	_ = c.SendJSON(WireEvent{Kind: "error", Data: b})
}
