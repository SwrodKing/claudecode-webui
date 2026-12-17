// Package conversation 持久化「侧栏对话列表」的应用级元数据。
//
// claude 自己会把转录写进 ~/.claude/projects，但那份数据只有 id/cwd/标题，
// 没有归档、自定义标题、最后一次打开时间这些界面状态；本包只存这些增量，
// 转录本身仍然以 claude 的 jsonl 为准（见 history 包）。
//
// 文件落在 CCWEB_CONVERSATIONS_FILE（默认数据目录），权限 0600，原子替换。
package conversation

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// ErrNotFound 表示对话没有应用级记录。
var ErrNotFound = errors.New("conversation: 对话不存在")

const fileVersion = 1

// 标题来源。它决定自动标题能不能覆盖已有标题：
//   - user：用户在界面上改名、终端 /rename、定时任务/分叉预设的名字，pinned；
//   - auto：ccweb 自己生成的 AI 标题，可以随对话继续更新。
//
// 老记录没有这个字段：Title 非空且来源为空时按 user 处理（不能把用户改过的名字
// 当成自动标题覆盖掉）。
const (
	// TitleSourceUser 表示用户/预设显式定的标题，自动标题不得覆盖。
	TitleSourceUser = "user"
	// TitleSourceAuto 表示 ccweb 自动生成的标题，后续消息可以更新它。
	TitleSourceAuto = "auto"
)

// Record 是一条对话的应用级状态。
type Record struct {
	ID string `json:"id"`
	// Cwd 是对话启动时的工作目录；用来按工作区分组与恢复。
	Cwd string `json:"cwd"`
	// Title 是界面上的标题（用户重命名或后端自动生成，由 TitleSource 区分）；
	// 空表示沿用转录里的首条消息。
	Title string `json:"title,omitempty"`
	// TitleSource 说明 Title 是谁写的（user / auto）。空串是旧记录或预设标题，
	// 与 Title 非空一起按 pinned 处理；Title 为空时空串表示还没有任何标题。
	TitleSource string `json:"title_source,omitempty"`
	Archived    bool   `json:"archived,omitempty"`
	// Pinned 是侧栏的「置顶」：只影响列表排序（置顶的排在同组最前），
	// 不是「默认打开哪一条」。
	Pinned    bool      `json:"pinned,omitempty"`
	Deleted   bool      `json:"deleted,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	// LastActive 是最后一次**打开**这条对话的时间。
	//
	// **它不是侧栏那一行显示/排序用的时间**（那是 `LastMessageAt`）。区别是必需的：
	// 打开一条历史对话只是「用户点进来看看」，对话内容一个字都没变，把它顶到列表
	// 最前、时间显示成「刚刚」，就再也看不出这条对话真正的最后一句是什么时候说的
	// （对齐 DSH：列表行的 `updatedAt = max(createdAt, lastPromptAt)`，打开会话不发
	// `api-session/activity`）。
	//
	// 它现在**不参与任何服务端排序**：首屏恢复读的是浏览器 localStorage 里的
	// `ccweb-active-session`，列表排序用 `max(created_at, last_message_at)`
	// （`gateway.conversationListTime`）。留着它是为了「你上次打开的是哪条」
	// 这个事实本身——它与「哪条最新」是两个问题，将来做多设备同步恢复时要用。
	LastActive time.Time `json:"last_active"`
	// LastMessageAt 是最后一次**用户发消息**的时间，也就是侧栏显示并据此排序的时间。
	//
	// 只有用户真的说了一句话才推进它（`NoteMessage`）；打开、切换、流式输出、
	// 工具返回都不算。零值表示「这条对话里还没人说过话」，列表用 `CreatedAt` 兜底。
	//
	// 为什么不用转录的 `UpdatedAt`：那份时间覆盖整份 jsonl（含助手回复与工具回包），
	// 一轮跑多久它就往前走多久——拿它排序等于按「模型吐到第几个工具」排。
	LastMessageAt time.Time `json:"last_message_at,omitzero"`
	Provider      string    `json:"provider,omitempty"`
	Model         string    `json:"model,omitempty"`
	Effort        string    `json:"effort,omitempty"`
	// PermissionMode 是这条对话的权限档位（default / acceptEdits / plan / dontAsk /
	// bypassPermissions，以及本项目新增的 workspaceEdit / readOnly）。
	//
	// 记在这里的理由与 Mode 相同但它更要紧：**沙箱是进程启动参数**，重开进程时
	// 按哪个档位起决定了沙箱那一半（denyWrite / allowUnsandboxed）会不会跟着回来。
	// 不记的话，用户切了「仅查看」→ 进程被空闲回收 → 重开退回全局默认（「工作区内
	// 修改」），中间那一步静默失效，而界面上什么都没变。
	PermissionMode string `json:"permission_mode,omitempty"`
	// Mode 是这条对话创建时选定的会话模式（standard / minimal，见 manager.NormalizeMode）。
	//
	// 记在这里而不是只记在运行中的进程上：模式是 `--bare` 这种启动参数，进程被空闲
	// 回收之后重开必须按同一个模式起来，否则用户选好的「极简」在一次重启后静默失效，
	// 模型突然能调 MCP 了而界面上什么都没变。空串按 standard 处理（老记录）。
	Mode string `json:"mode,omitempty"`
	// ForkedFrom 是「这条对话由哪条分叉而来」的原对话 id。
	//
	// **转录里查不到这件事**：CLI 的 `--resume 旧 --fork-session --session-id 新` 复制
	// 出来的新 jsonl 与普通转录结构完全一样，原 id 不出现任何一行（实测 2.1.330 扫过
	// 全部转录）。所以「这是分叉」只能由写它的那一刻记下来，否则刷新/重启之后就永久
	// 丢了——侧栏那两条同名对话再也分不出哪条是从另一条分出来的。
	//
	// 只用于展示（列表带回 `forked_from`，前端在悬浮概览里说明来源）；它**不是**
	// 「父会话」这类可解析的关系：原对话可能已经被归档、清空（`Rekey`）或删除。
	ForkedFrom string `json:"forked_from,omitempty"`
	// Usage 是前端算好的用量快照（上下文 / 缓存命中 / tok/s 的原料）。
	// 后端不解释内容，只保证它是合法 JSON 对象；重开对话时原样返回给前端。
	Usage json.RawMessage `json:"usage,omitempty"`
	// SessionStats 是 host 侧累积的整会话 decode 统计（对齐 DSH 的 sessionStats 投影）。
	//
	// 与 Usage 分开：Usage 由前端 PATCH 整份覆盖，这里由后端按请求增量累加。
	// CLI 转录里没有首字时间，decode 耗时只能从实时 stream_event 帧上量；量到的
	// 增量必须落盘，否则重启之后底栏的 tok/s 就没了。
	SessionStats *SessionStats `json:"session_stats,omitempty"`
	// SupersededBy 非空表示这条对话的历史已经被「另一个 id」接管了
	// （`/clear` 让 claude 换了会话 id，见 Rekey）。
	//
	// 旧转录仍在磁盘上、标题也还在，光靠转录扫描它会被重新列出来——侧栏里就会
	// 同时出现「清空前」和「清空后」两条，用户还以为 /clear 失败了。所以留一份
	// 指向新 id 的标记，列表里跳过它（记录本身不删，历史记录仍可找回）。
	SupersededBy string `json:"superseded_by,omitempty"`
}

// maxUsageBytes 是单条用量快照的上限：它只有几个数字，正常不到 200 字节。
const maxUsageBytes = 2 << 10

// SessionStats 是 host 侧折叠的整会话生成统计（对齐 DSH 的 sessionStats）。
//
// 只存**原料**：decode 总耗时（毫秒）与对应的输出 token 总量，tok/s 由前端
// `decode_tokens / (decode_ms / 1000)` 现算（与 DSH 的 `decodeTokens ÷ decodeMs`
// 同一个口径）。它不是「最近几次请求」的滚动窗口，而是整个会话的累计值——
// 这是底栏那个数在重启 / 隔天重开之后还能继续报同一个数的原因。
type SessionStats struct {
	// DecodeMs 是所有已量到的请求的「首 token → message_delta」耗时之和。
	DecodeMs int64 `json:"decode_ms"`
	// DecodeTokens 是同一批请求的输出 token 之和。
	DecodeTokens int64 `json:"decode_tokens"`
}

type storedFile struct {
	Version int               `json:"version"`
	Records map[string]Record `json:"records"`
}

// Store 是带锁的内存态 + 原子写盘。
type Store struct {
	opMu sync.Mutex
	mu   sync.RWMutex
	path string
	cur  storedFile
}

// Open 读取对话元数据文件；不存在时返回空存储（首次写入才落盘）。
func Open(path string) (*Store, error) {
	s := &Store{path: path}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &s.cur); err != nil {
			return nil, fmt.Errorf("conversation: 解析 %s: %w", path, err)
		}
		if s.cur.Records == nil {
			s.cur.Records = make(map[string]Record)
		}
		s.cur.Version = fileVersion
		dropped := dropIDTitles(s.cur.Records)
		// 只有真的清了东西才回写：打开时多一次 fsync 没必要，
		// 而这份文件在 NAS 上很常见是「刚启动的第一个请求」。
		if dropped > 0 {
			if err := writeFile(s.path, s.cur); err != nil {
				// 回写失败不影响本次运行（内存里已经是干净的），下次启动再试一次。
				return s, nil
			}
		}
	case errors.Is(err, os.ErrNotExist):
		s.cur = storedFile{Version: fileVersion, Records: make(map[string]Record)}
	default:
		return nil, fmt.Errorf("conversation: 读取 %s: %w", path, err)
	}
	return s, nil
}

// dropIDTitles 清掉「标题就是自己的 id」的脏数据，返回清掉的条数。
//
// 这种记录是历史的产物：旧版本 `history.summarize` 在转录里找不到可命名的正文时
// 拿文件名（= 会话 id）当标题，`ensureConversation` 又把它当成「用户定的标题」
// 收养进 conversations.json。收养时没有 `title_source`，而 `TitlePinned` 对
// 「无来源 + 标题非空」按 pinned 处理——于是那条对话**永久**卡在 UUID 上：
// 界面上显示一串 id，而且自动标题再也写不进去。
//
// 会话 id 是 UUID：`Title` 恰好等于 `ID` 不可能是用户改的名字。清掉之后标题回到
// 「没有」，下一次发消息就能重新拿到自动标题，拿不到也只会显示「未命名」。
//
// `title_source: user` 的记录不动：那是真有人显式写下的名字，哪怕它长得像 id
// （用户真的把标题粘成一串 uuid 也是他的自由）。
func dropIDTitles(records map[string]Record) int {
	n := 0
	for id, rec := range records {
		if rec.TitleSource == TitleSourceUser {
			continue
		}
		if strings.TrimSpace(rec.Title) != id {
			continue
		}
		rec.Title = ""
		rec.TitleSource = ""
		records[id] = rec
		n++
	}
	return n
}

// Path 返回持久化文件路径。
func (s *Store) Path() string { return s.path }

// Get 返回一条对话记录。
func (s *Store) Get(id string) (Record, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.cur.Records[id]
	return rec, ok
}

// List 返回全部记录（含已删除墓碑，由上层过滤）。
func (s *Store) List() []Record {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Record, 0, len(s.cur.Records))
	for _, rec := range s.cur.Records {
		out = append(out, rec)
	}
	return out
}

// Ensure 在记录不存在时插入；已存在时只补空字段，不覆盖用户状态。
// 用于把 history 里发现的老对话「收养」进应用状态。
func (s *Store) Ensure(rec Record) error {
	if strings.TrimSpace(rec.ID) == "" {
		return errors.New("conversation: id 不能为空")
	}
	return s.mutate(func(f *storedFile) error {
		cur, ok := f.Records[rec.ID]
		if !ok {
			if rec.CreatedAt.IsZero() {
				rec.CreatedAt = time.Now()
			}
			if rec.LastActive.IsZero() {
				rec.LastActive = rec.CreatedAt
			}
			f.Records[rec.ID] = rec
			return nil
		}
		if cur.Cwd == "" {
			cur.Cwd = rec.Cwd
		}
		if cur.CreatedAt.IsZero() {
			cur.CreatedAt = rec.CreatedAt
		}
		if cur.LastActive.IsZero() {
			cur.LastActive = rec.LastActive
		}
		if cur.LastMessageAt.IsZero() {
			cur.LastMessageAt = rec.LastMessageAt
		}
		f.Records[rec.ID] = cur
		return nil
	})
}

// Touch 记一次「打开」：刷新 `LastActive`（「你上次打开的是哪条」），
// **不动 `LastMessageAt`**——打开历史对话不该把它顶到列表最前、也不该把它的时间
// 显示成「刚刚」。首次出现时创建记录。
//
// 顺带清掉 `SupersededBy`：调用方是「用户打开了这条对话」（`/api/session` 的
// resume 路径）。他显式回到清空前那份历史，就不该再被当成「已被取代」藏起来。
func (s *Store) Touch(id, cwd string) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("conversation: id 不能为空")
	}
	now := time.Now()
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			rec = Record{ID: id, Cwd: filepath.Clean(cwd), CreatedAt: now}
		}
		if cwd != "" {
			rec.Cwd = filepath.Clean(cwd)
		}
		rec.LastActive = now
		rec.SupersededBy = ""
		f.Records[id] = rec
		return nil
	})
}

// NoteMessage 记一次「用户发了消息」：刷新侧栏显示与排序用的 `LastMessageAt`。
//
// 与 `Touch` 分工明确——**只有它推进列表时间**。对齐 DSH 的 `api-session/activity`：
// 那里只在 `session/event.type === 'user/message' && data.source.kind === 'user'`
// 时发射，打开/选中会话一律不发，所以行上的「刚刚」永远指「最后一句用户消息」。
//
// 顺带刷新 `LastActive`：用户刚在这条对话里说过话，它也是「最近打开过的」那条。
//
// 仅用于**已有转录/记录**的对话：`Ensure`/`Touch` 先落元数据（那一步之前绝不能
// 造记录，否则空对话会留下 `--resume` 不起来的幽灵条目）。
func (s *Store) NoteMessage(id string, at time.Time) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("conversation: id 不能为空")
	}
	if at.IsZero() {
		at = time.Now()
	}
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		// 只前进不后退：转录里的时间戳与本地时钟可能各有偏差，倒着写会让
		// 排序在两条对话之间来回跳。
		if at.After(rec.LastMessageAt) {
			rec.LastMessageAt = at
		}
		if at.After(rec.LastActive) {
			rec.LastActive = at
		}
		f.Records[id] = rec
		return nil
	})
}

// SetUsage 保存一次用量快照；传 nil 表示清空。
//
// 只做「是不是合法 JSON 对象、有没有超长」两道校验：内容由前端从 CLI 的 usage 算出来，
// 后端没有能力也不应该重新推导。
func (s *Store) SetUsage(id string, usage json.RawMessage) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("conversation: id 不能为空")
	}
	if len(usage) > maxUsageBytes {
		return fmt.Errorf("conversation: 用量快照超过 %d 字节", maxUsageBytes)
	}
	if len(usage) > 0 && !json.Valid(usage) {
		return errors.New("conversation: 用量快照不是合法 JSON")
	}
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Usage = append(json.RawMessage(nil), usage...)
		f.Records[id] = rec
		return nil
	})
}

// AddSessionDecode 把一次（或一批）请求的 decode 耗时与输出 token 累进记录。
//
// 只增不减：调用方（网关）在每回合结束 / 会话关闭时把本回合量到的增量交进来，
// 跨回合、跨进程重启都靠这份累计值。负数按 0 处理（时钟回拨这类脏值不能让
// 总量倒退）；两个都为 0 时是 no-op，不为此重写整份 conversations.json。
func (s *Store) AddSessionDecode(id string, ms, tokens int64) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("conversation: id 不能为空")
	}
	if ms < 0 {
		ms = 0
	}
	if tokens < 0 {
		tokens = 0
	}
	if ms == 0 && tokens == 0 {
		return nil
	}
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		// 先拷贝再改：mutate 的 next 与当前内存快照共享这个指针，原地改会在
		// 写盘成功之前就污染读方（写失败时内存与磁盘对不上）。
		var stats SessionStats
		if rec.SessionStats != nil {
			stats = *rec.SessionStats
		}
		stats.DecodeMs += ms
		stats.DecodeTokens += tokens
		rec.SessionStats = &stats
		f.Records[id] = rec
		return nil
	})
}

// UpdateMeta 记录对话使用的提供商 / 模型 / 推理强度 / 会话模式。
//
// 空串一律按「不改」处理：调用方（`touchConversation`）拿的是 manager.Info，
// 而 Info 里缺项时是零值，不能让它把已经记好的字段抹掉。
func (s *Store) UpdateMeta(id, provider, model, effort string) error {
	return s.UpdateMetaMode(id, provider, model, effort, "")
}

// UpdateMetaMode 是带会话模式的 UpdateMeta（语义同上：空串不改）。
func (s *Store) UpdateMetaMode(id, provider, model, effort, mode string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		if provider != "" {
			rec.Provider = provider
		}
		if model != "" {
			rec.Model = model
		}
		if effort != "" {
			rec.Effort = effort
		}
		if mode != "" {
			rec.Mode = mode
		}
		f.Records[id] = rec
		return nil
	})
}

// SetModel 记录这条对话按哪个提供商 / 模型 / 推理强度跑。
//
// 与 UpdateMetaMode 的「空串不改」不同，这里空串是**有效值**：推理强度的
// 空串就是「默认档」，用户显式切回默认时必须能清掉旧档位。它也只给「用户在这条
// 对话里换了模型」用——更新 meta 的热路径仍走 UpdateMetaMode。
func (s *Store) SetModel(id, provider, model, effort string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Provider = provider
		rec.Model = model
		rec.Effort = effort
		f.Records[id] = rec
		return nil
	})
}

// SetPermissionMode 记下这条对话的权限档位（重开进程时按它起）。
//
// 单独一个方法而不是并进 UpdateMetaMode：那个是「每次 touch 都刷一遍」的热路径，
// 而权限档位只在用户**切换**它时才变，混进去会让每次发消息都重写一遍记录。
func (s *Store) SetPermissionMode(id, mode string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.PermissionMode = mode
		f.Records[id] = rec
		return nil
	})
}

// SetForkedFrom 记下这条对话分叉自哪一条（只用于展示来源，见 `Record.ForkedFrom`）。
//
// 单独一个方法、只在 fork 那一刻调一次：它不是「每次 touch 都刷」的字段，混进
// UpdateMetaMode 只会让每次发消息多写一遍。空串表示清掉（目前没有调用方这么做）。
func (s *Store) SetForkedFrom(id, from string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.ForkedFrom = strings.TrimSpace(from)
		f.Records[id] = rec
		return nil
	})
}

// Rename 设置自定义标题；空标题表示恢复转录标题。
//
// 非空标题一律标记为 user：这是用户显式改的名字，自动标题不能再覆盖它。
// 清空标题时把来源一起清掉，下一次自动生成（如果 cadence 允许）可以重新接手。
func (s *Store) Rename(id, title string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Title = strings.TrimSpace(title)
		if rec.Title == "" {
			rec.TitleSource = ""
		} else {
			rec.TitleSource = TitleSourceUser
		}
		f.Records[id] = rec
		return nil
	})
}

// TitlePinned 报告一条记录的标题是否已经由用户（或预设）确定，自动标题不得覆盖。
//
// 老记录没有 title_source：只要标题非空就按 pinned 处理。自动标题自己写的记录
// 来源是 auto，可以继续更新。
func TitlePinned(rec Record) bool {
	if rec.TitleSource == TitleSourceUser {
		return true
	}
	if rec.TitleSource == TitleSourceAuto {
		return false
	}
	return strings.TrimSpace(rec.Title) != ""
}

// SetAutoTitle 写入自动生成的标题；返回是否真的改了。
//
// 与 Rename 不同，它只在标题没有被 pin 住时生效：用户在请求飞行途中改了名、
// 或者这条对话是带预设标题的定时任务/分叉，结果都会被丢弃。这个判断放在 store
// 的读改写里，避免「先 Get 再 Rename」之间被另一个请求插进来。
func (s *Store) SetAutoTitle(id, title string) (bool, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return false, nil
	}
	// 先做一次无锁预检：大多数 every-prompt 请求会返回同一个标题，
	// 不该为此重写整份 conversations.json。
	if cur, ok := s.Get(id); ok && (cur.Deleted || cur.SupersededBy != "" || TitlePinned(cur) || cur.Title == title) {
		return false, nil
	}
	changed := false
	err := s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		if rec.Deleted || rec.SupersededBy != "" || TitlePinned(rec) || rec.Title == title {
			return nil
		}
		rec.Title = title
		rec.TitleSource = TitleSourceAuto
		f.Records[id] = rec
		changed = true
		return nil
	})
	return changed, err
}

// SetArchived 归档/取消归档一条对话。
func (s *Store) SetArchived(id string, archived bool) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Archived = archived
		f.Records[id] = rec
		return nil
	})
}

// SetPinned 置顶/取消置顶一条对话。只影响列表排序，不动归档与最近活跃时间。
func (s *Store) SetPinned(id string, pinned bool) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Pinned = pinned
		f.Records[id] = rec
		return nil
	})
}

// Delete 记下一条对话的删除墓碑（转录文件由网关 `history.DeleteTranscript` 删掉）。
//
// 墓碑**不是**「删除动作本身」：它保证这个 id 不会再被列出来、也不会被
// `POST /api/session {resume}` 重新拉起来（那份转录已经不在了，`--resume` 只会让
// CLI 直接退出）。claude 的进程若在删文件之后还写回了一份，墓碑是唯一还能挡住它的东西。
func (s *Store) Delete(id string) error {
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[id]
		if !ok {
			return ErrNotFound
		}
		rec.Deleted = true
		rec.Archived = false
		f.Records[id] = rec
		return nil
	})
}

// Purge 彻底丢掉一条对话的应用级记录（含墓碑本身）。
//
// 只用于「清理老版本软删除留下的残骸」：那份转录已经由
// `history.DeleteTranscript` 删掉了，墓碑再留着没有任何作用（它唯一的职责是挡住
// 列表重新扫出这一条，而磁盘上已经没有可扫的东西）。**正常删除不要走它**——
// `Delete` 写的墓碑要留着，否则 `POST /api/session {resume}` 会去拉一个不存在的
// 会话，CLI 直接退出。
func (s *Store) Purge(id string) error {
	return s.mutate(func(f *storedFile) error {
		if _, ok := f.Records[id]; !ok {
			return ErrNotFound
		}
		delete(f.Records, id)
		return nil
	})
}

// Rekey 把一条对话的记录从 oldID 搬到 newID（`/clear` 让 claude 换了会话 id）。
//
// **这是 AGENTS.md 第 16 条「对话 id 必须稳定」唯一的例外**，而且它稳住的正是那条
// 规则的用意（「别让用户丢掉上下文」）：`/clear` 之后 claude 把后续轮次写进另一份
// 转录，我们若还拿着旧 id 去 `--resume`，重开对话时会拿回用户刚刚清掉的上下文。
// 所以这里跟 claude 走，把记录迁到它实际在用的 id 上。
//
// 语义细节：
//   - 旧记录不存在：视为「这不是我们登记的对话」（例如 CLI 自己在别处清了一次），
//     直接返回 ErrNotFound，让调用方忽略。
//   - 目标 id 已有记录：**不覆盖**。那说明新 id 上已经有一条独立对话（用户重新打开
//     过它），盖掉等于吞并用户的置顶/标题/归档状态。
//   - 旧记录本来就带墓碑（已删除）或归档状态：一并搬过去，不能因为迁移就复活它。
func (s *Store) Rekey(oldID, newID string) error {
	oldID = strings.TrimSpace(oldID)
	newID = strings.TrimSpace(newID)
	if oldID == "" || newID == "" {
		return errors.New("conversation: id 不能为空")
	}
	if oldID == newID {
		return nil
	}
	return s.mutate(func(f *storedFile) error {
		rec, ok := f.Records[oldID]
		if !ok {
			return ErrNotFound
		}
		if _, taken := f.Records[newID]; taken {
			return fmt.Errorf("conversation: 目标对话 %s 已存在", newID)
		}
		rec.ID = newID
		// `/clear` 之后新会话的转录从头开始（上下文与用量都归零）：旧会话的
		// decode 统计不能跟着搬进新记录，否则新对话底栏会报清空前的速度。
		// 旧 id 的墓碑本来就是最小记录（也没带 Usage），历史页打开旧转录时
		// 回退到前端持久化快照里的 speedSamples。
		rec.SessionStats = nil
		delete(f.Records, oldID)
		f.Records[newID] = rec
		// 旧 id 留一份墓碑，指向新对话。旧转录还在磁盘上、标题也还在，不留的话
		// 列表会把「清空前」那条重新扫出来，侧栏同时出现两条。
		// 时间戳沿用原记录：墓碑只是一个「认得出来是哪条」的最小信息，
		// 它不该因为 /clear 这一次动作就显得比原来更新。
		//
		// **启动参数也要搬过去**（Provider/Model/Effort/Mode/PermissionMode）：
		// 墓碑会被「从历史记录页点回来」这条路径当成恢复依据——`Touch` 会清掉
		// `SupersededBy`，之后这条记录就长期是这条对话的唯一元数据。以前只搬
		// Cwd/Title/CreatedAt，于是重开时读到的档位与模型全是空 → 回落全局默认：
		// 一条承诺「仅查看」的对话重开之后能写文件，模型也换成另一家。
		f.Records[oldID] = Record{
			ID:             oldID,
			Cwd:            rec.Cwd,
			Title:          rec.Title,
			CreatedAt:      rec.CreatedAt,
			LastActive:     rec.CreatedAt,
			SupersededBy:   newID,
			Provider:       rec.Provider,
			Model:          rec.Model,
			Effort:         rec.Effort,
			Mode:           rec.Mode,
			PermissionMode: rec.PermissionMode,
		}
		return nil
	})
}

// mutate 串行读改写；写盘成功后才发布内存态。
func (s *Store) mutate(fn func(*storedFile) error) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.RLock()
	next := storedFile{Version: s.cur.Version, Records: make(map[string]Record, len(s.cur.Records))}
	for id, rec := range s.cur.Records {
		next.Records[id] = rec
	}
	s.mu.RUnlock()

	if err := fn(&next); err != nil {
		return err
	}
	next.Version = fileVersion
	if err := writeFile(s.path, next); err != nil {
		return err
	}
	s.mu.Lock()
	s.cur = next
	s.mu.Unlock()
	return nil
}

// writeFile 原子替换对话元数据：目录 0700、文件 0600。
func writeFile(path string, v storedFile) error {
	if err := atomicfile.WriteJSON(path, v, atomicfile.Options{
		MkdirPerm: 0o700,
		Perm:      0o600,
		Prefix:    ".conversations-",
	}); err != nil {
		return fmt.Errorf("conversation: %w", err)
	}
	return nil
}
