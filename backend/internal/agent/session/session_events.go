// 事件出口：分配序号、写进有界重放缓冲、交给上层广播，以及 /clear 之后的 epoch。
package session

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"time"

	"ccweb/backend/internal/agent/protocol"
)

// Event 是会话向上层抛出的事件。
//
// Seq 是这条事件在**本会话**里的单调序号，供断线重连补发使用（见 Replay）：
// 前端记住处理过的最大 Seq，重连时带上它，后端把这段空缺按原顺序补回去。
// 只有会话自己产生的事件有 Seq；网关直发的错误回包之类不需要。
type Event struct {
	Kind string          `json:"kind"`
	Data json.RawMessage `json:"data"`
	Seq  uint64          `json:"seq,omitempty"`
	// Topic 是**这条事件该投给哪个会话 topic**；空表示由上层按 CurrentID() 决定。
	//
	// 目前只有 `session.replaced` 会自己指定：它正是「id 要换了」的通知本身，
	// 而收到它的那一刻订阅者还都在**旧** topic 上（搬订阅是上层处理完这条之后的
	// 事）。按新 id 发就没人收得到，前端永远不知道该换，界面停在旧 id 上、
	// 后续事件一条也收不到——症状是「/clear 之后会话像冻结了」。
	Topic string `json:"-"`
	// CLIType 是 `KindCLI` 事件对应的原始协议 type（`stream_event` / `result` /
	// `assistant` …）。它不进入 WS 线格式，只给上层观察者用——host 侧 decode 统计
	// 靠它一眼分出要量的帧，不用把整行 CLI JSON 再解析一遍。
	CLIType string `json:"-"`
}

// 事件重放缓冲的下限。
//
// 断线期间 CLI 照样在跑，一轮长任务能产出上百条事件（流式增量、工具调用与结果）。
// 缓冲只回答一个问题：「刚才断的那一小会儿漏了什么」。超出上限就说明缺得太多，
// 由调用方退回整份转录回放（Replay 返回 ok=false）——宁可重画一遍，也不要给出
// 一段中间有空缺的消息流。
//
// 变量而非常量：测试要把它调小来验证淘汰行为。
var (
	replayMaxEvents = 4096
	replayMaxBytes  = 4 << 20
)

// 事件类型。
const (
	KindSessionReady = "session.ready"
	KindSessionState = "session.state"
	KindCLI          = "cli"
	KindPermission   = "permission"
	// KindPermissionResolved 通知所有观察该会话的连接：这条审批已经有结论了。
	// 审批是**会话级**事实而不是浏览器本地状态——同一时刻可能有好几台设备/
	// 好几个标签页都收到了同一个 can_use_tool，其中一台批准之后，CLI 只会
	// 继续往下跑，不会再发任何东西暗示「这条已经处理完」，所以必须由后端广播。
	KindPermissionResolved = "permission.resolved"
	// KindSessionReplaced 表示 CLI 换了会话 id（`/clear` 之后它会新开一份转录，
	// 之后的轮次都写在新 id 下）。
	//
	// 上层必须据此把对话元数据迁到新 id：否则重开对话时按旧 id `--resume`，
	// 用户会拿回**自己刚刚清掉**的上下文。`data` 是 `{from, to}`。
	KindSessionReplaced = "session.replaced"
	// KindSessionTitle 表示 CLI 报上来了一个新的会话名
	// （`system/session_title_changed`）。
	//
	// 它是**别处改的名字**：终端里的 `/rename`、IDE 插件、`--name`，或者别的客户端
	// 发的 rename_session。自动 AI 标题不在这条流上（见 protocol.SessionTitleOf）。
	// `data` 是 `{title, session_id}`。
	//
	// 上层要把它并进 conversations.json：那边没有这条链路的话，在终端里改过的名字
	// 到这边看不见、下一次重命名还会被这边的旧标题盖回去。
	KindSessionTitle = "session.title"
	KindError        = "error"
	KindClosed       = "closed"
	// KindInterjection 标记 CLI 回显了一条**我们写过**的消息，且那条是插话。
	//
	// 转录回放没法从 jsonl 判断插话（实测 2.1.330：`priority=now` 的消息与排队投递
	// 的消息在转录里字段完全相同，连 `queue-operation` 与 `turnPosition` 都一样）。
	// 所以这个事实只能在写 stdin 的那一刻、靠 `--replay-user-messages` 的回显拿到。
	// `data` 是 `{uuid}`——uuid 与转录里那条 user 行的 `uuid` 是同一个值（实测），
	// 上层据此落到 `<session>/interjections.jsonl`，回放时再取回。
	// 前端不认识这个 kind（落到 applyEvent 的 default 分支忽略），它只给装配层用。
	KindInterjection = "session.interjection"
	// KindSessionAgents 表示「这条会话还有几个后台活在跑」变了
	// （见 Session.ActivityCounts）。`data` 是 `{id, agents, jobs}`。
	//
	// 为什么要单独一条：主任务把活交给后台子代理之后 CLI 就把主会话标回 ready 了，
	// `session.state` 一路都是 ready——侧栏那一行只看状态就会在子代理还干着活的时候
	// 显示「空闲」，运行中的转圈永远不出现。而 `live` 也不行：子代理跑在主会话的
	// **同一个进程**里，进程活着不代表这一轮还在跑。
	//
	// 前端不认这个 kind（落到 applyEvent 的 default 分支忽略）；装配层据此推一条
	// 系统通道的单行 `conversation.agents`，没打开这条对话的设备也能把侧栏对齐。
	KindSessionAgents = "session.agents"
)

// emitData 把一个结构体编成 Event 交给上层；编码失败时降级为纯文本错误事件。
//
// **不管有没有上层订阅者都要记进重放缓冲**：emit 为空只说明这一刻没有人在听
// （测试、或者网关还没接上），事件本身照样是会话历史的一部分，断线重连要补的
// 正是这一段。
//
// **编号与广播必须在同一把锁里完成**（`emitMu`）。`record` 的锁只管「分配序号 +
// 入缓冲」，出了锁再 emit 的话，两个 goroutine 的广播顺序可能与序号相反：读循环
// 拿到 seq 11 先发、网关侧（Interrupt / forgetPermission / setState）的 seq 10
// 后发，前端按到达顺序应用，消息流顺序就乱了——而序号是前端去重与排序的唯一依据。
// 这不是理论问题：`setState` 由写 stdin 的 goroutine 触发，审批结论由网关的读循环
// 触发，两者本来就会并发。
func (s *Session) emitData(kind string, v any) {
	s.emitTo("", kind, v)
}

// emitTo 与 emitData 相同，但可以指定这条事件的路由 topic（空 = 由上层按
// CurrentID() 决定）。见 Event.Topic。
func (s *Session) emitTo(topic, kind string, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		b, _ = json.Marshal(map[string]string{"message": err.Error()})
		kind = KindError
	}
	s.emitRaw(topic, kind, "", b)
}

// emitCLI 把一条 CLI 原始帧作为 `cli` 事件送出，并把协议 type 写在 Event.CLIType
// 上（见那个字段的注释）。数据保持原来的 JSON 形态。
func (s *Session) emitCLI(env protocol.Envelope) {
	b, err := json.Marshal(env.Raw)
	if err != nil {
		b, _ = json.Marshal(map[string]string{"message": err.Error()})
		s.emitRaw("", KindError, "", b)
		return
	}
	s.emitRaw("", KindCLI, env.Type, b)
}

// emitRaw 是编号 + 入缓冲 + 上层广播的共同出口（见 emitData 的注释）。
func (s *Session) emitRaw(topic, kind, cliType string, b []byte) {
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	ev := s.record(Event{Kind: kind, Data: b, Topic: topic, CLIType: cliType})
	if s.emit == nil {
		return
	}
	s.emit(ev)
}

// record 给事件编号并放进重放缓冲，返回带 Seq 的事件。
func (s *Session) record(ev Event) Event {
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	s.replaySeq++
	ev.Seq = s.replaySeq
	s.replay = append(s.replay, ev)
	s.replayBytes += len(ev.Data)
	// 两头都要收：条数上限挡住"很多条小事件"，字节上限挡住"少数几条巨大事件"
	// （一次工具结果可以是几百 KB）。切掉的都是最旧的那些。
	//
	// **切掉的位置要显式置零**：`s.replay = s.replay[1:]` 只是挪了切片头，底层数组
	// 里那个槽位仍然指向被淘汰的 Event（含最多几百 KB 的 Data）。`replayBytes`
	// 已经把这些字节扣掉了，可 GC 拿不回来——直到 append 触发一次扩容。稳态下常驻
	// 内存是 `replayMaxBytes` 的两倍以上，一条 1MB 的 tool_result 被淘汰后仍钉着。
	for len(s.replay) > replayMaxEvents || (s.replayBytes > replayMaxBytes && len(s.replay) > 1) {
		s.replayBytes -= len(s.replay[0].Data)
		s.replay[0] = Event{}
		s.replay = s.replay[1:]
	}
	return ev
}

// newUUIDv4 生成 RFC 4122 v4 UUID。
//
// CLI 的 user 行 `uuid` 是标准 UUID（实测），这里用同一格式避免它做校验时拒绝。
// 不用第三方库：16 个随机字节 + 版本位 + 变体位就够。
func newUUIDv4() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// 拿不到随机数时退回时间戳：uuid 只用于「认回自己写的那条消息」，
		// 不参与任何安全判定，单调时间戳足够唯一。
		return fmt.Sprintf("00000000-0000-4000-8000-%012x", time.Now().UnixNano()&0xffffffffffff)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// newEpoch 生成一个会话对象身份串。
//
// 不用 UUID 库：这里只需要"同一个进程内不重复、跨进程重启也不同"。时间戳 + 计数器
// 足够，而且它是给前端做等值比较用的，不参与任何安全判定。
func newEpoch() string {
	epochSeed.Add(1)
	return fmt.Sprintf("%x-%x", time.Now().UnixNano(), epochSeed.Load())
}

var epochSeed atomic.Uint64

// Epoch 返回这条会话对象的身份串（见 Session.epoch）。
func (s *Session) Epoch() string { return s.epoch }

// Replay 从 sinceSeq 之后开始补发事件。
//
// sinceEpoch 是前端记下的会话身份：与当前不一致（进程被重启过，seq 从头开始）时
// 直接判为补不齐，调用方改为整份重放转录——否则会把新进程的前几条事件当成老进程
// 的续集拼上去，消息流彻底对不上。
func (s *Session) Replay(sinceEpoch string, sinceSeq uint64) ([]Event, bool) {
	if sinceEpoch != s.epoch {
		return nil, false
	}
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	// since 比当前序号还大：不是这条会话发出来的，同样不可信。
	if sinceSeq > s.replaySeq {
		return nil, false
	}
	if sinceSeq == s.replaySeq {
		return nil, true
	}
	// 缓冲里最旧的一条必须不晚于 since+1；否则中间那段已经被淘汰，补不齐。
	if len(s.replay) == 0 || s.replay[0].Seq > sinceSeq+1 {
		return nil, false
	}
	out := make([]Event, 0, len(s.replay))
	for _, ev := range s.replay {
		if ev.Seq > sinceSeq {
			out = append(out, ev)
		}
	}
	return out, true
}

// Seq 返回当前已发出的最大事件序号（前端据此判断要不要补发）。
func (s *Session) Seq() uint64 {
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	return s.replaySeq
}
