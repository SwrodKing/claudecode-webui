package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/timeline"
)

// conversationEntry 是侧栏对话列表的一行：history（转录） + 应用元数据 + 实时会话。
type conversationEntry struct {
	ID        string    `json:"id"`
	Cwd       string    `json:"cwd"`
	Title     string    `json:"title"`
	CreatedAt time.Time `json:"created_at"`
	// LastActive 是最后一次**打开**这条对话的时间。
	//
	// 它**不该拿来渲染那一行、也不该拿来排序**：打开一条历史对话只是看一眼，
	// 对话内容一个字都没变，按它排序会让每点开一条就把它顶到最前、时间显示成
	// 「刚刚」，再也看不出这条对话真正结束在什么时候。
	LastActive time.Time `json:"last_active"`
	// LastMessageAt 是**用户自己说的最后一句话**的时间：侧栏那一行显示、
	// 并且据此排序的时间（与 `CreatedAt` 取 max，见 `conversationListTime`）。
	//
	// 两个来源取较大者：应用元数据记的用户消息时间（`Record.LastMessageAt`，发消息
	// 那一刻就更新，不必等转录落盘）、转录里最后一条用户消息（`history.Session.
	// LastUserMessageAt`，老对话没有元数据字段时兜底）。
	//
	// **它不含模型输出、也不含打开时间**：助手正文、思考、工具回包、子代理、CLI
	// 注入的提醒都不推进它。对齐 DSH 的 `sessionListMetadata.lastPromptAt`——那里
	// 也只在 `user/message && source.kind === 'user'` 时推进，否则一轮跑 10 分钟
	// 的对话每吐一个工具就重新排一次序。
	//
	// 零值表示「这条对话里还没有人说过话」（新建的空对话 / 只有助手行的老转录），
	// 排序时用 `CreatedAt` 兜底。**不要回落到 `LastActive`**。
	LastMessageAt time.Time `json:"last_message_at,omitzero"`
	// FileModTime 是这条对话**转录文件的 mtime**：保留期倒计时的起点。
	//
	// claude 的清理 sweep 按文件 mtime 判定（不看内容里的 timestamp），所以只有它
	// 能算「还剩几天过期」。三个时间轴都替代不了它：
	//   - `CreatedAt` 是创建时刻，与「最后一次写盘」不是一回事；
	//   - `LastMessageAt` 只认用户说的话，助手行追加会 touch 文件却不动它；
	//   - `LastActive` 是打开时间，我们打开对话**不写转录**（不续命）。
	//
	// 没有转录的条目（空对话 / 转录已被清理掉的空壳）这里是零值 → 前端不显示倒计时。
	FileModTime time.Time `json:"file_mod_time,omitzero"`
	Messages    int       `json:"messages"`
	Archived    bool      `json:"archived"`
	// Pinned 只是侧栏排序偏好：前端把置顶的排在同组最前，后端不替它排序。
	Pinned bool `json:"pinned"`
	// ForkedFrom 是这条对话分叉自哪一条（原对话 id）；空表示不是分叉。
	//
	// 转录里查不到这层关系（CLI 复制出来的 jsonl 与普通转录同构），所以必须由
	// `conversations.json` 带出来。前端只用它做展示，不去解析原对话还在不在。
	ForkedFrom string `json:"forked_from,omitempty"`
	// Bot 是这条对话的**来源聊天**：从哪个 IM 机器人 / 聊天投递出来（空 = 不是）。
	//
	// **现算，不存 `conversations.json`**：`bots.json` 的绑定已经记着「哪条聊天用
	// 哪条对话」，反查一次即可，而两处都存就得在「机器人改名 / 删机器人 / 换绑
	// 工作区 / `/clear` 换 id」四条写路径上同步清，漏一条就是一个对不上的标记。
	//
	// 反查得到的是**现在**的绑定：机器人被删之后这条历史对话就不再标了——那正是
	// 「这个来源还成不成立」的正确答案（照 `conversation.Record` 里 `ForkedFrom` 的
	// 同一条尺子：标记是给界面看的，不承担「这条对话是什么」的永久身份）。
	Bot string `json:"bot,omitempty"`
	// Schedule 是**此刻有自动化任务往这条对话投递**（空 = 没有）。
	//
	// 与 `Bot` 独立、可同时有：一条 `new-reuse` 任务的对话同时绑在某个群里，那一轮
	// 既是任务投递、答复也会推回聊天（见 `DeliverScheduledTask` 的 `botSince`）。
	//
	// 两种来源都算，**只看 `Target` 会漏掉一整类对话**（见 `scheduleOrigins`）：
	// `conversation` / `new-reuse` 钉在一条固定对话上看 `Target`；`new-each` 每次
	// 新建、`Target` 永远是空的，只能靠 `Deliveries` 认出来。
	Schedule string `json:"schedule,omitempty"`
	Live     bool   `json:"live"`
	State    string `json:"state,omitempty"`
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
	// Mode 是这条对话的会话模式（standard / minimal）。以 conversations.json 里记的为准：
	// 那才是用户的选择，进程被回收之后重开要按它起来。
	Mode string `json:"mode,omitempty"`
	// PermissionMode 是这条对话的权限档位（default / acceptEdits / plan / dontAsk /
	// bypassPermissions，以及本项目新增的 workspaceEdit / readOnly）。
	//
	// 列表要带上它：前端「当前选中哪一档」以**这条对话自己的**记录为准，不是以
	// 设置里的全局默认为准——两者本来就可以不同（默认只决定新建时用哪一档）。
	PermissionMode string `json:"permission_mode,omitempty"`
	// Pending 是这条对话**此刻有多少条审批/提问在等用户决定**（只对存活会话有意义）。
	//
	// 会话通道上的 `permission` 事件只发给订阅了这条对话的连接，而「另一条对话卡在
	// 审批上」恰恰要告诉没打开它的标签页（定时任务新建的、别的设备上的）。所以列表
	// 带上这个数：前端刷新列表时就能把「哪几条在等」对齐一次，不必为此重扫转录。
	// 实时变化由系统通道的 `session.attention` 补，见 BroadcastSessionAttention。
	Pending int `json:"pending,omitempty"`
	// Agents / Jobs 是这条对话**此刻还在跑的后台活**（子代理 / 后台命令与 MCP 调用）。
	//
	// **侧栏那一行的转圈要用它，不能只看 `state`**：主任务把活交给后台子代理之后
	// CLI 会把主会话标回 `ready`，`state` 于是一路都是 ready——界面上写着「空闲」，
	// 而子代理还在干活（用户报的「主对话已停止，子代理还在跑，左边的转圈没出现」）。
	// `live` 也回答不了：子代理跑在主会话的**同一个进程**里。
	//
	// 口径与 `session.ArchiveBlockers` 的两档完全一致（`local_agent` 是子代理，
	// 其余是后台活，`ambient` 不算），前端 `conversationStatus` 与
	// `localArchiveBlockers` 读的也是同一个判断。
	//
	// 实时变化由 `session.agents` → 系统通道的 `conversation.agents` 单行推送补，
	// 见 BroadcastConversationAgents。
	Agents int `json:"agents,omitempty"`
	Jobs   int `json:"jobs,omitempty"`
	// Usage 是 host 结算并落盘的用量投影（上下文 / 会话累计 / 缓存 / decode），
	// 重开对话时用来还原底部统计；与 session_stats 合成后下发。
	Usage json.RawMessage `json:"usage,omitempty"`
	// SessionStats 是 host 侧累积的整会话 decode 统计（对齐 DSH 的 sessionStats）。
	// 与 Usage 分开存：Usage 是结算后的完整投影（整体覆盖），这份是按请求增量累加
	// 的 decode 原料；下发时由 usageJSONOfRecord 合成一份。
	SessionStats *conversation.SessionStats `json:"session_stats,omitempty"`
	// SupersededBy 非空表示这条是「被 `/clear` 取代的旧历史」（指向清空后的新 id）。
	//
	// 只有带 `include_superseded=1` 的请求（历史记录页）才会拿到这些条目：它们
	// 不进侧栏，但**必须能在历史记录里找到并点回去**——用户的 `/clear` 常常是误触，
	// 而旧转录完完整整躺在磁盘上，藏起来等于告诉他「对话没了」。
	// 打开一次就恢复：`Store.Touch` 会清掉那个标记（见 handleCreateSession）。
	SupersededBy string `json:"superseded_by,omitempty"`
}

// handleListConversations 合并 claude 转录、应用元数据和当前存活会话。
//
// 这是左侧栏的唯一数据源：即使后端重启、所有进程都没了，转录与元数据仍然
// 能列出历史对话；live/state 只是附加信息。
func (s *Server) handleListConversations(w http.ResponseWriter, r *http.Request) {
	byID := make(map[string]*conversationEntry)
	deleted := make(map[string]bool)
	// superseded 是「被 /clear 取代的旧历史」：记录还在，但**侧栏不列**——旧转录
	// 仍在磁盘上，不挡的话会与清空后的那条并列出现。
	//
	// 历史记录页要能看见它们（`include_superseded=1`）：用户的 `/clear` 常常是误触，
	// 那份转录完完整整躺在磁盘上，藏起来等于告诉他「对话没了」。同一个接口的两种
	// 视图，不是第二个接口——两边要用同一套转录摘要、归档状态与 pending 合并逻辑。
	includeSuperseded := false
	if raw := r.URL.Query().Get("include_superseded"); raw != "" {
		includeSuperseded, _ = strconv.ParseBool(raw)
	}
	superseded := make(map[string]bool)
	// withTranscript 记住哪些 id 是 claude 真的写过转录的（第 1 步扫出来的）。
	withTranscript := make(map[string]bool)
	ensure := func(id string) *conversationEntry {
		if e, ok := byID[id]; ok {
			return e
		}
		e := &conversationEntry{ID: id}
		byID[id] = e
		return e
	}

	// 1) claude 转录：标题、消息数、创建时间、最后一句用户消息时间。
	if hist, err := history.List(s.d.HistoryDir); err == nil {
		for _, h := range hist {
			e := ensure(h.ID)
			e.Cwd = h.Cwd
			e.Title = h.Title
			e.Messages = h.Messages
			// 创建时间取转录第一行，**不是** `h.UpdatedAt`：后者是整份 jsonl 的
			// 最后活动时间，拿它当创建时间会让「创建」永远等于「最后活动」，
			// 前端 `max(created_at, last_message_at)` 那个公式直接退化成一个值。
			e.CreatedAt = h.CreatedAt
			// 侧栏那一行的时间只认用户自己说的话（`h.LastUserMessageAt`）：
			// 助手正文、工具回包、子代理都不推进它。老对话（元数据里还没这个字段）
			// 靠它兜底。**不写 last_active**——那不是打开时间。
			e.LastMessageAt = h.LastUserMessageAt
			// 保留期倒计时的起点：转录文件的 mtime（见 `FileModTime` 的注释）。
			e.FileModTime = h.FileModTime
			withTranscript[h.ID] = true
		}
	}

	// 2) 应用元数据：自定义标题、归档/删除、最近打开时间、模型信息。
	if s.d.Conversations != nil {
		for _, rec := range s.d.Conversations.List() {
			e := ensure(rec.ID)
			if e.Cwd == "" {
				e.Cwd = rec.Cwd
			}
			if rec.Title != "" {
				e.Title = rec.Title
			}
			// 创建时间**取较早的那个非零值**，不是较晚的。
			//
			// 转录里的 `CreatedAt` 是真实创建时刻；元数据里的 `rec.CreatedAt`
			// 在「收养一条老转录」时是**收养那一刻**（`Ensure` 只在字段为空时
			// 写 `time.Now()`），比真实创建晚得多。取较晚的话，一条 1 月的对话
			// 被 11 月收养后会带着 11 月的创建时间参与排序，比它真实的最后一句
			// 用户消息还新——它就被顶到最前面，而内容一个字都没变。
			if e.CreatedAt.IsZero() || (!rec.CreatedAt.IsZero() && rec.CreatedAt.Before(e.CreatedAt)) {
				e.CreatedAt = rec.CreatedAt
			}
			if rec.LastActive.After(e.LastActive) {
				e.LastActive = rec.LastActive
			}
			// 用户消息时间以元数据为准（发消息那一刻就写过，比转录落盘更早、
			// 也不受转录截断影响）。两个来源取较大者。
			if rec.LastMessageAt.After(e.LastMessageAt) {
				e.LastMessageAt = rec.LastMessageAt
			}
			e.Archived = rec.Archived
			e.Pinned = rec.Pinned
			e.ForkedFrom = rec.ForkedFrom
			e.Provider = rec.Provider
			e.Model = rec.Model
			e.Effort = rec.Effort
			e.Mode = rec.Mode
			e.PermissionMode = rec.PermissionMode
			// 用量投影与 session_stats 合成一份下发：前端只消费这一份，不再自己拼。
			e.Usage = s.usageJSONOfRecord(rec.Usage, rec.SessionStats)
			if rec.SessionStats != nil {
				stats := *rec.SessionStats
				e.SessionStats = &stats
			}
			if rec.Deleted {
				deleted[rec.ID] = true
				delete(byID, rec.ID)
			}
			// 被 `/clear` 取代的旧历史：记录留着（`include_superseded=1` 时历史记录
			// 里能翻到），但不再出现在侧栏。不留这一步的话，旧转录仍在磁盘上、
			// 标题也还在，第 1 步扫转录会把「清空前」那条重新列出来，侧栏同时出现两条。
			if rec.SupersededBy != "" {
				superseded[rec.ID] = true
				if includeSuperseded {
					e.SupersededBy = rec.SupersededBy
					// 这里**不再补 `LastMessageAt`**：墓碑记录只存最小信息
					// （见 `conversation.Rekey`），它带着原始 `created_at`，
					// 而排序/显示走 `conversationListTime` 的
					// `max(created_at, last_message_at)`——补一份等于把同一个值
					// 写两遍，还让「这条对话没人说过话」这件事看不出来。
				} else {
					delete(byID, rec.ID)
				}
			}
		}
	}

	// 3) 当前存活会话：空对话（还没有转录）也要出现在列表里。
	for _, info := range s.d.Manager.List() {
		if deleted[info.ID] || superseded[info.ID] {
			continue
		}
		e := ensure(info.ID)
		if e.Cwd == "" {
			e.Cwd = info.Cwd
		}
		e.Live = true
		e.State = info.State
		if info.Provider != "" {
			e.Provider = info.Provider
		}
		if info.Model != "" {
			e.Model = info.Model
		}
		if info.Effort != "" {
			e.Effort = info.Effort
		}
		// 只有元数据里还没有模式时才用进程上的那份：老对话（加入模式之前建的）没有
		// `mode` 字段，此时进程报的 standard 就是事实；而已经有记录的那条，用户的选择
		// 才是权威，别被「这一次恰好用标准模式重开了」盖掉。
		if e.Mode == "" {
			e.Mode = info.Mode
		}
		// 权限档位同理：记录是用户的选择，进程报的是「这一次按哪一档起的」。
		// 记录为空（老对话）时才回落——否则一次重开就会把用户选的档位盖掉。
		if e.PermissionMode == "" {
			e.PermissionMode = info.PermissionMode
		}
		if info.LastActive.After(e.LastActive) {
			e.LastActive = info.LastActive
		}
		if e.CreatedAt.IsZero() {
			e.CreatedAt = info.CreatedAt
		}
		// 挂起等用户决定的审批/提问条数。只查存活会话的挂起表，代价是 O(存活数)，
		// 与上面这一圈同一次加锁（`PendingPermissions` 拷一份切片）。
		if sess, ok := s.d.Manager.Get(info.ID); ok {
			e.Pending = len(sess.PendingPermissions())
			// 还在跑的后台活：侧栏那一行判「要不要转圈」用它（见 Agents 的注释）。
			counts := sess.ActivityCounts()
			e.Agents, e.Jobs = counts.Agents, counts.Jobs
		}
	}

	out := make([]conversationEntry, 0, len(byID))
	for _, e := range byID {
		// 4) 不展示「幽灵条目」：既没有转录、也没有标题、还没有活进程的空对话，
		// 又没有任何用户状态（置顶/归档都算用户动过它）。
		// 这类条目是历史上 resume 时 touch 出来的（空对话没有 jsonl），永远
		// --resume 不起来——留在侧栏里就是点一次报一次「No conversation found」。
		// 只是不展示：记录本身还在，真写了转录或改了名就会自己回来。
		//
		// `SupersededBy` 非空的额外放行：墓碑记录只存最小信息（见 `Rekey`），
		// 它的转录可能已被手工清掉，但它就是这条视图存在的理由。
		//
		// **`Archived` 与它属于同一条判断的两面，别把它当成「用户动过所以放行」**：
		// 归档只写在 `conversations.json` 里，它**不会**让一条没有转录的对话重新
		// 变得可以 --resume。以前这里把 `Archived` 与 `Pinned` 并列放行，结果是
		// 「取消归档」把一条幽灵条目放回侧栏、显示成「新对话」，点进去才报错
		// （claude 的保留期清理掉转录之后，这类条目会成批出现：实测一次清理留下
		// 247 条「无标题 + 已归档」的记录）。`Pinned` 不同——置顶是「我要它排在最前」，
		// 摆一条点不开的项违背的正是这个意图。
		if !e.Live && !withTranscript[e.ID] && e.Messages == 0 &&
			strings.TrimSpace(e.Title) == "" && !e.Pinned && e.SupersededBy == "" {
			continue
		}
		if e.CreatedAt.IsZero() {
			e.CreatedAt = e.LastActive
		}
		if e.LastActive.IsZero() {
			e.LastActive = e.CreatedAt
		}
		// **不再把 `LastMessageAt` 回落到 `LastActive`**：一条从来没说过话的对话
		// （新建的空对话）就该按创建时间排（`conversationListTime` 会补上），
		// 回落到打开时间等于把「点开看一眼」又算回排序里，正是这次要拆掉的东西。
		out = append(out, *e)
	}
	// 5) 来源标记：这条对话是从哪个 IM 聊天投递出来的、现在有没有自动化任务往它里面
	// 投。两者都是**现算**的（见 `conversationEntry.Bot` / `Schedule` 的注释），
	// 不在 `conversations.json` 里存第二份。
	//
	// 口径一起盖到全部条目上（包括 `include_superseded` 的历史页视图）：历史里那份
	// 「被 /clear 清空前」的转录同样是从那个群 / 那条任务来的，标出来才对得上用户
	// 记忆里的「这条是我在群里问的」。
	s.markConversationOrigins(out)
	// 列表按「最后一次对话活动」排，**不是按打开时间**：点开一条旧对话不该把它
	// 顶到最前（它就是 `LastMessageAt` 存在的理由）。
	sort.Slice(out, func(i, j int) bool {
		a, b := conversationListTime(&out[i]), conversationListTime(&out[j])
		if !a.Equal(b) {
			return a.After(b)
		}
		return out[i].ID < out[j].ID
	})
	writeJSON(w, map[string]any{"conversations": out})
}

// conversationListTime 是列表排序用的那一列时间：`max(created_at, last_message_at)`。
//
// 与前端 `lib/conversations.conversationTime` 是同一个公式（对齐 DSH 的
// `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)`）。
// 两个分量都**不含打开时间、也不含模型输出**：
//   - `CreatedAt`：转录第一行 / 元数据 / 进程启动三者取到的最早创建时刻，
//     保证「一条还没说过话的新对话」排在最前，而不是退到 1970 年；
//   - `LastMessageAt`：用户自己说的最后一句话（`history.userRowText` 口径）。
func conversationListTime(e *conversationEntry) time.Time {
	if e.LastMessageAt.After(e.CreatedAt) {
		return e.LastMessageAt
	}
	return e.CreatedAt
}

// maxTitleRunes 是对话标题的长度上限（按字符算，不是字节）。
const maxTitleRunes = 120

// normalizeTitle 折叠空白并校验长度；超长由调用方转成 400。
//
// 重命名（PATCH）与分叉（fork）共用：分叉的标题是前端拼的「原名（1）」（规则在
// `frontend/src/lib/forkTitle.ts`），不校验的话它就成了一条绕过 120 字上限的后门。
func normalizeTitle(raw string) (string, error) {
	title := strings.Join(strings.Fields(raw), " ")
	if len([]rune(title)) > maxTitleRunes {
		return "", fmt.Errorf("标题过长（最多 %d 字）", maxTitleRunes)
	}
	return title, nil
}

type patchConversationReq struct {
	ID       string  `json:"id"`
	Title    *string `json:"title,omitempty"`
	Archived *bool   `json:"archived,omitempty"`
	Pinned   *bool   `json:"pinned,omitempty"`
	Touch    bool    `json:"touch,omitempty"`
	// Extend 给这条对话**续保留期**：把转录文件的 mtime 推到现在。
	//
	// **判据是 mtime，不是内容时间戳**：claude 的清理 sweep 按文件 mtime 判定
	// （实测 2.1.346，见坑库 persistence-replay 4.4.2），所以续期的唯一正确做法就是
	// `os.Chtimes`。**不要往转录里写东西**——那会造出一条假消息，而且打开对话本来就
	// 不该往用户的转录里写任何东西。
	//
	// **是个开关，不是天数**：效果是「倒计时按当前保留期从头再走一遍」（180 天就再
	// 有 180 天），不是「在原有基础上加 N 天」。做成 `bool` 而不是 `extend_days`
	// 正是为了不让调用方以为能传天数——传了也不参与计算，那种字段是谎话。
	Extend bool `json:"extend,omitempty"`
	// Force 允许「归档一条还有活在跑的对话」时直接结束进程。不带它时后端回 409 +
	// 一份 activity 清单，由前端弹确认框；用户确认之后带着它重发（见 ArchiveBlockers）。
	Force bool `json:"force,omitempty"`
	// PermissionMode 改这条对话的权限档位（nil = 不改）。
	//
	// 存在的理由：**没有存活进程时**前端只能写局部状态，而档位是下一次拉起进程的
	// 启动参数（沙箱配置由它推导）。只写 `settings.permission_mode`（那是"新建时
	// 用哪一档"的全局默认）等于把这一页的选择改成全局，且这条对话的记录仍是旧档位。
	PermissionMode *string `json:"permission_mode,omitempty"`
	// Provider / Model / Effort 改**这条对话**用的模型（三者一起写）。
	//
	// 模型是进程启动参数：全局 Selected 只决定新建会话用哪个模型，在一条已有对话里
	// 换模型必须落到它自己的记录上，否则下次重开会退回全局默认——而全局默认可能
	// 已经被用户在别处换过了。Effort 的空串是「默认档」，是有效值。
	Provider *string `json:"provider,omitempty"`
	Model    *string `json:"model,omitempty"`
	Effort   *string `json:"effort,omitempty"`
}

// handlePatchConversation 处理重命名 / 归档 / 打开时刷新最近活跃。
func (s *Server) handlePatchConversation(w http.ResponseWriter, r *http.Request) {
	if s.d.Conversations == nil {
		writeErr(w, "对话存储未启用", http.StatusServiceUnavailable)
		return
	}
	var req patchConversationReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	req.ID = strings.TrimSpace(req.ID)
	if req.ID == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	rec, ok := s.ensureConversation(req.ID)
	if !ok {
		writeErr(w, "对话不存在", http.StatusNotFound)
		return
	}
	// 归档一条还有活在跑的对话 = 杀进程、这一轮作废且不会自动继续。没带 force 时
	// 先挡下来回 409 + 活动清单，让前端把「会打断什么」摆给用户确认（对齐 DSH 的
	// `workspace/session-active`）。**先于任何写盘**：注定要被拦的请求不该留下
	// 半截修改（标题改了、归档没成）。
	if req.Archived != nil && *req.Archived && !req.Force {
		if blockers := s.archiveBlockers(req.ID); len(blockers) > 0 {
			writeArchiveBlocked(w, req.ID, blockers)
			return
		}
	}
	// 标题、权限档位、模型选择的校验都放在写盘之前：写盘不回滚，任何一处失败都
	// 不该留下「标题改了、权限没改」这样的半截修改。
	title := ""
	if req.Title != nil {
		var err error
		if title, err = normalizeTitle(*req.Title); err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
	}
	// 权限档位同样先校验：认不出的值落盘之后，下一次拉起进程要么被静默折成
	// default（用户以为自己选了「仅查看」），要么让会话起不来。
	if req.PermissionMode != nil {
		mode := strings.TrimSpace(*req.PermissionMode)
		if !manager.IsValidPermissionMode(mode) {
			writeErr(w, "未知的权限档位: "+mode, http.StatusBadRequest)
			return
		}
	}
	// 模型选择：provider 与 model 必须同时给（只给一个等于把记录写成半截），
	// provider 必须是设置里还存在的；effort 只能是该模型声明的档位或空串。
	// 全部挡在写盘之前——注定失败的请求不该留下「模型换了、档位没换」的半截记录。
	modelChanged := req.Provider != nil || req.Model != nil
	var selProvider, selModel, selEffort string
	if modelChanged {
		if req.Provider == nil || req.Model == nil {
			writeErr(w, "provider 与 model 必须一起提供", http.StatusBadRequest)
			return
		}
		selProvider = strings.TrimSpace(*req.Provider)
		selModel = strings.TrimSpace(*req.Model)
		if selProvider == "" || selModel == "" {
			writeErr(w, "provider 与 model 不能为空", http.StatusBadRequest)
			return
		}
		// Effort 没给按「默认」处理：模型都换了，沿用旧模型的档位没有意义。
		// 显式给空串同样是「默认」。
		if req.Effort != nil {
			selEffort = strings.TrimSpace(*req.Effort)
		}
		// 没有设置存储（单测装配）时无从校验提供商与档位，只要求字段齐全。
		if s.d.Settings != nil {
			cur := s.d.Settings.Get()
			p, ok := cur.Provider(selProvider)
			if !ok {
				writeErr(w, "未知的提供商: "+selProvider, http.StatusBadRequest)
				return
			}
			if selEffort != "" && !slices.Contains(p.ModelMeta[selModel].ReasoningEfforts, selEffort) {
				writeErr(w, "模型没有这个推理档位: "+selEffort, http.StatusBadRequest)
				return
			}
		}
	}
	if req.Title != nil {
		if err := s.d.Conversations.Rename(req.ID, title); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	// 权限档位：也不影响列表那一行的样子，**不推** conversations.changed
	// ——每次切换对话都会改它，为它让所有连接重扫一遍全部转录不划算。
	if req.PermissionMode != nil {
		if err := s.d.Conversations.SetPermissionMode(req.ID, strings.TrimSpace(*req.PermissionMode)); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	// 模型选择：改的是这条对话自己的记录。**要推** conversations.changed（见下面
	// listVisible 那段）：别的设备打开同一条时要显示它自己那份。
	if modelChanged {
		if err := s.d.Conversations.SetModel(req.ID, selProvider, selModel, selEffort); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	if req.Archived != nil {
		if err := s.d.Conversations.SetArchived(req.ID, *req.Archived); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		// 归档等价于「从当前视图收起」：顺手结束进程，避免它在后台继续占内存。
		// 对话拥有的终端同样一起结束，与进程生命周期保持一致。
		if *req.Archived {
			_ = s.d.Manager.Close(req.ID)
			s.terminals.CloseConversation(req.ID)
		}
	}
	// 置顶：纯列表偏好，不结束进程、不动归档状态。
	if req.Pinned != nil {
		if err := s.d.Conversations.SetPinned(req.ID, *req.Pinned); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	if req.Touch {
		if err := s.d.Conversations.Touch(req.ID, rec.Cwd); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	// 续期：把转录文件的 mtime 推到现在，保留期倒计时就从头再走一遍。
	//
	// **改 mtime 而不是追加一行**：claude 的 sweep 只看 mtime（见坑库 4.4.2），
	// 往转录里写内容会造出假消息——打开一次对话不该在用户的历史里留下任何东西。
	//
	// 没有转录的条目（空对话 / 转录已被清理掉的空壳）回 404：它们没有可续期的文件，
	// 报成功就是在撒谎（界面上那条倒计时也不会变）。
	if req.Extend {
		if err := history.ExtendTranscript(s.d.HistoryDir, req.ID, time.Now()); err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, history.ErrTranscriptNotFound) {
				status = http.StatusNotFound
			}
			writeErr(w, err.Error(), status)
			return
		}
	}
	// 标题 / 置顶 / 归档都会改变别人侧栏里那一行的样子（甚至它属于哪个分组），
	// 别的设备要跟着刷新一次。
	//
	// **touch 不推**：它只改 last_active（每次切换对话都会发生），不改列表里那一行的内容，
	// 而每次推送都让所有连接重扫一遍全部转录。排序偏差由各自的本地刷新兜着。
	// 用量投影的变更走系统通道的单行 `conversation.usage`，同样不推整份列表。
	//
	// **模型选择要推**：它是逐对话的，别的设备打开同一条时要显示它自己那份；
	// 不推的话那边输入框会停在旧模型，直到下一次自己刷新列表。换模型是低频的用户
	// 动作，这一次重扫的代价可以接受。
	//
	// **续期要推**：倒计时（从 mtime 算）变了，别的设备上那一行的「还剩 N 天」也是错的。
	listVisible := req.Title != nil || req.Archived != nil || req.Pinned != nil || modelChanged ||
		req.Extend
	writeJSON(w, map[string]any{"ok": true})
	if listVisible {
		s.BroadcastConversationsChanged()
	}
}

// archiveBlockers 返回归档这条对话会打断的工作；空表示可以静默归档。
//
// 判定全部落在会话对象上（它才知道这一轮、审批与后台任务），网关不另存一份状态。
// 会话已经不在跑（空闲回收 / 从来没起过）时自然为空。
func (s *Server) archiveBlockers(id string) []session.ArchiveBlocker {
	if s.d.Manager == nil {
		return nil
	}
	sess, ok := s.d.Manager.Get(id)
	if !ok || sess == nil {
		return nil
	}
	return sess.ArchiveBlockers()
}

// writeArchiveBlocked 回 409 + 活动清单。
//
// 形状照抄 DSH 的 `workspace/session-active`：`error` 给人话，`code` 给前端做分支，
// `activity` 逐条说明会打断什么。前端据 `code` 认出「这是要确认不是真失败」——
// 按通用错误处理会把它报成一条红字，而其实只差一个确认。
func writeArchiveBlocked(w http.ResponseWriter, id string, blockers []session.ArchiveBlocker) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusConflict)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error":    "这条对话还有正在进行的工作，归档会先停掉它们",
		"code":     "conversation/active",
		"id":       id,
		"activity": blockers,
	})
}

type forkConversationReq struct {
	ID string `json:"id"`
	// Title 是新会话的标题；**空表示沿用原对话的标题**（分叉出来的两条同名，
	// 靠列表里的 `forked_from` + 前端加的编号后缀区分）。
	//
	// 为什么不在这里自己拼「原名（1）」：编号要避开列表里已有的标题，而列表是前端
	// 组装的（含回落到首条消息的那些标题，后端只认得自定义标题）。规则在
	// `frontend/src/lib/forkTitle.ts`，一份，别在后端再写一份。
	Title string `json:"title,omitempty"`
	// AtSeq 是「从某条回答处分叉」的截断点：只复制原转录的前 AtSeq 条行（含）。
	//
	// **0 表示复制整份**（侧栏菜单的「分叉会话」）。前端从「这条消息下面是第几行」
	// 算出它——不是 item id：前端那套 `it-N` 是纯自增，刷新一次就重排，与转录行号
	// 无关（见 `lib/normalize/raw.ts` 的 `nextId`）。行号由 `list`/`transcript`
	// 接口带出来（`Item.row`）。
	//
	// 越界（比转录总行数大）时按「复制整份」处理，不报错：转录可能正在追加，
	// 前端算出的行号与后端读到的略有出入，那种情况下「多复制一点」远好过「失败」。
	AtSeq int `json:"at_seq,omitempty"`
}

// forkTranscriptWait 是 fork 之后确认转录已就绪的等待上限。
//
// 转录现在由 manager 在起进程之前就复制好（见 `manager.ForkWithModel`），所以正常
// 情况下这里第一次 stat 就命中；留着这段等待只是为了兜住「复制到了别的 project
// 目录」这类边角情况。测试会调小/置零。
var forkTranscriptWait = 1500 * time.Millisecond

// waitForkTranscript 确认 fork 出来的转录已经可读：前端拿到 id 后立刻会回放它。
//
// 只盯旧转录旁边那一个文件名：fork 的 cwd 与原会话相同，复制出来的文件就在同一个
// project 目录下；整树重扫（每个 project 一次 stat）在这台 NAS 上等于给一个 HTTP
// 请求陪跑几十次目录遍历。
//
// 等不到也照常返回：调用方随后起进程，CLI 自己也会写这个文件。
func (s *Server) waitForkTranscript(oldID, newID string) {
	old, err := history.TranscriptPath(s.d.HistoryDir, oldID)
	if err != nil {
		return
	}
	dest := filepath.Join(filepath.Dir(old), newID+".jsonl")
	deadline := time.Now().Add(forkTranscriptWait)
	for {
		if st, err := os.Stat(dest); err == nil && !st.IsDir() {
			return
		}
		if !time.Now().Before(deadline) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// handleForkConversation 从一条对话复制出一个新会话（对齐 DSH 的「分叉会话」）。
//
// 落点必须是**我们生成的新 UUID**：转录文件名、conversations.json、前端 activeId
// 同源，不需要「收养 CLI 自造 id」那一层。原会话完全不受影响；fork 出去的是独立进程，
// session 级授权不会继承（用户重新审批）。fork 读的是原转录的当前内容，
// 原会话正在跑时结尾可能少最新一两条。
//
// **转录由 manager 自己复制、不用 CLI 的 `--fork-session`**（原因见
// `manager.ForkWithModel` 的注释）：带那个 flag 的进程在分叉会话发出第一条 user
// 消息之前不写转录文件，前端打开就是「开始新的对话」——历史其实复制了，界面却是空的。
func (s *Server) handleForkConversation(w http.ResponseWriter, r *http.Request) {
	if s.d.Conversations == nil {
		writeErr(w, "对话存储未启用", http.StatusServiceUnavailable)
		return
	}
	var req forkConversationReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	req.ID = strings.TrimSpace(req.ID)
	if req.ID == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	// 标题先校验再动手：fork 之后才发现超长，就只剩两种坏选择——回 400 骗人
	// （新对话其实已经建好并起了进程），或者把超长标题写进元数据。
	title := ""
	if strings.TrimSpace(req.Title) != "" {
		var err error
		if title, err = normalizeTitle(req.Title); err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
	}
	// 负数没有意义（前端算错 / 有人手写请求）：按「复制整份」处理，别让它变成
	// 「复制 0 行」造出一份空转录。
	atSeq := req.AtSeq
	if atSeq < 0 {
		atSeq = 0
	}
	rec, ok := s.ensureConversation(req.ID)
	if !ok {
		writeErr(w, "对话不存在", http.StatusNotFound)
		return
	}
	if rec.Deleted {
		writeErr(w, "该对话已删除，无法分叉", http.StatusConflict)
		return
	}
	if rec.Cwd == "" {
		writeErr(w, "这条对话没有工作目录，无法分叉", http.StatusBadRequest)
		return
	}
	// 没有转录就没有可复制的东西：`--resume` 找不到会话时 CLI 会直接退出，
	// 而我们那时已经落下一条永远 resume 不了的元数据（AGENTS 里的「幽灵对话」）。
	// 挡在起进程之前，错误信息也才说得清。
	if !history.TranscriptExists(s.d.HistoryDir, req.ID) {
		writeErr(w, "这条对话还没有任何消息，无法分叉", http.StatusBadRequest)
		return
	}
	// 工作区可能已经被移除：fork 会在这里真起一个 claude 进程，必须和新建会话走同一道门
	// （含软链解析，否则软链目录能绕过 `/api/session` 的围栏）。
	if err := s.ensureCwdAuthorizedReal(rec.Cwd); err != nil {
		writeErr(w, err.Error(), http.StatusForbidden)
		return
	}
	// 分叉沿用原对话的模式：用户选的是「这条对话用极简跑」，复制出来的历史当然也按极简跑。
	// 权限档位同理，而且它带着沙箱配置进来（「仅查看」分叉出来的也应当只读）。
	// 模型同理：分叉出来的对话就是原对话的延续，不能按全局默认另起一家。
	permMode := s.conversationPermissionMode(req.ID, "")
	ref := s.conversationModelRef(req.ID, manager.ModelRef{
		Provider: rec.Provider,
		Model:    rec.Model,
		Effort:   rec.Effort,
		Set:      rec.Model != "",
	})
	info, err := s.d.Manager.ForkWithModel(req.ID, rec.Cwd, ref, permMode, rec.Mode, atSeq)
	if err != nil {
		// 版本太旧不认识 --fork-session：这是用户可修的事（去部署页升级），别报 500。
		if errors.Is(err, manager.ErrForkUnsupported) {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		// 和 POST /api/session 一样：会话上限、进程起不来都是「当前状态冲突」，
		// 不是内部错误——报 500 只会让前端弹「服务器内部错误」，看不出该关几个空闲会话。
		writeErr(w, err.Error(), http.StatusConflict)
		return
	}
	// 先落元数据再等转录：列表接口靠它让新对话立刻出现（转录可能还没写完）。
	_ = s.d.Conversations.Touch(info.ID, rec.Cwd)
	_ = s.d.Conversations.UpdateMetaMode(info.ID, info.Provider, info.Model, info.Effort, info.Mode)
	// 权限档位也记到新对话上：不记的话它下次被拉起（空闲回收 / 重启）就退回全局
	// 默认档位——分叉出来的一条「仅查看」对话会悄悄变成能写文件的。
	if info.PermissionMode != "" {
		_ = s.d.Conversations.SetPermissionMode(info.ID, info.PermissionMode)
	}
	// 记下来源：转录里查不到这层关系（复制的 jsonl 与普通转录同构），不记就永久丢了。
	// 原对话后来被归档 / 删除 / `/clear` 换 id 都不影响这个字符串本身——它只是展示用的。
	_ = s.d.Conversations.SetForkedFrom(info.ID, req.ID)
	// 时间线任务树跟着分叉：DSH 的分叉会保留分叉点的计划，重开新对话时
	// 右侧栏还能看到原来的任务树与进度。
	if err := timeline.Copy(s.d.Cfg.DataDir, req.ID, info.ID); err != nil {
		s.log.Printf("复制对话 %s 的时间线数据到 %s 失败: %v", req.ID, info.ID, err)
	}
	if title != "" {
		_ = s.d.Conversations.Rename(info.ID, title)
	}
	s.waitForkTranscript(req.ID, info.ID)
	// 新对话已经能列出来了：别的设备也要看到这一行（它此刻还没有转录，
	// 靠 Touch 落下的元数据 + live 会话进列表）。
	s.BroadcastConversationsChanged()
	writeJSON(w, map[string]any{"ok": true, "id": info.ID, "cwd": rec.Cwd})
}

// lostTranscriptEntry 是一条「记录还在、转录已被删掉」的对话。
//
// 它和 `orphanEntry` 是**相反**的两件事，别混：
//   - orphan：墓碑在（用户删过），转录还在磁盘上 → 要删的是**文件**；
//   - lost：记录在，转录已经没了 → 要删的是**记录**。
//
// 后者是 claude 自己的保留期清理（`cleanupPeriodDays`）造成的：CLI 按转录文件的
// mtime 删旧 jsonl，而 `conversations.json` 不归它管，于是留下成批「点开是空页」
// 的记录——实测一次清理留下 567 条。
//
// **两类来源都要收**（第一版做窄了，实测 410 条记录里漏掉 294 条）：
//   - 普通记录：转录被清理掉，记录原样留着（有标题的和没标题的都算）；
//   - `deleted` 墓碑：用户当年删过、转录也早没了。`orphanConversations` 要求
//     「转录还在」才列（它要删文件），所以这些**一条都不在那儿出现**，只能靠这里。
//     墓碑的唯一职责是「挡住列表重新扫出这条」，可它已经没有转录可扫了。
type lostTranscriptEntry struct {
	ID string `json:"id"`
	// Cwd / Title 取自记录本身；标题为空的那一类在侧栏显示成「新对话」。
	Cwd        string    `json:"cwd,omitempty"`
	Title      string    `json:"title,omitempty"`
	LastActive time.Time `json:"last_active"`
	Archived   bool      `json:"archived,omitempty"`
	// Deleted 表示这是「已删除墓碑 + 转录也没了」的那一类：清掉它不会丢任何内容
	// （文件早就不在了），只是把 conversations.json 里一行永远用不到的东西删掉。
	Deleted bool `json:"deleted,omitempty"`
}

// lostTranscriptConversations 扫出「有记录、但转录已经不在」的对话。
//
// 只有两条排除项，各有一条明确理由：
//   - **进程还活着**：新建的空对话就是这个状态（转录还没写出来），不是残骸；
//   - **`superseded_by` 非空**：`/clear` 换 id 时留下的旧 id 墓碑。它挡住
//     「清空前那条重新回到侧栏」，是**还在起作用**的记录，删了会让两条并列出现。
//
// 其余一律列出——**包括有标题的与已删除墓碑**。第一版把「有标题」排除了，理由是
// 「用户认得出是它，显示成一条打不开的历史比凭空消失好」；但那是**侧栏**的取舍。
// 这一页是清理页，且界面上标明「转录已被清理」：留着这些记录只会让侧栏与历史页
// 塞满点不开的行（实测 160 条有标题的空壳 + 134 条已删除墓碑）。
// 「想看到名字」在这里就能看到——不必靠一条点不开的侧栏行。
func (s *Server) lostTranscriptConversations() ([]lostTranscriptEntry, error) {
	if s.d.Conversations == nil {
		return nil, nil
	}
	haveTranscript := make(map[string]bool)
	// 读转录列表失败时必须把错误交出去：当成「一份转录都没有」会把全部记录
	// 列成残骸，用户点一次「全部清理」就批量删掉元数据。临时目录权限/挂载异常
	// 是这条路径最可能撞到的真实故障。
	hist, err := history.List(s.d.HistoryDir)
	if err != nil {
		return nil, err
	}
	for _, h := range hist {
		haveTranscript[h.ID] = true
	}
	var out []lostTranscriptEntry
	for _, rec := range s.d.Conversations.List() {
		// superseded 的墓碑要留着：它挡住「/clear 之前那条重新回到侧栏」。
		if rec.SupersededBy != "" {
			continue
		}
		if haveTranscript[rec.ID] {
			continue
		}
		// 进程还活着：转录只是还没写出来（新建的空对话就是这个状态），不是残骸。
		if _, live := s.d.Manager.Get(rec.ID); live {
			continue
		}
		e := lostTranscriptEntry{
			ID:       rec.ID,
			Cwd:      rec.Cwd,
			Title:    rec.Title,
			Archived: rec.Archived,
			Deleted:  rec.Deleted,
		}
		e.LastActive = rec.LastActive
		if e.LastActive.IsZero() {
			e.LastActive = rec.CreatedAt
		}
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].LastActive.Equal(out[j].LastActive) {
			return out[i].LastActive.After(out[j].LastActive)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// handleListLostConversations 列出「记录在、转录已被清理掉」的空壳记录。
func (s *Server) handleListLostConversations(w http.ResponseWriter, r *http.Request) {
	lost, err := s.lostTranscriptConversations()
	if err != nil {
		writeErr(w, "读取转录列表失败，暂时无法判断哪些记录丢失: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"lost": lost})
}

type purgeLostReq struct {
	// IDs 为空表示「全部清掉」（前端在用户确认「全部清理」时这么发）。
	IDs []string `json:"ids,omitempty"`
}

// handlePurgeLostConversations 丢掉这些空壳记录（只删元数据，磁盘上本来就没有转录）。
//
// **与 orphan 的清理方向相反**：那边删文件、删完再丢墓碑；这里只删
// `conversations.json` 里的记录，**绝不碰磁盘上的转录**——判据就是「转录不存在」，
// 万一判断错了（比如别的设备刚把它写出来），删记录造成的后果也只是「列表里少一行」，
// 而删文件是不可撤销的。所以这里连 `history.DeleteTranscript` 都不调。
//
// 已删除墓碑（`deleted`）也走这里清：它的转录早就不在，文件没有可删的，
// 剩下的那一行墓碑只在挡一个已经不存在的转录。
//
// 判据在落地的这一刻**再查一遍**：用户点确认到请求到达之间，可能有别的设备
// 刚打开了这条对话、或它刚被 --resume 起进程写回转录。拿着旧列表盲删等于
// 把一条刚开始运行的对话从列表里抹掉。
func (s *Server) handlePurgeLostConversations(w http.ResponseWriter, r *http.Request) {
	if s.d.Conversations == nil {
		writeErr(w, "对话存储未启用", http.StatusServiceUnavailable)
		return
	}
	var req purgeLostReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	// 现算一遍当时的残骸清单，请求里给的 ids 只是「在这份里挑哪些」。
	current, err := s.lostTranscriptConversations()
	if err != nil {
		writeErr(w, "读取转录列表失败，已拒绝清理: "+err.Error(), http.StatusInternalServerError)
		return
	}
	byID := make(map[string]lostTranscriptEntry, len(current))
	for _, e := range current {
		byID[e.ID] = e
	}
	targets := req.IDs
	if len(targets) == 0 {
		for _, e := range current {
			targets = append(targets, e.ID)
		}
	}
	var purged []string
	var failed []map[string]string
	for _, id := range targets {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, ok := byID[id]; !ok {
			// 已经不在残骸里（转录回来了 / 起了进程 / 已被别处清掉）：什么都不做。
			// 前端可能拿着一份稍旧的列表点进来，那种情况下「跳过」是对的。
			continue
		}
		rec, ok := s.d.Conversations.Get(id)
		if !ok {
			continue
		}
		// 进程可能刚被别的设备 --resume / StartFresh 拉起来（转录还在写、磁盘上
		// 暂时没有文件）：活着的进程说明这条记录不是残骸，跳过。
		if _, live := s.d.Manager.Get(id); live {
			failed = append(failed, map[string]string{"id": id, "error": "这条对话的进程正在运行，已跳过"})
			continue
		}
		// **先确认磁盘上真的没有转录**，再删记录。这是本入口全部的免责条件：
		// 列表算完到这一行之间，别的设备仍可能刚把它写出来（`history.List` 有
		// mtime 缓存，一次请求内的两次读也可能隔着一轮 --resume）。
		// 读目录出错时按「不能确认」处理（拒绝删除），不能当成「不存在」。
		has, checkErr := history.TranscriptExistsChecked(s.d.HistoryDir, id)
		if checkErr != nil {
			failed = append(failed, map[string]string{"id": id, "error": "无法确认转录状态，已跳过: " + checkErr.Error()})
			continue
		}
		if has {
			failed = append(failed, map[string]string{"id": id, "error": "转录文件又出现了，已跳过"})
			continue
		}
		// 不再用 Delete：它会写墓碑。这里要的是**记录彻底消失**——墓碑的职责是
		// 「挡住列表重新扫出这条」，而这条本来就没有转录可扫，留个墓碑只会在
		// conversations.json 里越攒越多（正是这次要清掉的东西）。
		if err := s.d.Conversations.Purge(id); err != nil && !errors.Is(err, conversation.ErrNotFound) {
			s.log.Printf("清理无转录记录 %s 失败: %v", rec.ID, err)
			failed = append(failed, map[string]string{"id": id, "error": err.Error()})
			continue
		}
		// 对话没了，它的轮末改动基线也一起清掉（否则数据目录里留下孤儿文件）。
		s.dropTurnGit(id)
		if s.translation != nil {
			s.translation.Purge(id)
		}
		purged = append(purged, id)
	}
	if len(purged) > 0 {
		s.BroadcastConversationsChanged()
	}
	writeJSON(w, map[string]any{"ok": true, "purged": purged, "failed": failed})
}

// orphanEntry 是一条「老版本软删除留下的残骸」：有 `deleted` 墓碑，但磁盘上的
// 转录还在（旧版本的删除只写墓碑、不删 jsonl）。
type orphanEntry struct {
	ID string `json:"id"`
	// Cwd / Title 取自墓碑记录；转录里可能更全，但这里只需要「认得出来是哪条」。
	Cwd        string    `json:"cwd,omitempty"`
	Title      string    `json:"title,omitempty"`
	LastActive time.Time `json:"last_active"`
	// Size 是它在磁盘上占的字节（主转录 + 会话目录），前端用来显示「能腾出多少」。
	Size int64 `json:"size"`
	// Messages 是转录里数出来的消息数；读不出来就是 0（不冒充「空对话」）。
	Messages int `json:"messages,omitempty"`
}

// orphanConversations 扫出「墓碑在、转录也还在」的对话。
//
// 这是**给老版本兜底**用的：删除曾经是软删除（只写 `deleted` 墓碑，转录原样留着），
// 现在删除会真删文件。升级之后，那些旧残骸既不在侧栏里（被墓碑挡着），
// 也没有任何入口能清掉它们——磁盘上会一直躺着几百 KB 到几 MB 的历史。
// 历史记录页底部把它们列出来，让用户自己决定删不删。
//
// 只认**已删除的墓碑**：归档（archived）的对话还在列表里，不能混进来。
func (s *Server) orphanConversations() []orphanEntry {
	if s.d.Conversations == nil {
		return nil
	}
	// 转录摘要按 id 索引一次：List 内部有 mtime 缓存，命中时几乎零成本。
	summaries := make(map[string]history.Session)
	if hist, err := history.List(s.d.HistoryDir); err == nil {
		for _, h := range hist {
			summaries[h.ID] = h
		}
	}
	var out []orphanEntry
	for _, rec := range s.d.Conversations.List() {
		if !rec.Deleted {
			continue
		}
		h, hasTranscript := summaries[rec.ID]
		if !hasTranscript {
			continue // 墓碑对应的转录已经没了：这是正常删除之后的常态，不列
		}
		e := orphanEntry{ID: rec.ID, Cwd: rec.Cwd, Title: rec.Title, LastActive: rec.LastActive}
		if e.Cwd == "" {
			e.Cwd = h.Cwd
		}
		if e.Title == "" {
			e.Title = h.Title
		}
		if h.UpdatedAt.After(e.LastActive) {
			e.LastActive = h.UpdatedAt
		}
		e.Messages = h.Messages
		e.Size = history.TranscriptSize(s.d.HistoryDir, rec.ID)
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].LastActive.Equal(out[j].LastActive) {
			return out[i].LastActive.After(out[j].LastActive)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// handleListOrphanConversations 列出老版本软删除残留的转录（历史记录页底部）。
func (s *Server) handleListOrphanConversations(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"orphans": s.orphanConversations()})
}

type purgeOrphansReq struct {
	// IDs 为空表示「全部清掉」（前端在用户确认「全部清理」时这么发）。
	IDs []string `json:"ids,omitempty"`
}

// handlePurgeOrphanConversations 删掉这些残骸：转录文件 + 墓碑记录本身。
//
// **只处理已删除的墓碑**：传进来的 id 若没有墓碑（或没有删除标记），直接跳过而不是
// 报错——前端可能拿着一个刚被别处恢复的列表点进来，那种情况下「什么都不做」是对的。
// 逐条独立处理，单条失败不影响别的（磁盘上一个删不掉的文件不该挡住其余 20 条）。
func (s *Server) handlePurgeOrphanConversations(w http.ResponseWriter, r *http.Request) {
	if s.d.Conversations == nil {
		writeErr(w, "对话存储未启用", http.StatusServiceUnavailable)
		return
	}
	var req purgeOrphansReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	targets := req.IDs
	if len(targets) == 0 {
		for _, rec := range s.d.Conversations.List() {
			if rec.Deleted {
				targets = append(targets, rec.ID)
			}
		}
	}
	var purged []string
	var failed []map[string]string
	for _, id := range targets {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		rec, ok := s.d.Conversations.Get(id)
		if !ok || !rec.Deleted {
			continue
		}
		// 进程还活着就不动：它的转录可能正在被写，删了会被重新建出来。
		// 正常情况下墓碑意味着进程早就结束了，这一道只是兜底。
		if _, live := s.d.Manager.Get(id); live {
			failed = append(failed, map[string]string{"id": id, "error": "该对话的进程仍在运行"})
			continue
		}
		if err := history.DeleteTranscript(s.d.HistoryDir, id); err != nil && !errors.Is(err, history.ErrTranscriptNotFound) {
			s.log.Printf("清理残留转录 %s 失败: %v", id, err)
			failed = append(failed, map[string]string{"id": id, "error": err.Error()})
			continue
		}
		// 转录删掉了，墓碑也一起丢掉：它唯一的职责是挡住列表重新扫出这条，
		// 而磁盘上已经没有可扫的东西了。留着只会在 conversations.json 里越攒越多。
		if err := s.d.Conversations.Purge(id); err != nil && !errors.Is(err, conversation.ErrNotFound) {
			failed = append(failed, map[string]string{"id": id, "error": err.Error()})
			continue
		}
		// 墓碑与转录都没了，轮末改动基线也一起清掉。
		s.dropTurnGit(id)
		if s.translation != nil {
			s.translation.Purge(id)
		}
		purged = append(purged, id)
	}
	// 磁盘上少了几份转录，别的设备的历史记录页也该跟着刷新。
	if len(purged) > 0 {
		s.BroadcastConversationsChanged()
	}
	writeJSON(w, map[string]any{"ok": true, "purged": purged, "failed": failed})
}

// handleDeleteConversation 删除对话：结束进程、删掉磁盘上的转录，再写墓碑。
//
// **转录是真删**（主 jsonl + 会话目录下的子代理 / 插话记账）：用户点「删除」要的是
// 「这段对话不存在了」，只藏起来的话磁盘上还会一直躺着一份几百 KB 的历史，
// 而且它仍会出现在 `history.List` 里（侧栏之外的地方还能翻到）。
//
// 顺序不能换：`Manager.Close` 会等 claude 进程真正退出（CLI 收尾时还在往转录里追加
// 最后几行），先删文件的话它会把文件重新建出来，留下一个半截转录。
// 删除失败时**不写墓碑**并回 500：记录留着用户才能重试，写下去就只剩一条点不开的条目。
func (s *Server) handleDeleteConversation(w http.ResponseWriter, r *http.Request) {
	if s.d.Conversations == nil {
		writeErr(w, "对话存储未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	if _, ok := s.ensureConversation(id); !ok {
		writeErr(w, "对话不存在", http.StatusNotFound)
		return
	}
	_ = s.d.Manager.Close(id)
	// 这条对话拥有的终端也一起结束（终端按对话归属，删除后不该留下无主 shell）。
	s.terminals.CloseConversation(id)
	// 没有转录（空对话）不是错误：那种对话本来就只有一条元数据。
	if err := history.DeleteTranscript(s.d.HistoryDir, id); err != nil && !errors.Is(err, history.ErrTranscriptNotFound) {
		s.log.Printf("删除对话 %s 的转录失败: %v", id, err)
		writeErr(w, "删除转录文件失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if err := s.d.Conversations.Delete(id); err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// 对话删了，落盘的轮末改动基线与时间线数据也一起删（不然数据目录里留下无主文件）。
	s.dropTurnGit(id)
	s.forgetTimelineActivity(id)
	if s.translation != nil {
		s.translation.Purge(id)
	}
	if err := timeline.Remove(s.d.Cfg.DataDir, id); err != nil {
		s.log.Printf("删除对话 %s 的时间线数据失败: %v", id, err)
	}
	// 列表里那一行必须立刻消失（别的设备不知道用户刚删了它）。
	s.BroadcastConversationsChanged()
	writeJSON(w, map[string]any{"ok": true})
}

// ensureConversation 把历史转录或存活会话收养进应用元数据。
func (s *Server) ensureConversation(id string) (conversation.Record, bool) {
	if s.d.Conversations == nil {
		return conversation.Record{}, false
	}
	if rec, ok := s.d.Conversations.Get(id); ok {
		return rec, true
	}
	if hist, err := history.List(s.d.HistoryDir); err == nil {
		for _, h := range hist {
			if h.ID != id {
				continue
			}
			rec := conversation.Record{
				ID:    id,
				Cwd:   h.Cwd,
				Title: h.Title,
				// 收养一条历史转录：**创建时间取转录第一行**（不是最后一行——
				// 那会让一条老对话带着「今天」的创建时间参与排序）。
				// `LastMessageAt` 取用户自己说的最后一句话；一条只有助手行 /
				// 注入行的转录这里是零值，由列表那边用 `CreatedAt` 兜底。
				// `LastActive`（打开时间）取转录的最后活动：刚被收养的对话就是
				// 用户此刻在看的这条，它当然是最新被打开的。
				CreatedAt:     h.CreatedAt,
				LastActive:    h.UpdatedAt,
				LastMessageAt: h.LastUserMessageAt,
			}
			if err := s.d.Conversations.Ensure(rec); err != nil {
				return conversation.Record{}, false
			}
			return rec, true
		}
	}
	for _, info := range s.d.Manager.List() {
		if info.ID != id {
			continue
		}
		rec := conversation.Record{
			ID:         id,
			Cwd:        info.Cwd,
			CreatedAt:  info.CreatedAt,
			LastActive: info.LastActive,
			Provider:   info.Provider,
			Model:      info.Model,
			Effort:     info.Effort,
		}
		if err := s.d.Conversations.Ensure(rec); err != nil {
			return conversation.Record{}, false
		}
		return rec, true
	}
	return conversation.Record{}, false
}

// touchConversation 记一次「打开」：创建元数据（如果还没有）并刷新打开时间。
//
// **不推进列表时间**（`LastMessageAt`）：打开一条历史对话不该把它顶到最前、
// 也不该把时间显示成「刚刚」。用户真说了话由 `noteConversationMessage` 推进。
//
// 返回值报告「这次调用新建了元数据」，也就是这条对话第一次进入列表：调用方据此
// 决定要不要通知其它设备（见 ws.go 的 prompt 分支）。已有记录的对话每次发消息
// 都只改时间——为它广播等于让每个连接的每个回合都去重扫一遍全部转录。
func (s *Server) touchConversation(info manager.Info) (created bool) {
	if s.d.Conversations == nil || info.ID == "" {
		return false
	}
	_, existed := s.d.Conversations.Get(info.ID)
	if err := s.d.Conversations.Touch(info.ID, info.Cwd); err != nil {
		return false
	}
	_ = s.d.Conversations.UpdateMetaMode(info.ID, info.Provider, info.Model, info.Effort, info.Mode)
	return !existed
}

// noteConversationMessage 记一次「用户发了消息」：推进侧栏显示与排序用的时间。
//
// 对齐 DSH 的 `api-session/activity`（只在 `user/message` 且来源是用户时发射）：
// 侧栏行上的「刚刚 / 5 分钟前」必须指**最后一句用户消息**，否则打开一条半年前的
// 对话、翻完就关，它在列表里永远显示成「刚刚」。
//
// 记录不存在时**什么都不做**（`NoteMessage` 回 `ErrNotFound`，这里吞掉）：空对话
// 还没落元数据，凭一条消息造记录会留下 `--resume` 不起来的幽灵条目（见 AGENTS 4.4）。
// 调用方（prompt 分支）已经先走过 `touchConversation`，正常路径上记录一定在。
//
// 推进成功后推一条单行 `conversation.activity`：别的设备 / IM 机器人 / 定时任务
// 往已有对话里发消息时，侧栏那一行要立刻按新时间重排（折叠在「展开其余 N 个会话」
// 里的那条也该当场跳到顶部），不能等本轮结束的整份列表刷新。
func (s *Server) noteConversationMessage(id string, at time.Time) {
	if s.d.Conversations == nil || id == "" {
		return
	}
	if err := s.d.Conversations.NoteMessage(id, at); err != nil {
		return
	}
	// 推记录里的值而不是入参：`NoteMessage` 只前进不后退，入参偏旧时推出去会把
	// 别的设备那一行往回拨。
	if rec, ok := s.d.Conversations.Get(id); ok && !rec.LastMessageAt.IsZero() {
		s.BroadcastConversationActivity(id, rec.LastMessageAt)
	}
}

// conversationInfo 从 manager 的列表里取一个会话（touch 用）。
func (s *Server) conversationInfo(id string) (manager.Info, bool) {
	for _, info := range s.d.Manager.List() {
		if info.ID == id {
			return info, true
		}
	}
	return manager.Info{}, false
}

// conversationMode 回答「这条对话该用什么模式重开」。
//
// 以 conversations.json 里记的那份为准（那是用户在新对话页的选择），没有记录
// （老对话、元数据还没落盘的空对话）才回落到进程报的 `fallback`。
// 所有「按同一个 id 重新拉起进程」的路径都要走它，否则一次重启就把模式换掉了。
func (s *Server) conversationMode(id, fallback string) string {
	if s.d.Conversations != nil && id != "" {
		if rec, ok := s.d.Conversations.Get(id); ok && rec.Mode != "" {
			return manager.NormalizeMode(rec.Mode)
		}
	}
	return manager.NormalizeMode(fallback)
}

// conversationPermissionMode 回答「这条对话该用什么权限档位重开」。
//
// 与 conversationMode 同一条规则：以 conversations.json 里记的那份为准，没有记录
// （老对话、还没落元数据的空对话）才用 fallback。
//
// **每一条「按同一个 id 重新拉起进程」的路径都要走它**：沙箱配置（denyWrite /
// allowUnsandboxed）是进程启动参数，按哪个档位起决定了「仅查看」到底写不写得动。
// 漏一处，那条路径就会把用户选的档位悄悄换回全局默认，而界面上什么都没变。
func (s *Server) conversationPermissionMode(id, fallback string) string {
	if s.d.Conversations != nil && id != "" {
		if rec, ok := s.d.Conversations.Get(id); ok && rec.PermissionMode != "" {
			return rec.PermissionMode
		}
	}
	return fallback
}

// conversationModelRef 回答「这条对话该按哪一套模型设置重开」。
//
// 与 conversationMode / conversationPermissionMode 同一条规则：以
// conversations.json 里记的那份为准；没有记录（老对话、还没落元数据的空对话）
// 才用 fallback（通常是进程自己报的那份）。
//
// **不要读 settings.selected**：那是「新建对话用哪个模型」的默认值。按它重开已有
// 对话，用户在 A 里换一次模型就会把列表里每一条的模型一起换掉（踩过）。
func (s *Server) conversationModelRef(id string, fallback manager.ModelRef) manager.ModelRef {
	if s.d.Conversations != nil && id != "" {
		if rec, ok := s.d.Conversations.Get(id); ok && rec.Model != "" {
			return manager.ModelRef{Provider: rec.Provider, Model: rec.Model, Effort: rec.Effort, Set: true}
		}
	}
	return fallback
}

// handleHistoryPreview 返回会话的最近几句，供侧栏悬浮预览。
//
// 只读转录尾部，不进列表接口：列表要快，预览是按需的。
func (s *Server) handleHistoryPreview(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	preview, err := history.LoadPreview(s.d.HistoryDir, id)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, preview)
}

// handleHistoryExport 把一次会话的原始日志打包成 zip 下载。
//
// 内容是 claude 自己写的文件（主转录 + 子代理转录 + meta），原样打包不解析：
// 用户要的是「原始日志」，能拿去别处复盘。
func (s *Server) handleHistoryExport(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	// 先判存在再写响应头：否则 404 会变成「下载了一个坏 zip」。
	if !history.SessionLogExists(s.d.HistoryDir, id) {
		writeErr(w, history.ErrTranscriptNotFound.Error(), http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", "claude-session-"+id+".zip"))
	w.Header().Set("Cache-Control", "no-store")
	if err := history.WriteSessionZip(w, s.d.HistoryDir, id); err != nil {
		// 响应头已经发出去了，只能记日志；前端会拿到一个不完整的 zip。
		s.log.Printf("history: 导出会话 %s 失败: %v", id, err)
	}
}

// 一次回放默认回几轮。
//
// **为什么按轮而不是按条数 / 字节**：用户读的单位是轮。按条数切会把一轮切成两半
// （前端 `lib/turns.windowStart` 也守着同一条）；按字节切更糟，切点完全随机。
//
// 取 8：实测这台机器上一轮平均几十条 item、几十 KB，8 轮足够让最近的工作全在首屏里，
// 而 60 轮以上的老对话也不会白白多传几十倍。**这不是「取多少历史」的上限**——
// 「加载更早」每次再要 8 轮，直到文件头。
const defaultPageTurns = 8

// handleHistoryTranscript 返回一次对话的原始事件行，前端用与实时流相同的
// normalize 逻辑回放。
//
// id 只允许 UUID 字符，不能拼路径。
//
// 两个可选查询参数控制**尾部窗口**（见 history.scanOptions）：
//   - `turns`：这一页最多几轮（默认 8，上限 200）；传 0 表示整份。
//   - `before`：物理行号游标，只回它之前的行（「加载更早」用）。
//
// 响应里 `turns` 始终是**整份**轮清单，与窗口无关——前端靠它画刻度条、跳转到
// 还没加载的轮。
func (s *Server) handleHistoryTranscript(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	opts, err := pageOptions(r)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	tr, err := history.LoadTranscriptPage(s.d.HistoryDir, id, opts)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// 运行中的子代理（尤其是 context: fork 的技能）在磁盘上还没有 tool_use_id，
	// 用会话的实时任务表补上——否则刷新时前端会把它补成一张假的占位卡。
	tr.Subagents = s.withLiveSubagents(id, tr.Subagents)
	// 用量投影：内存 tracker 优先（含当前进程刚结算、还没写进转录的请求），
	// 否则用整份转录 fold；窗口补自对话元数据，decode 补自 session_stats。
	var persistedUsage json.RawMessage
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(id); ok {
			persistedUsage = rec.Usage
		}
	}
	tr.Usage = s.hostUsageState(id, tr.Usage, persistedUsage)
	// session_stats 与 transcript 分开来自对话元数据：转录用的是 claude 的 jsonl，
	// 不含首字时间，decode 统计只能由后端在实时流上量并落盘。
	writeJSON(w, struct {
		history.Transcript
		SessionStats *conversation.SessionStats `json:"session_stats,omitempty"`
	}{Transcript: tr, SessionStats: s.sessionStatsOf(id)})
}

// maxPageTurns 是 `turns` 参数的上限。
//
// 不设的话一次请求能把整份大转录要走（那条路仍然有 `maxTranscriptLines` / 16 MB
// 兜底，但配额是给「真的需要」的场景留的，不是给一个随手写的查询参数）。200 轮
// 远超任何正常阅读窗口。
const maxPageTurns = 200

// pageOptions 解析 `turns` / `before` 两个查询参数。
//
// 缺省（都不给）= 分页默认值；显式 `turns=0` = 整份（导出、调试、老客户端）。
// **非法值报 400 而不是静默忽略**：把 `turns=abc` 当成默认值会让「为什么我要求
// 整份却只拿到 8 轮」变成一个查不出来的问题。
func pageOptions(r *http.Request) (history.ScanOptions, error) {
	opts := history.ScanOptions{PageTurns: defaultPageTurns}
	if raw := strings.TrimSpace(r.URL.Query().Get("turns")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > maxPageTurns {
			return opts, fmt.Errorf("turns 非法（0–%d）", maxPageTurns)
		}
		opts.PageTurns = n
	}
	if raw := strings.TrimSpace(r.URL.Query().Get("before")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > injectionBodyRowLimit {
			return opts, fmt.Errorf("before 非法（0–%d）", injectionBodyRowLimit)
		}
		opts.Before = n
	}
	return opts, nil
}

// handleHistoryImage 返回转录里被外置的一张图片的原始字节。
//
// 为什么要这条接口：转录里的图片是 claude 内联写成 base64 的（实测全库 453 处、
// 共 103 MB），而 base64 几乎压不动——打开一条对话要传的那几 MB 里大头就是图片。
// 后端在回放时把它们落到会话旁路目录（见 history/images.go），前端 `<img>` 直接
// 指向这里，浏览器按内容地址缓存，刷新 / 重进都不再重传。
//
// 三条约束：
//   - **内容寻址**（文件名就是 sha256），所以可以 `immutable` 缓存一年：同一个 URL
//     的字节永远不会变；
//   - ref 只接受 64 位十六进制，拼路径前挡住 `../`（见 `history.ImagePath`）；
//   - 与 `/api/fs/raw` 同一条规矩：**类型白名单 + `CSP: sandbox`**，不让工作区外的
//     内容以同源页面执行脚本。这里的字节来自转录，理论上受控，但转录可能被手改。
func (s *Server) handleHistoryImage(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	ref := strings.TrimSpace(r.URL.Query().Get("ref"))
	if id == "" || ref == "" {
		writeErr(w, "missing id or ref", http.StatusBadRequest)
		return
	}
	path, err := history.ImagePath(s.d.HistoryDir, id, ref)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeErr(w, err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// 先按内容嗅探媒体类型，再核对白名单：文件名是 sha，没有扩展名可依据。
	head := make([]byte, 512)
	n, _ := f.Read(head)
	ctype := http.DetectContentType(head[:n])
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	mediaType := strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0])
	if !allowedRawTypes[mediaType] {
		writeErr(w, "该文件类型不支持内嵌预览", http.StatusUnsupportedMediaType)
		return
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	// 内容寻址 = 字节永不改变，可以放心让浏览器长期缓存。
	h.Set("Cache-Control", "public, max-age=31536000, immutable")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
	h.Set("Content-Disposition", "inline")
	http.ServeContent(w, r, ref, info.ModTime(), f)
}

// handleHistoryRows 把一串行身份（CLI 每行的 `uuid`）换成物理行号。
//
// 给「从这条回复分叉」用：实时跑出来的回答一开始没有行号（还没落盘），回合结束后
// 用它把行号补齐，那颗按钮就不必等用户刷新页面才出现。
//
// 用 GET + 逗号分隔的 keys 而不是 POST：这是**只读**查询、幂等，而且 key 是 uuid，
// 天然不含逗号。数量上限放在 `maxLocateKeys`——一条对话里同时在等行号的条目最多
// 就这一轮那几十条，超过说明调用方给错了。
func (s *Server) handleHistoryRows(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	raw := strings.Split(r.URL.Query().Get("keys"), ",")
	keys := make([]string, 0, len(raw))
	for _, k := range raw {
		if k = strings.TrimSpace(k); k != "" {
			keys = append(keys, k)
		}
	}
	if len(keys) > maxLocateKeys {
		writeErr(w, fmt.Sprintf("keys 过多（最多 %d 个）", maxLocateKeys), http.StatusBadRequest)
		return
	}
	rows, err := history.LocateRows(s.d.HistoryDir, id, keys)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"rows": rows})
}

// 一次补读最多从转录尾部读多少字节 / 返回多少条判定结果。
//
// 目标判定紧跟在最后一轮后面（实测转录里它与 `stop_hook_summary` 同毫秒），512KB 足够
// 覆盖「一轮里几十张工具卡片」的极端情况；再大就退化成了整份扫描，那正是这里要避开的。
const (
	tailGoalBytes = 512 << 10
	tailGoalLimit = 8
)

// injectionTailTurns 是一次补读回多少轮的注入清单。
//
// 一次发送顶多引出一次立即的新轮（插话交棒时 CLI 会「先把这一轮收尾、再开一轮」），
// 4 轮足够覆盖「发送 + 交棒 + 后台唤醒」；再多只是把同样的空集重复回一遍。
const injectionTailTurns = 4

// handleHistoryInjections 返回**末尾几轮**的上下文注入清单。
//
// 为什么需要这条接口（而不是只靠 `/api/history/transcript`）：注入只写在磁盘转录里
// （stream-json 不下发 attachment，实测 2.1.337），而打开对话时的整份回放发生在
// **发送之前**——用户刚发完一条消息时，这一轮新写进去的注入在界面上一片空白。
// 前端在收到第一条 `system/init` 时调它一次，那时注入已经落盘约 0.1 秒了
// （实测：init 0.50s 到、attachment 0.57s 落盘，比第一个 `stream_event` 早 2.6 秒）。
func (s *Server) handleHistoryInjections(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	sets, err := history.TailInjections(s.d.HistoryDir, id, injectionTailTurns)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			// 转录还没落盘（刚新建的对话第一轮还在跑）：不是错误，就是「暂时没有」。
			writeJSON(w, map[string]any{"sets": []any{}})
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"sets": sets})
}

// handleHistoryGoalTail 只从转录**末尾**取最近的目标判定结果（`/goal`）。
//
// 为什么需要这个接口：`/goal` 的判定结果只写在磁盘转录里——stream-json 不下发
// attachment（实测 2.1.337，判定成功与失败的会话都验过）。前端因此只能「刷新之后
// 才看到目标已达成」，而那次刷新要走整份转录回放。
//
// 前端在**回合结束**时调它一次（与 `locateRows` 同一时机），把结果接在消息流后面。
// 与 `/api/history/transcript` 的分工：那个是「打开对话」时的整份回放，这个只回答
// 「刚才那一轮有没有写下判定结果」，**不扫整份文件**（见 `history.TailGoalStatuses`）。
func (s *Server) handleHistoryGoalTail(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	lines, err := history.TailGoalStatuses(s.d.HistoryDir, id, tailGoalBytes, tailGoalLimit)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			// 转录还没落盘（刚新建的对话第一轮还在跑）：这不是错误，就是「暂时没有」。
			writeJSON(w, map[string]any{"lines": []any{}})
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"lines": lines})
}

// maxLocateKeys 是一次定位请求能带的 key 上限。
//
// 一轮对话里「还没有行号的条目」最多几十条；给到 500 已经远超正常用量，
// 再大就是在拿这个只读接口当扫描器用。
const maxLocateKeys = 500

// injectionBodyRow 上限：行号是物理行号，一份转录最多 2 万行（`maxTranscriptLines`），
// 给到位是为了让越界值直接 400，而不是白扫一遍文件。
const injectionBodyRowLimit = 200_000

// handleHistoryInjectionBody 按物理行号取一条注入的正文（展开注入行时调）。
//
// 为什么要单独一条接口：正文的量很大（`instructions` 是整份 AGENTS.md，25 KB；
// `hook_additional_context` 实测最大 101 KB），随转录一起下发会让每次打开对话多传
// 几百 KB，而绝大多数展开操作都不会发生。摘要随转录走、正文按行号现取。
func (s *Server) handleHistoryInjectionBody(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	rowText := strings.TrimSpace(r.URL.Query().Get("row"))
	row, err := strconv.Atoi(rowText)
	if rowText == "" || err != nil || row < 0 || row > injectionBodyRowLimit {
		writeErr(w, "invalid row", http.StatusBadRequest)
		return
	}
	body, err := history.LoadInjectionBody(s.d.HistoryDir, id, row)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, body)
}
