// Package history 读取 claude 的会话转录文件，供「会话列表 / 历史回放」使用。
//
// 转录文件位置（claude 自己写入，本应用只读）：
//
//	~/.claude/projects/<cwd-slug>/<session-uuid>.jsonl
//
// 一行一个 JSON 对象。会话标题取 CLI 自己写的标题行（`custom-title` / `ai-title`），
// 没有才退回首条 user 消息的文本。
package history

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// maxScanLines 是列表摘要单次扫描的行数上限（与回放上限同量级），
// maxTitleScanLines 是「取标题」只看头部多少行——标题来自 CLI 的标题行或首条用户消息，
// 而时间戳与消息数必须覆盖整份转录。
const (
	maxScanLines      = 20000
	maxTitleScanLines = 5000
)

// Session 是一条历史会话的摘要。
type Session struct {
	ID    string `json:"id"`
	Cwd   string `json:"cwd"`
	Title string `json:"title"`
	// UpdatedAt 是转录里**任意一行**的最后时间：整份 jsonl 的最后活动。
	//
	// **它不是侧栏那一行显示/排序用的时间**（那是 LastUserMessageAt）。它是
	// 「这份转录最后被写过」的事实，留给「孤儿转录按磁盘最近活动排」「收养老对话
	// 时估一个时间」这类场合。拿它当消息时间会让模型吐的每一行都推动侧栏排序。
	UpdatedAt time.Time `json:"updated_at"`
	// CreatedAt 是转录里第一行的时间（CLI 建会话那一刻）。
	//
	// 之前列表里的 created_at 是从 UpdatedAt 抄的，于是「创建时间」实际等于
	// 「最后活动时间」，`max(created_at, last_message_at)` 这类公式直接退化。
	CreatedAt time.Time `json:"created_at,omitzero"`
	// LastUserMessageAt 是**用户自己说的最后一句话**的时间：侧栏那一行显示、
	// 并且据此排序的时间。
	//
	// 口径对齐 DSH 的 `sessionListMetadata.lastPromptAt`（那边只在
	// `event.type === 'user/message' && data.source.kind === 'user'` 时推进）：
	// 助手正文、思考、工具调用与回包、子代理、CLI 注入的提醒都不推进它。
	// 判据见 `userRowText`，与标题口径是同一份。
	//
	// 一条从来没说过话的对话（只有助手行 / 只有注入行）这里是零值，由调用方回落
	// 到 `CreatedAt`——不要回落到 `UpdatedAt`，那等于把模型输出又算回来。
	LastUserMessageAt time.Time `json:"last_user_message_at,omitzero"`
	// FileModTime 是这份 jsonl 的**文件 mtime**。
	//
	// 它是**保留期倒计时的唯一依据**：claude 的清理 sweep（`cleanupPeriodDays`）
	// 按文件 mtime 判定，不看内容里的 timestamp（实测 2.1.346：内容时间戳 200 天前、
	// mtime 是现在的文件不会被删，反之会）。见 docs/pitfalls/persistence-replay 4.4.2。
	//
	// 所以它**不能**用 `UpdatedAt`（转录最后一行的内容时间）或 `CreatedAt` 顶替：
	// 两者与清理时刻都不是一回事，拿来算「还剩几天过期」会算出一个很有说服力但
	// 错误的数字。由 `listOnce` 在读文件**之前** stat 得到；磁盘摘要缓存里那份不权威，
	// 每次 List 都按当次 stat 覆盖。
	FileModTime time.Time `json:"file_mod_time,omitzero"`
	Messages    int       `json:"messages"`
	Project     string    `json:"project"`
}

type transcriptLine struct {
	Type string `json:"type"`
	// UUID 是 CLI 给这一行写的身份。插话记账（`interjections.jsonl`）里存的就是它，
	// 判「这一行是不是插话」只认这个（见 `isTurnStartRow`）。
	UUID        string `json:"uuid"`
	Cwd         string `json:"cwd"`
	SessionID   string `json:"sessionId"`
	Timestamp   string `json:"timestamp"`
	IsSidechain bool   `json:"isSidechain"`
	IsMeta      bool   `json:"isMeta"`
	// 上下文压缩后 CLI 把摘要当一条 user 行塞回上下文（见 isCompactSummary）。
	IsCompactSummary          bool `json:"isCompactSummary"`
	IsVisibleInTranscriptOnly bool `json:"isVisibleInTranscriptOnly"`
	// CustomTitle / AiTitle 是 CLI 自己写进转录的标题行（`type: "custom-title"` /
	// `"ai-title"`）：终端 `/rename`、IDE 插件、`--name` 与它自己的自动标题都落在
	// 这里。同一份转录里可能有多行，**最后一行才是当前名字**。
	CustomTitle string `json:"customTitle"`
	AiTitle     string `json:"aiTitle"`
	Message     struct {
		Content json.RawMessage `json:"content"`
		// Model 只用来认出 CLI 的合成行（见 isSyntheticEmptyReply）。
		Model string `json:"model"`
	} `json:"message"`
}

// summaryEntry 是某份转录在上次扫描时的「身份 + 摘要」。
//
// 转录只会被追加，所以「路径 + mtime + size」不变就等于内容不变；命中时直接复用
// 摘要，不再把整份 jsonl 从头解一遍。
type summaryEntry struct {
	modTime time.Time
	size    int64
	// inode/ctime 见 `fileIdentity`：mtime+size 不足以识别「内容被整份换掉」。
	inode uint64
	ctime int64
	sess  Session
}

// summaryCache 按路径缓存列表摘要。列表接口（`GET /api/conversations` /
// `GET /api/history`）每次都把 projectsDir 下**每一份** jsonl 扫一遍（逐行 JSON
// 解码，单份上限 maxScanLines 行），在 NAS 上随对话数量与转录长度线性变贵——
// 实测 40 份 × 20000 行（407 MB）要 8.5s，而这条请求正是冷启动首屏的唯一耗时来源。
// 键是绝对路径，条目在一份转录消失时随 List 一起清掉（按目录前缀 + 本次是否见到）。
//
// 进程重启后由 `summary_disk.go` 从数据目录把上一份摘要灌回来（只 stat、不重扫），
// 所以「重启一次慢 10 秒」不会随历史增长而反复出现。
var summaryCache = struct {
	mu    sync.Mutex
	m     map[string]summaryEntry
	hits  int
	scans int
	// dirty 表示内存里比磁盘新（本次进程扫过或删过条目），List 结束时才回写一次。
	dirty bool
}{m: map[string]summaryEntry{}}

// cachedSummary 命中复用，未命中返回 false（调用方自己 summarize）。
func cachedSummary(path string, info os.FileInfo) (Session, bool) {
	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	e, ok := summaryCache.m[path]
	if !ok || !e.modTime.Equal(info.ModTime()) || e.size != info.Size() {
		return Session{}, false
	}
	// mtime+size 相同还不够：保留 mtime 的整文件替换（rsync -a / cp -p / tar -x -p）
	// 会得到一个「看起来没变」的文件，侧栏那份标题与消息数会一直是旧的。
	if inode, ctime := fileIdentity(info); e.inode != inode || e.ctime != ctime {
		return Session{}, false
	}
	summaryCache.hits++
	return e.sess, true
}

func storeSummary(path string, info os.FileInfo, sess Session) {
	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	inode, ctime := fileIdentity(info)
	summaryCache.m[path] = summaryEntry{modTime: info.ModTime(), size: info.Size(), inode: inode, ctime: ctime, sess: sess}
	summaryCache.scans++
	summaryCache.dirty = true
}

// pruneSummaryCache 清掉本次没见到的条目（转录被删 / 目录被改名）。
//
// 只清 dir 下的：同一进程里 List 可能被多个目录调用（测试、历史页），
// 按别的目录的扫描结果删本目录的缓存等于每次都重扫。
func pruneSummaryCache(dir string, seen map[string]bool) {
	prefix := filepath.Clean(dir) + string(filepath.Separator)
	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	removed := false
	for p := range summaryCache.m {
		if strings.HasPrefix(p, prefix) && !seen[p] {
			delete(summaryCache.m, p)
			removed = true
		}
	}
	if removed {
		summaryCache.dirty = true
	}
}

// summaryStats 给测试用：命中与实扫次数。
func summaryStats() (hits, scans int) {
	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	return summaryCache.hits, summaryCache.scans
}

// listCall 是一次进行中的列表扫描。
//
// 同一目录**同一时刻只跑一次**：启动预热（`WarmSummaryCache`）与前端请求会撞在一起
// ——前端那次必须等预热，而不是自己再扫一遍（两台设备同时打开就是两份并行扫描，
// 在 NAS 上是纯重复的读盘 + JSON 解码）。
type listCall struct {
	done chan struct{}
	out  []Session
	err  error
}

var listInflight = struct {
	mu sync.Mutex
	m  map[string]*listCall
}{m: map[string]*listCall{}}

// beginList 登记一次扫描。owner=true 表示调用方负责真正去扫并调用 finishList；
// owner=false 表示已有一次在跑，等它的结果即可。
func beginList(projectsDir string) (call *listCall, owner bool) {
	listInflight.mu.Lock()
	defer listInflight.mu.Unlock()
	if c, ok := listInflight.m[projectsDir]; ok {
		return c, false
	}
	c := &listCall{done: make(chan struct{})}
	listInflight.m[projectsDir] = c
	return c, true
}

func finishList(projectsDir string, c *listCall, out []Session, err error) {
	listInflight.mu.Lock()
	c.out, c.err = out, err
	if listInflight.m[projectsDir] == c {
		delete(listInflight.m, projectsDir)
	}
	listInflight.mu.Unlock()
	// 结果先写好再 close：等待方 `<-done` 之后读到的一定是完整结果。
	close(c.done)
}

// List 扫描 projectsDir 下所有转录，返回按更新时间倒序的会话摘要。
//
// 摘要按「路径 + mtime + size」缓存（见 summaryCache）：文件没变就不重扫。
// 同一目录的并发调用共享同一次扫描（见 listCall）。
func List(projectsDir string) ([]Session, error) {
	call, owner := beginList(projectsDir)
	if !owner {
		<-call.done
		return call.out, call.err
	}
	out, err := listOnce(projectsDir)
	finishList(projectsDir, call, out, err)
	return out, err
}

// WarmSummaryCache 在**启动时**后台跑一次列表扫描，把工作从「第一个前端请求」
// 挪到进程启动：落盘缓存会被灌回内存，需要重扫的那几份也在这里扫掉。
//
// 三条边界：
//   - **只读转录 + 写摘要缓存**，不 spawn 任何 claude 进程，与「后端没有启动预热」
//     （那条说的是会话进程）不是一回事；
//   - **同步登记、异步扫描**：先 `beginList` 占住这一次扫描，后端才开始监听，于是
//     随后到达的前端请求只会**搭车等待**这一次，不会自己再发起一遍；
//   - 失败只记一行日志：列表请求自己还会再试，功能不受影响。
func WarmSummaryCache(projectsDir string) {
	if projectsDir == "" {
		return
	}
	call, owner := beginList(projectsDir)
	if !owner {
		return
	}
	go func() {
		out, err := listOnce(projectsDir)
		finishList(projectsDir, call, out, err)
		if err != nil {
			log.Printf("history: 启动预热列表摘要失败（首个列表请求会现场重试）: %v", err)
		}
	}()
}

// listOnce 是一次真正的扫描（预热与 List 共用）。
func listOnce(projectsDir string) ([]Session, error) {
	// 先把上次进程留下的摘要灌回内存（没有就是空操作），结束时把有变化的写回去。
	// 两件事都只在这里做：扫描是摘要缓存的唯一入口。
	primeSummaryCacheFromDisk()
	defer flushSummaryDisk()

	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []Session{}, nil
		}
		return nil, err
	}
	var out []Session
	seen := make(map[string]bool)
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		projectDir := filepath.Join(projectsDir, e.Name())
		files, err := os.ReadDir(projectDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			path := filepath.Join(projectDir, f.Name())
			// mtime/size 要在读文件**之前**取：读的过程中文件还在长（claude 正在写），
			// 取晚一步会把这个偏新的键配上不完整的内容，之后就一直返回半截摘要。
			info, statErr := f.Info()
			var s Session
			if statErr == nil {
				seen[path] = true
				if cached, ok := cachedSummary(path, info); ok {
					s = cached
				} else {
					s = summarize(path, e.Name())
					storeSummary(path, info, s)
				}
				// mtime 与内容摘要的来源不同：缓存只按「mtime+size 没变」复用，
				// 而 mtime 本身**每次都可能是新的一个值**（touch 一下就变，内容不变）。
				// 相同时写两次也无害，所以这里无条件覆盖，不从缓存里带。
				s.FileModTime = info.ModTime()
			} else {
				// 刚被删掉 / 权限变了：照旧现读一次，读不出来就是空摘要。
				s = summarize(path, e.Name())
			}
			if s.ID == "" {
				s.ID = strings.TrimSuffix(f.Name(), ".jsonl")
			}
			out = append(out, s)
		}
	}
	pruneSummaryCache(projectsDir, seen)
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func summarize(path, project string) Session {
	s := Session{Project: project}
	f, err := os.Open(path)
	if err != nil {
		return s
	}
	defer f.Close()

	titleDone := false
	lines := 0
	// cliTitle 是转录里 CLI 自己写的名字（custom-title 优先于 ai-title）。
	// 它比首条用户消息更权威：用户在终端里 /rename 过之后，列表里就该叫那个名字。
	// 同一份转录可能出现多行，按出现顺序取最后一个。
	var cliCustom, cliAI string
	// 时间戳与消息数要看整份转录：只读头部 5000 行会让长对话的「最近活跃」
	// 停在第 5000 行那一刻，侧栏排序都会选错。
	_ = scanLines(f, 4<<20, func(line []byte) bool {
		lines++
		if lines > maxScanLines {
			return false
		}
		var l transcriptLine
		if err := json.Unmarshal(line, &l); err != nil {
			return true
		}
		if l.CustomTitle != "" {
			cliCustom = l.CustomTitle
		}
		if l.AiTitle != "" {
			cliAI = l.AiTitle
		}
		// 创建时间取**第一个带时间戳的行**，在 sidechain/meta 过滤**之前**：
		// 它是「这份转录什么时候开始」的事实，与那一行是不是主消息无关。
		// 放在过滤之后的话，一份以 `isMeta` 提醒开头的转录会把创建时间推到
		// 第二行，而 `queue-operation` 之类没有 type 的行又会被整条跳过。
		if s.CreatedAt.IsZero() {
			if ts, err := time.Parse(time.RFC3339Nano, l.Timestamp); err == nil {
				s.CreatedAt = ts
			}
		}
		// 子代理消息与系统提醒不算主消息，也不能当标题——回放那边同样过滤。
		if l.IsSidechain || l.IsMeta {
			return true
		}
		if l.Cwd != "" && s.Cwd == "" {
			s.Cwd = l.Cwd
		}
		if l.SessionID != "" && s.ID == "" {
			s.ID = l.SessionID
		}
		if ts, err := time.Parse(time.RFC3339Nano, l.Timestamp); err == nil {
			if ts.After(s.UpdatedAt) {
				s.UpdatedAt = ts
			}
			// 侧栏那一行的时间只认用户自己说的话（见 `userRowText`）。
			// **不能挪到下面 switch 的 user 分支里**：那里有一串提前 return，
			// 好几个分支（本地命令回显、中断标记、后台任务通知）都是 user 行，
			// 一旦挪进去，那些行的判定散落在各处、迟早漏一条。
			if _, ok := userRowText(l); ok {
				s.LastUserMessageAt = ts
			}
		}
		switch l.Type {
		case "user", "assistant":
			// `/goal <条件>` 的包装行要**还原成用户说的话**，不能按本地命令回显丢掉
			// （名单见 `userInputCommands`，与前端 `transcriptRows.USER_INPUT_COMMANDS`
			// 是同一份）。条件原文是用户写的，别处一个字都没有。
			//
			// 不还原的后果就是「刷新之后变未命名」：这份转录里唯一一条 user 行被
			// 当成回显跳过 → `s.Title` 停在空串 → 前端 `conversationTitle` 拿到
			// 「有消息、没标题」，显示「未命名」。而刷新前侧栏用的是本地消息流里
			// 首条用户气泡（`applyUser` 已经还原成 `/goal 找1篇新闻`），两边对不上。
			// 实测 2026-12-06：两条 `/goal 找1篇新闻` 的对话在侧栏一条显示原文、
			// 一条显示「未命名」，转录里各只有一行 `<command-name>/goal</command-name>`。
			if l.Type == "user" {
				// 压缩续接提示等注入行先挡掉：它们的正文偶尔也以 `<` 开头（拼接形态），
				// 不能让下面那个还原分支抢在它前面。
				if isInjectedUserRow(l.IsCompactSummary, l.IsVisibleInTranscriptOnly) {
					return true
				}
				if restored, ok := userInputCommandText(extractText(l.Message.Content)); ok {
					s.Messages++
					if !titleDone && lines <= maxTitleScanLines {
						s.Title = truncate(restored, 80)
						titleDone = true
					}
					return true
				}
			}
			// 本地斜杠命令的回显（/model 的 `<local-command-stdout>`、`<command-name>`
			// 包装）也被写成 user 行。它们既不该计数，更不能当会话标题——否则列表里
			// 会出现一条叫 "Set model to `x`" 的对话。
			if l.Type == "user" && isLocalCommandEcho(extractText(l.Message.Content)) {
				return true
			}
			// 中断标记同理：它不是用户说的话（「先中断、再发消息」的对话会被命名成
			// “[Request interrupted by user]”），也不该算一条消息。
			if l.Type == "user" && isInterruptMarker(extractText(l.Message.Content)) {
				return true
			}
			// CLI 那句「没有需要回答的东西」的合成回答（`model: "<synthetic>"` +
			// `No response requested.`，实测 2.1.346：中断 → 重启进程 → 再发消息时
			// 它会被写进转录，且**从不下发实时流**）。它不是模型说的话，前端的
			// `applyAssistant` 已经跳过它——这里不跳过的话，列表里的消息数会比
			// 界面上多一条，而且侧栏悬浮预览会把「模型回复」显示成这句英文。
			if l.Type == "assistant" && isSyntheticEmptyReply(l.Message.Model, l.Message.Content) {
				return true
			}
			// 后台任务通知（`<task-notification>`）也是 CLI 注入的 user 行：
			// 它既不是提问，也不能当标题——否则一条以「后台命令跑完了」开头的对话
			// 在列表里会叫 `<task-notification> <task-id>…`。
			if l.Type == "user" && isTaskNotification(extractText(l.Message.Content)) {
				return true
			}
			// 附图注解（`[Image: source: …]`）同样是 CLI 加的：转录里它带 isMeta，
			// 这里根本读不到（scanTranscript 已经丢了），但**同一帧到了实时流上
			// 没有 isMeta**（实测 2.1.330）。计数与标题在这条路上是转录算的，
			// 所以这一步只是双保险；真正的修复在前端 `isImageAnnotation`。
			if l.Type == "user" && isImageAnnotation(extractText(l.Message.Content)) {
				return true
			}
			// 压缩后的续接提示同理（见 isInjectedUserRow / stripContinuation）：
			// 整条是微缩摘要就直接跳过；与用户那句话拼在一起时只留用户那半句。
			// 不挡的话压缩过一轮的对话在侧栏里会叫
			// "This session is being continued from a previous conversation…"。
			//
			// **只决定「能不能当标题」，不决定「算不算一条消息」**：`tool_result` 与
			// 只有图片/PDF 的提问 `extractText` 同样是空串，按空串就跳过会把它们从
			// 消息数里一起抹掉（实测一份真实转录从 567 掉到 372）。这里只有续接提示
			// 本身不该计数，它与上面几个 `return true` 是同一类注入行。
			userText := ""
			if l.Type == "user" {
				if isInjectedUserRow(l.IsCompactSummary, l.IsVisibleInTranscriptOnly) {
					return true
				}
				userText = stripContinuation(extractText(l.Message.Content))
			}
			s.Messages++
			if l.Type == "user" && !titleDone && lines <= maxTitleScanLines {
				if txt := userText; txt != "" {
					s.Title = truncate(txt, 80)
					titleDone = true
				}
			}
		}
		return true
	})
	if cliCustom != "" {
		// CLI 自己记下的名字（终端 /rename、IDE 插件、--name）优先：
		// 它是唯一能代表「这条对话现在叫什么」的权威来源。
		s.Title = truncate(cliCustom, 80)
	} else if cliAI != "" {
		s.Title = truncate(cliAI, 80)
	}
	// 仍然没有标题就**留空**，不要拿文件名（= 会话 id）兜底。
	//
	// 这里曾经写 `s.Title = strings.TrimSuffix(filepath.Base(path), ".jsonl")`，
	// 于是 UI 里出现了两种「显示 id」：
	//   ① 只发了图片/PDF 的对话——`extractText` 是空串，没有可命名的正文，
	//      标题就永久停在 UUID 上（`maybeGenerateTitle` 对空正文也直接返回，
	//      连自动标题都不会有）；
	//   ② 新对话发出首条消息后的那个窗口——CLI 还没把首条 user 行写进 jsonl，
	//      摘要扫不到正文，`watchFirstTranscript` 恰好在此时广播列表变更，
	//      侧栏就从「新对话」闪一下 UUID 再变成标题。
	// 空串的含义是明确的（「还没有标题」），由前端决定占位文案：
	// 有内容但没有文字可命名 →「未命名」，一条消息都没有 →「新对话」。
	return s
}

// TitleMessages 返回一份转录里可用于生成标题的人类消息正文，按时间顺序。
//
// 过滤规则与 summarize 的标题口径一致：sidechain / meta、本地命令回显、中断标记、
// 后台任务通知、附图注解、压缩续接提示都不算「人说的话」。budget 是累计正文的
// 字节上限；超过时返回 truncated=true，调用方应保留旧标题（与 DSH 的
// maxInputBytes 行为一致：不截断输入）。cliTitle 是转录里 CLI 自己写的名字
// （custom-title 优先于 ai-title）；非空表示这条对话已经有权威标题，自动标题
// 不应再覆盖它。
func TitleMessages(projectsDir, id string, budget int) ([]string, string, bool, error) {
	if !validSessionID(id) {
		return nil, "", false, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, "", false, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, "", false, err
	}
	defer f.Close()

	var out []string
	var cliCustom, cliAI string
	total := 0
	lines := 0
	truncated := false
	err = scanLines(f, 4<<20, func(line []byte) bool {
		// 与列表摘要取标题同一个上限：长对话不会因为「正文没到 4KB」而把整份
		// 转录读一遍。标题只是尽力而为，前缀 + 当前消息已经足够。
		lines++
		if lines > maxTitleScanLines {
			return false
		}
		var l transcriptLine
		if json.Unmarshal(line, &l) != nil {
			return true
		}
		if l.CustomTitle != "" {
			cliCustom = l.CustomTitle
		}
		if l.AiTitle != "" {
			cliAI = l.AiTitle
		}
		if l.IsSidechain || l.IsMeta {
			return true
		}
		text, ok := titleEligibleUserText(l)
		if !ok {
			return true
		}
		if budget > 0 && total+len(text) > budget {
			truncated = true
			return false
		}
		out = append(out, text)
		total += len(text)
		return true
	})
	if err != nil {
		return nil, "", false, err
	}
	cliTitle := cliCustom
	if cliTitle == "" {
		cliTitle = cliAI
	}
	return out, cliTitle, truncated, nil
}

// titleEligibleUserText 取出「可以拿来当标题输入」的 user 行正文。
//
// 与 summarize 里那串过滤是同一口径（同一份转录、同一批注入行）。这里不再数
// 消息数，只关心正文，所以 tool_result / 纯图片行（extractText 为空）直接跳过。
func titleEligibleUserText(l transcriptLine) (string, bool) {
	if l.Type != "user" {
		return "", false
	}
	if isInjectedUserRow(l.IsCompactSummary, l.IsVisibleInTranscriptOnly) {
		return "", false
	}
	text := extractText(l.Message.Content)
	// `/goal <条件>` 先还原成用户敲的那句话（与 summarize 同一份名单）：不还原的话
	// every-prompt 节奏下这条对话永远拿不到条件原文当标题输入。
	if restored, ok := userInputCommandText(text); ok {
		return restored, true
	}
	if isLocalCommandEcho(text) || isInterruptMarker(text) || isTaskNotification(text) || isImageAnnotation(text) {
		return "", false
	}
	text = stripContinuation(text)
	if text == "" {
		return "", false
	}
	return text, true
}

// userRowText 判定一行是不是「用户自己说的话」，并给出它的正文（可能为空串）。
//
// **与 `titleEligibleUserText` 的区别只有一条**：只发了图片 / 附件、没有文字的那条
// 提问也算用户说的话（正文是空串）。两件事的判据本来就该分开：
//   - 标题需要正文，没文字就没法当标题 → `titleEligibleUserText` 返回 false；
//   - 时间只需要「他说了话」这个事实 → 这里返回 true，调用方照样推进时间戳。
//
// 反过来 `tool_result` 必须返回 false：它也是 user 行、`extractText` 也是空串，
// 但它是工具回包，不是人说的（实测一份真实转录里 tool_result 占 user 行的 97%，
// 按它推进时间就等于按「模型调到第几个工具」排序）。
func userRowText(l transcriptLine) (string, bool) {
	if l.Type != "user" {
		return "", false
	}
	if isInjectedUserRow(l.IsCompactSummary, l.IsVisibleInTranscriptOnly) {
		return "", false
	}
	text := extractText(l.Message.Content)
	if restored, ok := userInputCommandText(text); ok {
		return restored, true
	}
	if isLocalCommandEcho(text) || isInterruptMarker(text) || isTaskNotification(text) || isImageAnnotation(text) {
		return "", false
	}
	text = stripContinuation(text)
	if text != "" {
		return text, true
	}
	// 走到这里只有两种可能：正文抽不出文字（图片 / 附件提问），或者只有 tool_result。
	// 后者不是人说的话——按内容块类型分开，不要按「文本为空」一刀切。
	if hasToolResultOnly(l.Message.Content) {
		return "", false
	}
	return "", true
}

// CleanUserSearchText 返回一条 user 行里供历史搜索索引的正文。
//
// 过滤口径与标题 / 回放共用同一批判据：sidechain / meta 由调用方先挡，
// 这里挡压缩续接提示、本地命令回显、中断标记、后台任务通知与附图注解；
// `/goal` 包装行按 userInputCommandText 还原成用户敲的那句话。
func CleanUserSearchText(compactSummary, transcriptOnly bool, content json.RawMessage) string {
	if isInjectedUserRow(compactSummary, transcriptOnly) {
		return ""
	}
	text := extractText(content)
	if restored, ok := userInputCommandText(text); ok {
		return restored
	}
	if isLocalCommandEcho(text) || isInterruptMarker(text) || isTaskNotification(text) || isImageAnnotation(text) {
		return ""
	}
	return stripContinuation(text)
}

// IsSyntheticAssistantMessage 判断一条 assistant 行是不是 CLI 合成的空回复
// （`No response requested.`），搜索索引不收录它。
func IsSyntheticAssistantMessage(model string, content json.RawMessage) bool {
	return isSyntheticEmptyReply(model, content)
}

// hasToolResultOnly 报告这一行的内容块是不是**只有** tool_result（工具回包）。
//
// 混排（`tool_result` + `text`）按「有文字」处理：那种形状是 CLI 把工具回包与
// 用户/系统追加的一句话写进了同一行，里面确实有要给人看的话。
func hasToolResultOnly(raw json.RawMessage) bool {
	var blocks []struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return false
	}
	if len(blocks) == 0 {
		return false
	}
	for _, b := range blocks {
		if b.Type != "tool_result" {
			return false
		}
	}
	return true
}

// scanLines 逐行读取并回调 fn；fn 返回 false 时停止。
//
// 单行超过 limit 时只丢弃这一行、继续读后面的行。原先用 bufio.Scanner：
// 一条带 base64 图片的 tool_result 或一次大文件 Read 就能让某行超过 8MB，
// Scanner 直接返回 ErrTooLong，整次回放变成 500 —— 明明只有一行读不了。
func scanLines(r io.Reader, limit int, fn func(line []byte) bool) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var buf []byte
	dropping := false
	for {
		chunk, err := br.ReadSlice('\n')
		if len(chunk) > 0 {
			switch {
			case dropping:
				// 超长行的剩余部分，直接丢。
			case len(buf)+len(chunk) > limit:
				buf = nil
				dropping = true
			default:
				buf = append(buf, chunk...)
			}
		}
		switch {
		case err == nil:
			line := bytes.TrimRight(buf, "\r\n")
			if !dropping && len(line) > 0 && !fn(line) {
				return nil
			}
			buf = nil
			dropping = false
		case errors.Is(err, bufio.ErrBufferFull):
			// 这一行还没读完，继续。
		case errors.Is(err, io.EOF):
			if !dropping && len(buf) > 0 {
				_ = fn(bytes.TrimRight(buf, "\r\n"))
			}
			return nil
		default:
			return err
		}
	}
}

// extractText 从 content（字符串或内容块数组）里取出纯文本。
func extractText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		return strings.TrimSpace(str)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err == nil {
		var sb strings.Builder
		for _, b := range blocks {
			if b.Type == "text" && b.Text != "" {
				if sb.Len() > 0 {
					sb.WriteByte(' ')
				}
				sb.WriteString(b.Text)
			}
		}
		return strings.TrimSpace(sb.String())
	}
	return ""
}

// localCommandEchoRE 与前端 lib/normalize.ts 的规则保持一致：整条消息只由
// `<local-command-*>` / `<command-*>` 标签组成时才算本地命令回显。
var localCommandEchoRE = regexp.MustCompile(`(?s)^<(local-command-(?:stdout|stderr|caveat)|command-(?:name|message|args))[\s\S]*</(local-command-(?:stdout|stderr|caveat)|command-(?:name|message|args))>$`)

// isLocalCommandEcho 判断一条 user 文本是否是本地斜杠命令的回显。
func isLocalCommandEcho(text string) bool {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "<") {
		return false
	}
	return localCommandEchoRE.MatchString(t)
}

// commandNameRE / commandArgsRE 从斜杠命令的包装行里取出名字与参数。
//
// CLI 把**所有**斜杠命令都写成同一种 user 行：
//
//	<command-name>/goal</command-name>
//	<command-message>goal</command-message>
//	<command-args>找1篇新闻</command-args>
var (
	commandNameRE = regexp.MustCompile(`<command-name>\s*/?([^<\s]+)\s*</command-name>`)
	commandArgsRE = regexp.MustCompile(`(?s)<command-args>(.*?)</command-args>`)
)

// userInputCommands 是「用户输入本身就是内容」的斜杠命令名单。
//
// 与前端 `lib/transcriptRows.USER_INPUT_COMMANDS` 是同一份，**两边都要改**。
// 判据是「界面上有没有等价入口」：`/model`、`/clear`、`/compact` 都有，敲的那句
// 没有信息量，继续按回显丢掉；`/goal <条件>` 没有——条件原文只有这里一份。
//
// 后端为什么也要这份：`summarize` 的标题口径是「首条 user 行的正文」，而 `/goal`
// 的包装行整条被 `isLocalCommandEcho` 跳过，于是这条对话在列表里没有标题。
// 自动标题（`maybeGenerateTitle`）失败时（实测 2.1.337 + 中转：`max_tokens`
// 截断、5 秒超时各出现过）就只剩空标题 → 前端显示「未命名」，而刷新前侧栏用的是
// 本地消息流里那条已经还原过的气泡。两份口径必须一致。
var userInputCommands = map[string]bool{"goal": true}

// userInputCommandText 把包装行还原成 `/x y`；不是名单里的命令时返回 ok=false。
//
// 与前端 `userSlashCommandText` 同一份名单、同一条还原规则（`/x` + 参数）。**但这里
// 多一道「整条消息必须就是那个包装行」**（`localCommandEchoRE` 兜住）：用户正文里
// 顺口贴了一段命令回显、后面接着自己的话时，那是一条正常提问，该原样当标题，
// 不该被还原成一条斜杠命令。前端不需要这道判定——它那边同一条消息里还有用户自己
// 的文字，`applyUser` 的正文分支本来就会把它当普通气泡显示。
func userInputCommandText(text string) (string, bool) {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "<") {
		return "", false
	}
	m := commandNameRE.FindStringSubmatch(t)
	if m == nil || !userInputCommands[m[1]] {
		return "", false
	}
	// 包装行必须占满整条消息（见上面的函数注释）。
	if !localCommandEchoRE.MatchString(t) {
		return "", false
	}
	name := m[1]
	if a := commandArgsRE.FindStringSubmatch(t); a != nil {
		if args := strings.TrimSpace(a[1]); args != "" {
			return "/" + name + " " + args, true
		}
	}
	return "/" + name, true
}

// interruptMarkerRE 与前端 lib/normalize.ts 的规则保持一致：回合被中断时 CLI 会往
// 转录里写一条合成的 user 行（`[Request interrupted by user]`，工具执行中是
// `[Request interrupted by user for tool use]`，进程/会话被结束时是
// `[Request interrupted: …]` / `[Agent call interrupted: …]`）。
var interruptMarkerRE = regexp.MustCompile(`^\[(?:Request interrupted|Agent call interrupted)(?: by user|:)[^\]]*\]$`)

// isInterruptMarker 判断一条 user 文本是否是 CLI 的中断标记。
//
// 它不是用户说的话：既不该计入消息数，更不能当会话标题——否则「先中断、再发消息」
// 的对话在列表里会叫 “[Request interrupted by user]”。
func isInterruptMarker(text string) bool {
	return interruptMarkerRE.MatchString(strings.TrimSpace(text))
}

// isSyntheticEmptyReply 判断一条 assistant 行是不是 CLI 那句「没有需要回答的东西」
// 的合成回答（`model: "<synthetic>"` + 正文 `No response requested.`）。
//
// 实测 2.1.346：用户中断一轮 → 进程被重启（换档位 / 空闲回收 / 手动重开）→ 再发
// 一条消息，CLI 在 resume 之后、回答之前往转录里写这一行（usage 全 0、
// `madeBy: "other"`）。它**从不下发实时流**，所以前端只会在「刷新 / 重开对话」的
// 转录回放里见到它——正是用户报的「刷新之后冒出一句 No response requested.」。
//
// 判据带 `model == "<synthetic>"`，且**整条消息只有这一个正文块**：真正的回答里
// 恰好是这句话时照常显示；带 thinking / tool_use 的合成行不是这一种。
// 前端 `lib/normalize/assistant.ts` 的 `isSyntheticEmptyReply` 是同一份规则，两边都要改。
func isSyntheticEmptyReply(model string, content json.RawMessage) bool {
	if model != "<synthetic>" || len(content) == 0 {
		return false
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	// 字符串形态的 content 不是这种行（这条恒为内容块数组）。
	if err := json.Unmarshal(content, &blocks); err != nil {
		return false
	}
	if len(blocks) != 1 || blocks[0].Type != "text" {
		return false
	}
	return strings.TrimSpace(blocks[0].Text) == "No response requested."
}

// taskNotificationRE 匹配 CLI 注入的后台任务通知。
//
// 后台命令 / 子代理结束时，CLI 会往对话里写一条**普通 user 行**（`isMeta` 是
// null，不是 true，所以绕过了 sidechain/meta 过滤）：
//
//	<task-notification>
//	<task-id>…</task-id><status>killed</status><summary>…</summary>
//	…
//	</task-notification>
//
// 它既不是用户说的话，也不该算一条消息、更不能当会话标题。前端 `lib/normalize.ts`
// 的 `isTaskNotification` 是同一条规则的镜像（两边都要改）。
//
// 只认「整条消息就是这一个块」：用户正文里顺口贴了这段 XML 时前后还有自己的文字，
// 不会命中。
var taskNotificationRE = regexp.MustCompile(`(?s)^<task-notification>\s*<task-id>[\s\S]*</task-notification>$`)

// isTaskNotification 判断一条 user 文本是否是 CLI 注入的后台任务通知。
func isTaskNotification(text string) bool {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "<task-notification>") {
		return false
	}
	return taskNotificationRE.MatchString(t)
}

// imageAnnotationRE 匹配 CLI 给附图加的坐标系注解（整条消息就是注解，可能连着几个）。
//
// 用户发图 / 模型 Read 一张图时，CLI 会额外写一行
//
//	[Image: source: /tmp/…/1.png]
//	[Image: original 2748x1542, displayed at 2000x1122. Multiply coordinates by 1.37 to map to original image.]
//
// 把尺寸与换算系数告诉模型。转录里这一行带 `isMeta: true`，`scanTranscript` 已经丢掉；
// 但**实时流上的同一帧没有 isMeta**（实测 2.1.330），前端 `lib/normalize.ts` 的
// `isImageAnnotation` 是同一条规则的镜像（两边都要改）。
//
// 只认「整条消息就是这些注解」：用户自己打一句以 `[Image:` 开头的话时后面还有正事，
// 且不会恰好以注解格式收尾。
var imageAnnotationRE = regexp.MustCompile(
	`^(?:\[Image: (?:source: [^\]]+|original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.)\])+$`,
)

// isImageAnnotation 判断一条 user 文本是否只是 CLI 加的附图注解。
func isImageAnnotation(text string) bool {
	t := strings.TrimSpace(text)
	if !strings.HasPrefix(t, "[Image:") {
		return false
	}
	return imageAnnotationRE.MatchString(t)
}

// isInjectedUserRow 判断一条 user 行是不是上下文压缩后 CLI 塞回上下文的续接提示。
//
// 压缩完成后 CLI 把摘要写成一条 **user 行**（`isCompactSummary: true`，转录里还多一个
// `isVisibleInTranscriptOnly: true`）：它只该出现在模型上下文里，不该当成用户说的话。
// 认不出来的后果是列表里那一行的标题变成
//
//	This session is being continued from a previous conversation that ran out of…
//
// 消息数也多一格。前端 `lib/continuation.ts` 是同一条规则的镜像（两边都要改）。
func isInjectedUserRow(compactSummary, transcriptOnly bool) bool {
	return compactSummary || transcriptOnly
}

// continuationPrefix 是续接提示的固定开头（与前端 lib/continuation.ts 一致）。
const continuationPrefix = "This session is being continued from a previous conversation"

// stripContinuation 去掉「续接提示 + 用户那句话」拼在一起时前面的摘要。
//
// 压缩正好赶上用户发消息时，CLI 把两者拼成同一条 user 行的正文，这时不能整条丢掉
// （用户的提问在末尾）。认不出结尾时按整条丢弃：宁可少显示一句提问，也不要把 16KB
// 英文摘要当气泡画出来。
func stripContinuation(text string) string {
	if !strings.HasPrefix(text, continuationPrefix) {
		return text
	}
	// 三种收尾语（见前端 CONTINUATION_TRAILERS），取最靠后的那一个。
	last := -1
	for _, tail := range []string{
		"may already have happened in them.",
		"as if the break never happened.",
		"read only in the terminal session where it was written. If you need details from the earlier conversation, ask the user.",
	} {
		if i := strings.LastIndex(text, tail); i >= 0 {
			if end := i + len(tail); end > last {
				last = end
			}
		}
	}
	if last < 0 {
		return ""
	}
	return strings.TrimSpace(text[last:])
}

func truncate(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// ErrTranscriptNotFound 表示按 id 找不到转录文件。
var ErrTranscriptNotFound = errors.New("history: 找不到该对话的转录")

// Injection 是一条「上下文注入」的摘要（转录里的 `type:"attachment"` + `rendered`）。
//
// **只有元数据，没有正文**：CLI 把每次拼 prompt 塞进去的东西都写成一条 attachment，
// `rendered[0].content` 就是那段正文（实测 2.1.337，与 `api-request-blob` 里的真实
// message 逐字一致）。但它的量很大——单条 `instructions`（AGENTS.md 全文）15 KB、
// `hook_additional_context` 最大 100 KB，一份转录去重后中位仍有 **279 KB**（实测 195 份）。
// 正文进不了 `Lines`（那会把用户的对话挤出 20k 行 / 16MB 的回放窗口，而窗口是
// **从头部剪**的），展开时另走 `GET /api/history/injection-body`。
//
// 界面上它是**过程组的一类**（对齐 DSH 的 `ProcessActivity` 里的 `context`）：
// 一整组里只有注入时组头说「已注入上下文」，混在工具调用里则是透明的。
//
// **Row 的坐标系与 `Transcript.Rows` 相同**（物理行号，含被过滤的行）：摘要与
// 回放行一一对应，前端按 row 把它们插回原位。只给 row 不给下标，理由见 `Rows` 的注释。
type Injection struct {
	// Row 是这条注入在 jsonl 里的物理行号（与 `Rows` 同一套坐标系）。
	Row int `json:"row"`
	// Type 是 attachment 的类型（`environment` / `skill_listing` / `instructions` …）。
	Type string `json:"type"`
	// Role 是这条注入在线上落在哪个角色里（`system` / `user`）；空表示 CLI 没写。
	//
	// 它决定「这是系统侧提醒还是塞进用户消息里的东西」：`instructions` 的 role 是
	// `user`，而它的正文是整份 AGENTS.md——渲染时**绝不能**画成用户气泡。
	Role string `json:"role,omitempty"`
	// Size 是 `rendered` 正文的字节数（不是整行 JSON：整行还含 CLI 自己的记账字段，
	// 会大 2–3 倍，那个数字对用户没有意义）。
	Size int `json:"size"`
	// Names 是这条注入**自己写着的**结构化名单（不从正文里解析）。
	//
	// 只有界面上**单独成行**的三类才带它——因为它们各自有可读的实体名，
	// 而不是只有一句「注入了 8 KB」：
	//
	//   - `mcp_instructions_delta` → `addedNames`：连上了哪几个 MCP 服务；
	//   - `skill_listing`         → `names`：装了哪几个技能；
	//   - `instructions`          → `files[].path`：载入了哪几份 AGENTS.md。
	//
	// 其余类型（`environment` / `date` / `task_reminder` / `agent_listing_delta` …）
	// 界面上**完全不渲染**，见前端 `lib/injection`。
	Names []string `json:"names,omitempty"`
}

// InjectionSet 是一轮里的注入清单，只回**新增的那部分**。
//
// 为什么按轮打包而不是逐条：CLI 对没变的注入**不重写**（下一次 `api-request` 带
// `base` 指向上一次的 shape），实测 714 个后续轮里 **60% 一条 attachment 都没有**。
// 逐条下发时前端无法区分「这一轮没有注入」与「还没读到」，只能按轮给一个明确的空集。
//
// `Added` 为空就是「本轮沿用上一轮的上下文，没有新增」——这是最常见的形态，
// 界面据此不画任何东西。
type InjectionSet struct {
	// Turn 是这一轮的序号（0 基，按 user 行切）。前端拿它对齐到消息流里的轮次。
	Turn int `json:"turn"`
	// Added 是这一轮新写入的注入摘要（可能为空）。
	Added []Injection `json:"added,omitempty"`
}

// InjectionBody 是一条注入的正文（按物理行号取）。
//
// **只有展开时才拉**：正文的量很大（`instructions` 是整份 AGENTS.md、
// `hook_additional_context` 实测 101 KB），随转录一起下发会让每次打开对话多传几百 KB
// ——而绝大多数展开操作都不会发生。所以摘要随转录走、正文按行号现取。
type InjectionBody struct {
	// Row 是这条注入的物理行号（与 `Injection.Row` 同一个坐标系）。
	Row int `json:"row"`
	// Type 是 attachment 的类型名。
	Type string `json:"type"`
	// Role 是线上落在哪个角色里（`system` / `user`）。
	Role string `json:"role,omitempty"`
	// Text 是 `rendered` 的正文（多块按原顺序拼接）。
	Text string `json:"text"`
	// Truncated 表示正文超长被截断（`Total` 是截断前的字符数）。
	Truncated bool `json:"truncated,omitempty"`
	Total     int  `json:"total,omitempty"`
	// Files 是这条注入**涉及的文件路径**（`instructions` 才有：它一次载入多份
	// AGENTS.md）。「注入了哪几个文件」比「注入了多少字节」有用得多。
	Files []string `json:"files,omitempty"`
}

// Transcript 是一次对话的原始事件行，供前端按与实时 CLI 相同的
// normalize 逻辑回放。Lines 已过滤 sidechain / meta 行，按原始顺序排列。
type Transcript struct {
	ID        string            `json:"id"`
	Cwd       string            `json:"cwd,omitempty"`
	Lines     []json.RawMessage `json:"lines"`
	Truncated bool              `json:"truncated,omitempty"`
	// Rows 与 `Lines` **一一对应**：`Rows[i]` 是 `Lines[i]` 在 jsonl 文件里的物理行号
	// （0 基，数的是**所有**行，包括被过滤掉的 sidechain / meta）。
	//
	// 为什么不能拿 `Lines` 的下标当行号：两者差别很大——实测一条真实对话 3427 行
	// 物理行只回放 1397 条（过滤掉 sidechain、meta 与非白名单类型），同一个位置
	// 在两套坐标系里差了 2.45 倍。而「从这条回答处分叉」要把**磁盘上的行**截断到
	// 那一行（`POST /api/conversations/fork` 的 `at_seq`），按回放下标传的话，
	// 前端点「从这条回复分叉」得到的是完全不相干的一段历史（踩过：点第 12 行的
	// 分叉按钮，出来的是文件开头第 12 行的内容）。
	//
	// 少一次转换就少一处出错的机会，所以由后端直接给出，不让前端猜。
	Rows []int `json:"rows,omitempty"`
	// Subagents 是本次对话的子代理状态（`subagents/*.meta.json` 的摘要）。
	//
	// 主转录里**没有** `system/task_*` 行，后台子代理的结论只靠 `<task-notification>`
	// 那条 user 行；而被中断（TaskStop）的子代理**根本不写通知**——重开对话后它们
	// 就永远停在「运行中」，页头上一直转圈（踩过）。meta.json 的 `finished` 是唯一
	// 权威的收尾标记，所以随转录一起下发。
	Subagents []SubagentState `json:"subagents,omitempty"`
	// InterjectedUUIDs 是「哪些 user 行是插话」的 uuid 名单（宿主机记账）。
	//
	// 转录本身**没有任何字段能区分插话**：实测 2.1.330，`priority=now` 的消息与排队
	// 投递的消息在 jsonl 里字段完全相同（连 `queue-operation`、`turnPosition`、
	// `origin` 都一样）。所以这个事实只能在写 stdin 的那一刻、靠 CLI 的回显帧拿到
	// （见 session.KindInterjection），落到 `<session>/interjections.jsonl`，回放时取回。
	//
	// 老会话没有这份文件时为空——那时插话会被当成新一轮（宁可少认，也不要把两轮
	// 折成一整轮、把上一轮的回答藏掉）。
	InterjectedUUIDs []string `json:"interjected_uuids,omitempty"`
	// InjectionSets 是本次对话**按轮分组**的上下文注入清单（见 `InjectionSet`）。
	// **与 `Lines` / `Rows` 彼此独立**——它们各用各的坐标系，但都只是「读一遍这份
	// jsonl」的副产物。
	//
	// 不进 `Lines` 的两个理由：正文体积（会把对话挤出回放窗口）、行号一一对应的
	// 约束（插进去就得同时改 `Rows`，那是分叉按钮定位的命根子）。
	//
	// 按轮打包而不是给一个大列表：CLI 对没变的注入**不重写**，60% 的后续轮一条
	// attachment 都没有。逐条下发时前端分不清「这一轮没注入」与「还没读到」。
	InjectionSets []InjectionSet `json:"injection_sets,omitempty"`
	// Turns 是**整份对话**的轮清单（对齐 DSH 的 `turnOutline`）。
	//
	// 与 `Lines` 的关系：`Lines` 可能只是尾部窗口（见 `Before`），而轮清单永远是整份
	// 的——没有它，分页之后刻度条与「跳到某一轮」就只能看见已加载的那几轮，用户
	// 会以为更早的对话不存在。
	//
	// **比 `Lines` 更早的轮也要在里面**：清单只带预览（提问首行 / 回答首行，各有
	// 字符上限），体积与轮数线性相关（实测 50 轮约 6 KB），换掉的是「整份转录」。
	Turns []TurnOutline `json:"turns,omitempty"`
	// Usage 是**整份**转录的累计用量，与 `Lines` 的窗口无关。
	//
	// 与 `Turns` 同一个理由：回放是分页的（默认最近 8 轮），而「这条对话一共花了
	// 多少 token」必须覆盖整份。让前端拿一页去算会话总量，得到的只是零头——
	// 实测一条真实对话整份 105.3M、8 轮窗口 30.6M，界面上显示的累计因此掉了三分之二。
	//
	// 一次请求都没有时省略（不是 0）：前端据此走「没有这个字段」的老路，不显示累计。
	Usage *UsageState `json:"usage,omitempty"`
	// AgentCalls 是整份转录里所有 `Agent` / `Task` 调用（含**启动失败**的）。
	//
	// 不直接下发（字段是内部用的），由 `LoadTranscriptPage` 拿去和 `subagents/`
	// 那份清单合并——失败的那些没有转录目录，只有这里能知道它们存在过。
	AgentCalls []agentCallRef `json:"-"`
	// AgentOutcomes 是整份转录里每条 `<task-notification>` 给出的结论（键是 task-id）。
	//
	// 同样不直接下发：由 `LoadTranscriptPage` 并进 `Subagents[].Status`。它落在哪一页
	// 是随机的，而结论必须与分页无关（见 `SubagentState.Status`）。
	AgentOutcomes map[string]agentOutcome `json:"-"`
	// MoreBefore 表示 `Lines` 前面还有**没下发的可回放行**：「加载更早」的开关。
	//
	// **判据是「窗口被裁过」，不是「首行物理行号 > 0」**（见 window.go 的 `moreBefore`）：
	// 文件开头那几条记账行（`api-request-route` / `queue-operation`）回放时整类过滤，
	// 单轮对话也会因此长出「加载更早」按钮，点下去只有一份空页。
	MoreBefore bool `json:"more_before,omitempty"`
	// FirstSeq 是 `Lines[0]` 在**整份回放序列**里的序号（0 基）。
	//
	// 窗口从中间开始时它不为 0。前端拿 `TurnOutline.Seq - FirstSeq` 换算成窗口内
	// 下标（`Seq` 与它同一套坐标系，见 `TurnOutline`）。老后端不返回它 → 前端按 0
	// 处理，那时整份下发、两者本来相等。
	FirstSeq int `json:"first_seq,omitempty"`
	// FirstRow 是 `Lines[0]` 的物理行号；下一页的 `before` 游标就用它。
	//
	// **不直接用 `Rows[0]` 是有意的**：`Rows` 是可选字段（老后端没有），而游标不能
	// 因此退化成 0（那会让「加载更早」永远停在第一页、无限重复同一段）。
	FirstRow int `json:"first_row,omitempty"`
}

// TurnOutline 是轮清单里的一条：整份对话里每一轮都要有，**不管它的行有没有下发**。
//
// 字段刻意只留「跳转与预览」用得上的：`Seq` 是这一轮第一个可回放行在**整份转录
// 坐标系**里的下标（0 基，与 `Transcript.Rows` 同一套语义，但不含被过滤的行号——
// 它是回放序号，不是物理行号），`Row` 是物理行号（分页游标与分叉都用它）。
type TurnOutline struct {
	// Index 是轮号（0 基，按轮首 user 行数）。
	Index int `json:"index"`
	// Seq 是这一轮在**完整回放序列**里的起始下标：前端拿它当「跳到这一轮」的目标。
	//
	// **不是 `Lines` 的下标**：分页之后 `Lines` 从中间开始，两者的偏移差就是
	// `Lines[0]` 的 `Seq`。前端用 `Seq - firstSeq` 换算成窗口内的位置。
	Seq int `json:"seq"`
	// Row 是这一轮轮首行在 jsonl 里的**物理行号**（0 基）。
	//
	// 分页游标用它：`before` 传「上一页第一轮的 Row」，后端就从那一行往前取。
	// 用物理行号而不是回放序号，是因为后端必须能在不重建整份回放的前提下找到切点。
	Row int `json:"row"`
	// Prompt 是提问的首行摘要（空白折叠、50 字符上限），没有可读提问时为空串
	// （只发了图片的轮、纯命令回显的轮）。
	Prompt string `json:"prompt,omitempty"`
	// Reply 是这一轮**最后一条带正文的助手消息**的首行摘要（120 字符上限）。
	// 轮还在跑或者被中断、没有任何正文时为空串。
	Reply string `json:"reply,omitempty"`
	// Tools / Subagents 是这一轮的**工具调用次数**与**子代理个数**。
	//
	// 为什么要后端算：轨迹面板按 `Lines` 切轮，而分页时窗口外那几轮一条行都没有
	// ——界面于是显示「3 次工具 · 3 个子代理」却一行步骤都列不出来（用户截图报的
	// 就是这个：计数有、步骤空、全 `+0ms`）。这两个数是整份扫描的副产物，
	// 与窗口无关，所以由这里给。
	//
	// **口径**：`Tools` 数的是 `tool_use` 块（同一轮里重复调同一个工具算多次）；
	// `Subagents` 数的是 `Agent` / `Task` 调用（与前端 `subagentsOnly` 同一判据）。
	Tools     int `json:"tools,omitempty"`
	Subagents int `json:"subagents,omitempty"`
}

// interjectionsFile 是插话记账文件的名字，与转录同目录（`<project>/<session>/`）。
const interjectionsFile = "interjections.jsonl"

// interjectionRecord 是 interjections.jsonl 的一行。
type interjectionRecord struct {
	UUID string `json:"uuid"`
	At   string `json:"at,omitempty"`
}

// AppendInterjection 往 `<project>/<id>/interjections.jsonl` 追加一条插话记录。
//
// 由网关在收到 session.KindInterjection 时调用。**只追加、不重写**：这条链路很热
// （每条插话一次），重写整份文件没必要，而且转录本身也是追加的。
//
// 失败只返回错误、不影响会话：最坏情况是这次插话在回放时被当成新一轮。
func AppendInterjection(projectsDir, id, uuid string) error {
	if !validSessionID(id) || strings.TrimSpace(uuid) == "" {
		return nil
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return err
	}
	dir := filepath.Join(filepath.Dir(path), id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, interjectionsFile), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	b, _ := json.Marshal(interjectionRecord{UUID: uuid, At: time.Now().UTC().Format(time.RFC3339Nano)})
	if _, err := f.Write(append(b, '\n')); err != nil {
		return err
	}
	return nil
}

// loadInterjections 读回插话 uuid 名单；文件不存在时返回空（老会话的常态）。
func loadInterjections(projectDir, sessionID string) []string {
	f, err := os.Open(filepath.Join(projectDir, sessionID, interjectionsFile))
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []string
	seen := make(map[string]bool)
	_ = scanLines(f, 64<<10, func(line []byte) bool {
		var rec interjectionRecord
		if json.Unmarshal(line, &rec) != nil {
			return true
		}
		id := strings.TrimSpace(rec.UUID)
		if id == "" || seen[id] {
			return true
		}
		seen[id] = true
		out = append(out, id)
		return true
	})
	return out
}

// SubagentState 是子代理收尾状态的摘要，只带前端回放要用的字段。
type SubagentState struct {
	AgentID string `json:"agent_id"`
	// ToolUseID 是发起它的那次 Agent 调用——前端靠它把状态折回对应的工具卡片。
	ToolUseID   string `json:"tool_use_id,omitempty"`
	Description string `json:"description,omitempty"`
	// Finished 表示这个子代理**已经不会再产出内容了**。
	//
	// 两个来源取或：`meta.json` 的 `finished`（claude 正常收尾时写）与转录尾部
	// （见 subagentEnded）。被 TaskStop 打断的子代理**不写 finished 也不写
	// <task-notification>**，只剩转录末尾那条 `[Request interrupted by user…]`，
	// 只看 meta 会把它永远留在「运行中」（截图复现过）。
	//
	// **收尾 ≠ 成功**：真实成败要看通知里的 status，拿不到时按「已结束但原因未知」
	// 处理，不能想当然地标成完成。
	Finished bool `json:"finished"`
	// Tokens 是这个子代理**最后一次请求**的 token 总量（prompt + output，CLI 的
	// `subagent_tokens` 口径），从它自己的转录里读出来。
	//
	// 为什么要从旁路转录补：后台子代理（`run_in_background`）的用量只出现在 stdout 的
	// `system/task_notification` 里，而写进主转录的那条 `<task-notification>` **不带
	// `<usage>`**（CLI 的模板只有 task-id / tool-use-id / task-type / output-file /
	// status / summary）。重启后主转录回放拿不到它，列表上的 token 就整条丢了。
	// 子代理自己的 jsonl 一直带着 assistant 消息的 `message.usage`，同源同口径。
	//
	// **它不是「花了多少」**：这是「最后一次请求的上下文有多大」，见 TotalTokens。
	Tokens int `json:"tokens,omitempty"`
	// TotalTokens 是这个子代理**累计消耗**的 token（每次请求的 prompt + output 求和，
	// 按 `message.id` 去重）。
	//
	// 与 `Tokens` 差一到两个数量级，两者回答的是不同问题：实测一份 97 次请求的审查
	// 子代理，最后一次请求 232K、累计 16.4M（**70 倍**）。子代理的上下文每轮都被重新
	// 读一遍，tokens 只反映最后一轮的窗口大小；要看「这个子代理干了多少活」必须用累计。
	//
	// CLI 自己没有这个数（`task_notification.usage.total_tokens` 也是最后一份快照），
	// 只能由我们整份扫它的转录。成本受 `subagentUsageCache` 兜着：文件没变（路径 +
	// mtime + size）就直接复用，实测 6.6MB / 220 行的一次全扫是 37ms。
	TotalTokens int `json:"total_tokens,omitempty"`
	// EndedAt 是子代理转录最后一行的时刻（unix 毫秒），用来在重启后算「跑了多久」。
	//
	// 后台子代理的 tool_result 只是启动回执，拿它当结束时刻会算出 0 秒；主转录里也
	// 没有 task_* 帧。转录尾部的时刻是磁盘上唯一还留着的收尾时间。
	EndedAt int64 `json:"ended_at,omitempty"`
	// Failed 表示这次 Agent 调用**根本没有起来**（CLI 直接回了 is_error）。
	//
	// 典型是并发子代理打满上限：`Concurrent subagent limit reached. …`。这种调用
	// **没有 agentId、没有转录目录**，所以按 `subagents/*.jsonl` 枚举永远找不到它
	// ——以前它只存在于主转录的那一行 tool_use 里，分页把它翻出窗口之后，页头的
	// 子代理列表就少一条（用户截图报的「子代理列表还是会缺东西」）。
	//
	// 有这条之后，前端可以从整份 `subagents` 里把它补成一张「失败」卡。
	Failed bool `json:"failed,omitempty"`
	// AgentCall 表示这一条确实是 `Agent` / `Task` 调用（而非后台命令）。
	//
	// 前端 `subagentsOnly` 靠它把「子代理」与「后台操作」分开；补建卡片时也需要它
	// ——只有 Agent 调用才该进页头那个列表。
	AgentCall bool `json:"agent_call,omitempty"`
	// Status 是 `<task-notification>` 里那句结论（completed / failed / stopped / killed …）。
	//
	// **为什么非得由后端给**：子代理的成败在磁盘上只有这一处（主转录没有 `system/task_*`
	// 行），而那条 user 行落在哪一页是随机的。翻出窗口之后前端只剩 `Finished`
	// 可用，而它是**收尾 ≠ 成功**的保守值——三个早就跑完的子代理全都显示成「已停止」、
	// 状态灯不是绿的（用户截图报的正是这个）。与用量、轮清单同一个道理：成败是整份
	// 文件的投影，不该随分页漂移。
	//
	// 原样下发、不在后端归一：状态词表（`NOTIFY_STATUS`）在实时与回放两条路径上共用
	// 前端那一张，多一份镜像就是又一次「两个说法」。
	Status string `json:"status,omitempty"`
	// StartedAt 是发起这次 Agent 调用的时刻（unix 毫秒，主转录那条 `tool_use` 的时刻）。
	//
	// 给补建的占位卡用：以前拿「这一页最后一行」当发起时刻，于是运行时长算成 0 秒
	// （截图里的 `41.7M/0s`）。真实时刻只有主转录里有。
	StartedAt int64 `json:"started_at,omitempty"`
}

// 回放上限：太长会把浏览器和 JSON 响应一起拖垮，只保留最近的一段。
var (
	maxTranscriptLines = 20000
	maxTranscriptBytes = 16 << 20
)

// LoadTranscript 按会话 id 找到转录并读取可回放的行（整份）。
//
// id 来自历史列表 / 对话元数据，只接受字母数字与 '-' '_'，不能拼路径。
//
// **整份**是「不分页」那条路：内部测试、导出、以及没有给窗口参数的调用方。前端打开
// 对话走的是 `LoadTranscriptPage`（只回尾部几轮）。
func LoadTranscript(projectsDir, id string) (Transcript, error) {
	return LoadTranscriptPage(projectsDir, id, ScanOptions{})
}

// LoadTranscriptPage 按 id 读一份转录，只回**尾部窗口**（见 `ScanOptions`）。
//
// 与 `LoadTranscript` 是同一个实现，区别只在窗口参数：`opts` 零值时两者完全等价，
// 所以不存在「分页路径与整份路径行为不一致」这类问题。
//
// **轮清单永远是整份**：即使 `PageTurns` 只给 3 轮，`Turns` 里也有全部轮，前端才能
// 从刻度条跳到还没加载的轮。
func LoadTranscriptPage(projectsDir, id string, opts ScanOptions) (Transcript, error) {
	if !validSessionID(id) {
		return Transcript{}, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return Transcript{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return Transcript{}, err
	}
	defer f.Close()
	// 主转录里丢掉 sidechain 行：子代理的消息不能混进主消息流。
	//
	// 图片外置的落点与会话旁路目录同级（`<project>/<session>/images/`），
	// 所以 `DeleteTranscript` 删会话目录时它们跟着走、`cloneSidecar` 分叉时跟着复制。
	//
	// **插话名单必须在扫之前读**：它参与轮切分（插话不新开一轮），而轮切分决定
	// 分页窗口装几轮。先扫后读的话，「窗口 8 轮里有一条插话」就会变成只有 7 轮真对话——
	// 用户报的正是「首屏 7 轮、发句话变 8、刷新又回 7」。
	interjected := loadInterjections(filepath.Dir(path), id)
	set := make(map[string]bool, len(interjected))
	for _, u := range interjected {
		set[u] = true
	}
	tr, err := scanTranscript(f, id, false, newImageStore(filepath.Join(filepath.Dir(path), id)), set, opts)
	if err != nil {
		return Transcript{}, err
	}
	tr.Subagents = mergeAgentCalls(subagentStates(filepath.Dir(path), id), tr.AgentCalls, tr.AgentOutcomes)
	tr.AgentCalls = nil
	tr.AgentOutcomes = nil
	tr.InterjectedUUIDs = interjected
	return tr, nil
}

// mergeAgentCalls 把「主转录里的 Agent 调用与任务通知」并进 `subagents/` 枚举出来的那份清单。
//
// 三件事：
//  1. **补上启动失败的那些**：它们没有转录目录（CLI 直接回 is_error，典型是并发
//     子代理打满上限），`subagentStates` 永远枚举不到。分页又常把它们翻出窗口，
//     于是页头的子代理列表少一条（用户截图报的「子代理列表还是会缺东西」）。
//  2. 给每条打上 `AgentCall` 标记：前端靠它区分「子代理」与「后台操作」。
//  3. **补上结论与发起时刻**：`<task-notification>` 那条 user 行落在哪一页是随机的，
//     翻出窗口之后前端只剩「已收尾」这个保守值，三个跑完的子代理全显示「已停止」。
//     见 `SubagentState.Status`。
//
// 有转录目录的那条：**状态以通知为准**（它是唯一说得出成败的地方），
// `finished` / 用量仍以转录为准（那份更完整）。没有转录目录的：按启动失败处理。
func mergeAgentCalls(states []SubagentState, calls []agentCallRef, outcomes map[string]agentOutcome) []SubagentState {
	byTool := make(map[string]int, len(states))
	byAgent := make(map[string]int, len(states))
	for i := range states {
		states[i].AgentCall = true
		if states[i].ToolUseID != "" {
			byTool[states[i].ToolUseID] = i
		}
		if states[i].AgentID != "" {
			byAgent[states[i].AgentID] = i
		}
	}
	for _, c := range calls {
		i, ok := byTool[c.toolUseID]
		if !ok && c.agentID != "" {
			// forked skill 的 meta.json 没有 toolUseId；靠 tool_result 的 agentId 认领。
			i, ok = byAgent[c.agentID]
		}
		if ok {
			if states[i].ToolUseID == "" && c.toolUseID != "" {
				states[i].ToolUseID = c.toolUseID
				byTool[c.toolUseID] = i
			}
			if states[i].Description == "" {
				states[i].Description = c.description
			}
			if states[i].StartedAt == 0 {
				states[i].StartedAt = c.startedAt
			}
			continue
		}
		// 没有转录目录：普通的 Agent 调用 = 根本没起来（并发上限等），按失败处理；
		// forked skill 是另一回事——CLI 跑了，只是转录文件不在（可能被清理），
		// 不能造一条失败卡。
		if c.forkedSkill {
			finished := true
			if o, ok := outcomes[c.agentID]; ok && o.status == "running" {
				finished = false
			}
			states = append(states, SubagentState{
				AgentID:     c.agentID,
				ToolUseID:   c.toolUseID,
				Description: c.description,
				Finished:    finished,
				AgentCall:   true,
				StartedAt:   c.startedAt,
			})
			byAgent[c.agentID] = len(states) - 1
			if c.toolUseID != "" {
				byTool[c.toolUseID] = len(states) - 1
			}
			continue
		}
		// **没有 agentId**（CLI 没给），前端靠 tool_use_id 认领卡片。
		states = append(states, SubagentState{
			ToolUseID:   c.toolUseID,
			Description: c.description,
			Finished:    true,
			Failed:      true,
			AgentCall:   true,
			StartedAt:   c.startedAt,
		})
	}
	// 结论按 task-id（= agentId）挂上去。通知早于/晚于 `subagents/` 目录出现都可能，
	// 所以这一步单独走一遍，不塞进上面的循环里。
	//
	// **没有匹配到 Agent 调用的通知直接丢掉**：同一种 `<task-notification>` 也发给
	// 后台命令与 MCP 调用，它们本来就不该出现在这份子代理清单里。
	if len(outcomes) == 0 {
		return states
	}
	byAgent = make(map[string]int, len(states))
	byToolID := make(map[string]int, len(states))
	for i := range states {
		if states[i].AgentID != "" {
			byAgent[states[i].AgentID] = i
		}
		if states[i].ToolUseID != "" {
			byToolID[states[i].ToolUseID] = i
		}
	}
	for taskID, o := range outcomes {
		// 先按 task-id（= agentId）认，认不到再按 tool_use_id——meta.json 没写出来
		// 时那条子代理可能没有 tool_use_id。两条身份键通知上都带着，取哪条都能认上。
		i, ok := byAgent[taskID]
		if !ok && o.toolUseID != "" {
			i, ok = byToolID[o.toolUseID]
		}
		if !ok {
			continue
		}
		if o.status != "" {
			states[i].Status = o.status
		}
	}
	return states
}

// LoadSubagentUsage 只取某个会话下各子代理的**累计消耗**与收尾状态。
//
// 为什么需要它：实时流里 CLI 只给「最后一次请求的上下文有多大」，真正的累计值
// 必须扫子代理转录。前端跑完一轮就重读整份主转录（几 MB / 20000 行）只为拿几个
// token 数太重，所以给一条只扫 `subagents/` 的轻量入口。
//
// 返回的是 `subagentStates` 的子集，字段名与转录里的 `subagents[]` 完全一致，
// 前端拿它喂同一个 `settleSubagents`。
func LoadSubagentUsage(projectsDir, id string) ([]SubagentState, error) {
	// 与兄弟函数同一条围栏：id 直接拼进路径，不校验就能把读路径带出 projects 目录
	// （LoadTranscriptPage / LoadSubagentTranscript / ImagePath / TranscriptPath
	// 都做了这件事，只有这里漏了）。
	if !validSessionID(id) {
		return nil, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, err
	}
	return subagentStates(filepath.Dir(path), id), nil
}

// subagentStates 读 <project>/<session>/subagents/ 下每个子代理的收尾状态。
//
// 以**转录文件**为准枚举（`agent-<id>.jsonl`），meta.json 只用来补 tool_use_id /
// 描述 / `finished`。只按 meta 枚举会漏掉没写出 meta 的那些：meta 是 claude 收尾时
// 才补全的，进程被杀、会话被回收、TaskStop 打断都可能只留下 jsonl——它们恰恰是最
// 需要「已结束」判定的（前端本来还挂在 running 上）。
//
// best-effort：目录不存在、单个文件坏掉都只跳过那一条，不能让整份转录读不出来。
func subagentStates(projectDir, sessionID string) []SubagentState {
	dir := filepath.Join(projectDir, sessionID, "subagents")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := make([]SubagentState, 0, len(entries))
	seen := make(map[string]bool, len(entries))
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasPrefix(name, "agent-") || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		agentID := strings.TrimSuffix(strings.TrimPrefix(name, "agent-"), ".jsonl")
		if !validAgentID(agentID) || seen[agentID] {
			continue
		}
		seen[agentID] = true
		var m SubagentMeta
		// meta 可能不存在或写了一半：读不到时结构体是零值，仍按转录判收尾。
		if b, err := os.ReadFile(filepath.Join(dir, "agent-"+agentID+".meta.json")); err == nil {
			_ = json.Unmarshal(b, &m)
		}
		path := filepath.Join(dir, name)
		tokens, endedAt := subagentTailStats(path)
		out = append(out, SubagentState{
			AgentID:     agentID,
			ToolUseID:   m.ToolUseID,
			Description: m.Description,
			Finished:    m.Finished || subagentEnded(path),
			Tokens:      tokens,
			TotalTokens: subagentTotalTokens(path),
			EndedAt:     endedAt,
		})
	}
	return out
}

// subagentUsageCache 缓存子代理转录的**累计**用量。
//
// 为什么要缓存：`TotalTokens` 必须整份扫（每行都得看），而子代理转录可以到 6.6MB /
// 220 行，一次 37ms。列表页与回放都会走到这里，一个会话里常有十几条子代理。
// 转录只会被追加，所以按「路径 + mtime + size」缓存；文件没变就直接复用。
//
// 与 `summaryCache` 是不同的东西：那份是主转录的列表摘要，键不同、生命周期也不同。
var subagentUsageCache = struct {
	mu sync.Mutex
	m  map[string]subagentUsageEntry
}{m: map[string]subagentUsageEntry{}}

type subagentUsageEntry struct {
	modTime time.Time
	size    int64
	total   int
}

// subagentTotalTokens 从子代理转录里算出**累计** token（每次请求求和）。
//
// 口径与 CLI 的 `subagent_tokens` 不同，这是刻意的：CLI 那个数是「最后一次请求的
// 上下文」（`task_progress.usage.total_tokens` 与结束通知都用它），而一个跑了 97 次
// 请求的审查子代理，最后一次 232K、累计 16.4M——拿前者当「消耗」会小看 70 倍。
//
// 去重按 `message.id`：流式阶段同一条消息会写多行（每行只带一个内容块），
// 累加会把同一次请求算好几遍。
//
// best-effort：读不到就返回 0（调用方按「没有这个数」处理，不拿 0 冒充真值）。
func subagentTotalTokens(path string) int {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	subagentUsageCache.mu.Lock()
	if e, ok := subagentUsageCache.m[path]; ok && e.size == info.Size() && e.modTime.Equal(info.ModTime()) {
		subagentUsageCache.mu.Unlock()
		return e.total
	}
	subagentUsageCache.mu.Unlock()

	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()

	seen := make(map[string]bool, 64)
	total := 0
	_ = scanLines(f, 8<<20, func(line []byte) bool {
		// 粗筛：绝大多数行是 user / attachment，先按两个子串跳过，
		// 省掉整行 JSON 解码（实测这份 6.6MB 的转录里只有 220 行是 assistant）。
		if !bytes.Contains(line, []byte(`"assistant"`)) || !bytes.Contains(line, []byte(`"usage"`)) {
			return true
		}
		var rec struct {
			Type    string `json:"type"`
			Message struct {
				ID    string `json:"id"`
				Usage *struct {
					Input       int `json:"input_tokens"`
					CacheCreate int `json:"cache_creation_input_tokens"`
					CacheRead   int `json:"cache_read_input_tokens"`
					Output      int `json:"output_tokens"`
				} `json:"usage"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &rec) != nil || rec.Type != "assistant" || rec.Message.Usage == nil {
			return true
		}
		if id := rec.Message.ID; id != "" {
			if seen[id] {
				return true
			}
			seen[id] = true
		}
		u := rec.Message.Usage
		total += u.Input + u.CacheCreate + u.CacheRead + u.Output
		return true
	})

	subagentUsageCache.mu.Lock()
	subagentUsageCache.m[path] = subagentUsageEntry{modTime: info.ModTime(), size: info.Size(), total: total}
	// 条目在删除对话时由 prunePathCache 清掉；其余时候不做后台清理——
	// 一个会话的子代理数量是个位到几十条，每条只有几个字段。
	subagentUsageCache.mu.Unlock()
	return total
}

// subagentTailStats 从子代理转录的尾部读两样东西：用量与收尾时刻。
//
//   - tokens：**最后一条带 usage 的 assistant 消息**的 `input + cache_creation +
//     cache_read + output`。这就是 CLI 的 `subagent_tokens` 口径（它取「最后一次请求」，
//     不是累加），所以与结束通知里的数字同源。
//   - endedAt：最后一条能解析出 `timestamp` 的行的时刻（unix 毫秒）。
//
// 只读文件尾部（64KB），几百 KB 的子代理转录不会整份进内存；被截断的半行直接丢掉。
// 任何一步失败都返回零值——调用方只在拿得到时补，不能因此读不出整份转录。
func subagentTailStats(path string) (tokens int, endedAt int64) {
	f, err := os.Open(path)
	if err != nil {
		return 0, 0
	}
	defer f.Close()
	const tailBytes = 64 << 10
	st, err := f.Stat()
	if err != nil {
		return 0, 0
	}
	offset := st.Size() - tailBytes
	if offset < 0 {
		offset = 0
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return 0, 0
	}
	buf, err := io.ReadAll(f)
	if err != nil {
		return 0, 0
	}
	// 从文件中间开始时，第一行多半是半截 JSON。
	if offset > 0 {
		if i := bytes.IndexByte(buf, '\n'); i >= 0 {
			buf = buf[i+1:]
		}
	}
	for _, line := range bytes.Split(buf, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var rec struct {
			Type      string `json:"type"`
			Timestamp string `json:"timestamp"`
			Message   struct {
				Usage *struct {
					Input       int `json:"input_tokens"`
					CacheCreate int `json:"cache_creation_input_tokens"`
					CacheRead   int `json:"cache_read_input_tokens"`
					Output      int `json:"output_tokens"`
				} `json:"usage"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &rec) != nil {
			continue
		}
		if ts, err := time.Parse(time.RFC3339Nano, rec.Timestamp); err == nil {
			endedAt = ts.UnixMilli()
		}
		if rec.Type != "assistant" || rec.Message.Usage == nil {
			continue
		}
		u := rec.Message.Usage
		// output 为 0 的是流式中间态/工具预填充，不是一次完成的请求。
		if u.Output <= 0 {
			continue
		}
		tokens = u.Input + u.CacheCreate + u.CacheRead + u.Output
	}
	return tokens, endedAt
}

// subagentEnded 判断一个子代理的转录是否已经收尾。
//
// `meta.json` 的 `finished` **不是唯一信号**：子代理被 TaskStop 打断时，claude
// 既不写 `finished`、也不写 `<task-notification>`，只在转录末尾留一条合成的
// `[Request interrupted by user]` / `… for tool use`。只看 meta 的话，这些被中断
// 的子代理重开对话后会永远停在「运行中」（实测复现）。
//
// 判据取「最后一条 user/assistant 行」：中断标记 → 收尾；assistant 的
// `stop_reason` 非空（`end_turn` / `tool_use` 之外的真收尾）→ 收尾。
// 只读文件尾部一段，不把整份子代理转录（可能几百 KB）读进内存。
func subagentEnded(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	const tailBytes = 64 << 10
	st, err := f.Stat()
	if err != nil {
		return false
	}
	offset := st.Size() - tailBytes
	if offset < 0 {
		offset = 0
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return false
	}
	buf, err := io.ReadAll(f)
	if err != nil {
		return false
	}
	lines := strings.Split(string(buf), "\n")
	// 从后往前找第一条真正的内容行（sidechain 文件里也有 queue-operation 之类）。
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			continue
		}
		// offset>0 时第一条可能是被截断的半行，解析失败就跳过。
		var rec struct {
			Type    string `json:"type"`
			Message struct {
				Content    json.RawMessage `json:"content"`
				StopReason string          `json:"stop_reason"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &rec) != nil {
			continue
		}
		switch rec.Type {
		case "assistant":
			return rec.Message.StopReason == "end_turn"
		case "user":
			return isInterruptMarker(extractText(rec.Message.Content))
		}
	}
	return false
}

// injectionScanner 在一次扫描里积累注入摘要，并按轮分组、只留下**这一轮真正新增的**。
//
// 三件事一起做，因为都要看同一份文件、同一个行号坐标系：
//
//  1. **按轮分组**：一轮从一条轮首 user 行开始（判据只有一份，见 `isTurnStartRow`——
//     工具回包、插话、命令回显、中断标记都不算）。60% 的后续轮没有任何新注入
//     ——那个空组本身是要承认的事实。
//  2. **跨轮去重**：一条注入若与**前面任何一轮已经出现过的**同类型正文逐字相同，
//     就不算新增。依据是 CLI 的增量语义：上下文没变时它压根不重写（下一次
//     `api-request` 带 `base` 指向上一轮的 shape），写了的都是真变了的东西。
//     实测 `environment` 是唯一高频重写的：4959 条里 4764 条是 `# Environment update`，
//     内容是「工作目录从 A 换到 B」——那确实变了、该显示；而同一段文字反复写
//     （`07f42b15` 那份 66 条里 27 条逐字相同）就只是噪音。
//  3. **按类型判**：`environment` 与 `date` 各算各的，跨类型同内容不算重复。
type injectionScanner struct {
	// seen 是**整个会话里已经出现过的**「类型 → 正文集合」，跨轮累积、不重置：
	// 同一条环境说明在十轮里出现十次，只有第一次算「新增」。
	seen  map[string]map[string]bool
	turn  int // 当前轮序号（0 基；-1 表示还没见到 user 行）
	start int // 从第几轮开始收（实时补读只要末尾那几轮）
	// sets 按轮攒。**`Added` 为空的轮也在里面**——「这一轮没有新增」本身就是要
	// 回给前端的事实（60% 的后续轮如此，界面据此不画任何东西）。
	sets []InjectionSet
}

// newInjectionScanner 建一个扫描器。`start` 是**从第几轮开始收**（实时补读时只要
// 末尾那几轮，不必把整份历史都回给前端）；0 表示从头收。
func newInjectionScanner(start int) *injectionScanner {
	return &injectionScanner{turn: -1, start: start}
}

// turnStart 在见到一条轮首 user 行时推进轮号。
func (s *injectionScanner) turnStart() {
	s.turn++
	if s.turn >= s.start || s.start == 0 {
		s.sets = append(s.sets, InjectionSet{Turn: s.turn})
	}
}

// current 返回当前轮的集合；轮号还没开始或早于 `start` 时返回 nil（丢弃）。
func (s *injectionScanner) current() *InjectionSet {
	if s.turn < 0 || len(s.sets) == 0 {
		return nil
	}
	last := &s.sets[len(s.sets)-1]
	if last.Turn != s.turn {
		return nil
	}
	return last
}

// renderedBlock 是 `rendered` 数组里的一块。CLI 现在只放 `content`，
// 但数组形态意味着以后可能加别的字段，所以只声明要用的那个。
//
// **`content` 有两种形态，两种都必须认**（2026-12 实测 2.1.337）：
//
//	"content": "# Environment update\n…"                    ← 绝大多数注入
//	"content": [{"type":"text","text":"…"}, …]              ← 插话（queued_command）
//
// 早先把它声明成 `string`，于是插话那一行**整行 unmarshal 失败**，`scanTranscript`
// 的 `if json.Unmarshal(line, &meta) != nil { return true }` 直接把这一行丢掉：
// 用户亲手打的那句插话在回放里消失（刷新前有、刷新后没有），而同一行里的
// `attachment.source_uuid` 也跟着没了——插话记账认不出它，连「它是不是插话」都无从判断。
// 全库 422 份转录里 33 行踩到，全都是 `queued_command`。
//
// 所以这里自己解：字符串原样收，数组按 `text` 块拼起来。**不认识的值不报错**
// （`null` / 数字之类照旧当空串）——一行解析失败丢掉的是整条对话里的一条消息，
// 代价远大于少一段注入正文。
type renderedBlock struct {
	Content string
}

// UnmarshalJSON 同时接受字符串与 `[{type,text}]` 两种 `content`。
func (b *renderedBlock) UnmarshalJSON(data []byte) error {
	var raw struct {
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	b.Content = renderedText(raw.Content)
	return nil
}

// renderedText 把 `content` 的两种形态折成一段文本；认不出的形态返回空串。
func renderedText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var sb strings.Builder
		for _, block := range blocks {
			// 非 text 块（图片之类）在注入里没有出现过，也没有可读正文，跳过。
			if block.Type != "" && block.Type != "text" {
				continue
			}
			sb.WriteString(block.Text)
		}
		return sb.String()
	}
	return ""
}

// 不参与渲染的 attachment：它们各有自己的通路，把它们算进「注入」会让界面重复。
//
//   - `queued_command`：插话 / 后台子代理通知，`normalize` 会还原成气泡或折进卡片；
//   - `goal_status`：`/goal` 的判定结果，走 `GoalRow`；
//   - `prompt_snapshot`：整个 system prompt + 28 个工具定义（单条 75 KB），
//     它是「这次请求的完整快照」而非一次注入，CLI 也从不给它 `rendered`；
//   - `deferred_tools_record`：CLI 自己的记账，同样从不带 `rendered`。
var injectionExcluded = map[string]bool{
	"queued_command":        true,
	"goal_status":           true,
	"prompt_snapshot":       true,
	"deferred_tools_record": true,
}

// attachmentOf 从一整行里取出 `attachment` 对象原样的 JSON。
//
// 不能把它当成 `meta` 结构体里的又一个字段（`json:"attachment"`）一起解：它与那个
// 已有的 `Attachment struct{...}` 同名同标签，encoding/json 只填其中一个、另一个
// 静默留空（实测症状是「名单全丢，连插话 / goal_status 的放行都失效」）。
func attachmentOf(line []byte) json.RawMessage {
	var probe struct {
		Attachment json.RawMessage `json:"attachment"`
	}
	if json.Unmarshal(line, &probe) != nil {
		return nil
	}
	return probe.Attachment
}

// injectionNames 从 attachment 的**结构化字段**里取实体名单（不从正文里解析：那份
// 正文可能有 100 KB，而且格式随 CLI 版本变）。
//
// 只认界面上单独成行的三类，其余返回 nil（它们完全不渲染）。
func injectionNames(attType string, att json.RawMessage) []string {
	if len(att) == 0 {
		return nil
	}
	switch attType {
	case "mcp_instructions_delta":
		// `{"addedNames":["ccweb-browser"],"addedBlocks":[…]}`：连上了哪几个服务。
		var rec struct {
			AddedNames []string `json:"addedNames"`
		}
		if json.Unmarshal(att, &rec) != nil {
			return nil
		}
		return compactNames(rec.AddedNames)
	case "skill_listing":
		// `{"names":["create-adaptable-composable",…],"skillCount":22}`：装了哪几个技能。
		var rec struct {
			Names []string `json:"names"`
		}
		if json.Unmarshal(att, &rec) != nil {
			return nil
		}
		return compactNames(rec.Names)
	case "instructions":
		// `{"files":[{"path":"/w/AGENTS.md","type":"Project","content":"…"},…]}`：
		// 载入了哪几份说明文件。**只给绝对路径**，压缩成 basename 会让人分不清
		// 根目录那份与 `frontend/AGENTS.md`——它们内容完全不同。
		var rec struct {
			Files []struct {
				Path string `json:"path"`
			} `json:"files"`
		}
		if json.Unmarshal(att, &rec) != nil {
			return nil
		}
		out := make([]string, 0, len(rec.Files))
		for _, entry := range rec.Files {
			if entry.Path != "" {
				out = append(out, entry.Path)
			}
		}
		return out
	default:
		return nil
	}
}

// compactNames 去掉空串。名单可能很长（22 个技能），但它是用户要看的东西，
// 不截断——截断交给渲染层（它知道行宽）。
func compactNames(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, name := range in {
		if name = strings.TrimSpace(name); name != "" {
			out = append(out, name)
		}
	}
	return out
}

// observe 看一行是不是「带正文的附件注入」，是就返回一条摘要。
//
// 判据只有「类型不在排除名单里、且真的带了非空 `rendered` 正文」——**不按类型白名单**：
// CLI 的注入种类会随版本增减（2.1.335 才有 `sandbox_instructions`，2.1.330 才有
// `mcp_instructions_delta`），写死名单一定会漏掉新版那几种。
func (s *injectionScanner) observe(attType, role string, rendered []renderedBlock, att json.RawMessage, row int) (Injection, bool) {
	if attType == "" || injectionExcluded[attType] || len(rendered) == 0 {
		return Injection{}, false
	}
	// 一行的 `rendered` 通常是单块；多块时拼起来算总字节（同一段注入被拆成几块的情况
	// 实测没出现，但按块相加不会错，取首块反而会少算）。
	size := 0
	var joined strings.Builder
	for _, block := range rendered {
		size += len(block.Content)
		joined.WriteString(block.Content)
	}
	if size == 0 {
		return Injection{}, false
	}
	if s.seen == nil {
		s.seen = make(map[string]map[string]bool, 8)
	}
	content := joined.String()
	byType := s.seen[attType]
	if byType == nil {
		byType = make(map[string]bool, 4)
		s.seen[attType] = byType
	}
	// 整个会话里出现过的同一段正文就算「没变化」——不管隔了多少轮、中间夹了什么。
	dup := byType[content]
	byType[content] = true
	inj := Injection{Row: row, Type: attType, Role: role, Size: size}
	// 三类有实体名的注入带上名单（见 `Injection.Names`）：界面上它们各自单独成行。
	if names := injectionNames(attType, att); len(names) > 0 {
		inj.Names = names
	}
	// **没变化的不进清单**：它没往上下文里加任何新东西，展示出来只会让「这一轮
	// 准备了什么」变成几十行「（同前）」。这是「后续轮没变化就不渲染」的落点——
	// 过滤之后，一轮里若全是重复，`Added` 自然是空的，前端什么都不画。
	if !dup {
		if set := s.current(); set != nil {
			set.Added = append(set.Added, inj)
		}
	}
	return inj, true
}

// scanTranscript 读一份 jsonl 里可回放的行。
//
// keepSidechain 在两种调用里相反：主转录要丢掉 sidechain（那是子代理的话），
// 而子代理自己的转录文件里每一行都带 isSidechain，正是要保留的内容。
//
// interjected 是插话 uuid 名单（主转录才非空：`LoadTranscriptPage` 先读
// `interjections.jsonl` 再扫，见那里的注释）。它参与**轮切分**——插话不新开一轮，
// 所以必须与前端 `transcriptRows.interjectedPromptRows` 用同一份名单。
func scanTranscript(r io.Reader, id string, keepSidechain bool, images *imageStore, interjected map[string]bool, opts ScanOptions) (Transcript, error) {
	out := Transcript{ID: id, Lines: make([]json.RawMessage, 0, 128), Rows: make([]int, 0, 128)}
	// win 累积窗口内容并守住行数 / 字节上限（见 window.go）。
	win := newWindow(opts)
	// physical 是**文件里的物理行号**（0 基，含被过滤掉的行）：`Rows` 要用它，
	// 而 `out.Lines` 的下标是「回放序号」，两者不能混。
	physical := 0
	// turns 收整份轮清单：**不管这一轮的行有没有下发**。分页之后 `Lines` 只有尾部，
	// 而清单必须完整——否则用户以为更早的对话不存在。
	turns := newTurnCollector()
	// injections 跟着这次扫描一起积累：注入摘要与回放行走的是同一份文件、同一个
	// 物理行号坐标系，分开扫两遍只会让两份结果漂移。
	injections := newInjectionScanner(0)
	// usage 同理：**整份**累计用量。分页只影响下发多少行，不影响这里——前端拿到的
	// 一页算不出会话总量（见 usage.go 的说明）。
	usage := newUsageFold()
	// calls 收集整份转录里的 Agent 调用**与任务通知的结论**：启动失败的那些没有
	// 转录目录（`subagentStates` 枚举不到），而结论只写在 `<task-notification>`
	// 那条 user 行里、落在哪一页是随机的。两头都只能从整份扫描里补
	// （见 agentCalls 的注释）。
	calls := &agentCalls{}
	err := scanLines(r, 8<<20, func(line []byte) bool {
		row := physical
		physical++
		// 用量要在**所有过滤之前**喂：它按 message.id 去重、只看 assistant 行，
		// 与「这一行会不会下发」无关。
		usage.observe(line)
		calls.observe(line)
		var meta struct {
			Type        string `json:"type"`
			UUID        string `json:"uuid"`
			IsSidechain bool   `json:"isSidechain"`
			IsMeta      bool   `json:"isMeta"`
			Cwd         string `json:"cwd"`
			// 压缩后的续接提示（一条 16KB 的 user 行）不参与回放：前端有同一条过滤，
			// 但先在这里丢掉能省下每次压缩 16KB 的传输与解析。
			IsCompactSummary          bool `json:"isCompactSummary"`
			IsVisibleInTranscriptOnly bool `json:"isVisibleInTranscriptOnly"`
			// 被 `absorbed_mid_turn` 吸收的插话**不写 user 行**，而是写成一条
			// `type: "attachment"` 的 `queued_command`（实测 2.1.334）：
			//
			//   {"type":"attachment","attachment":{"type":"queued_command",
			//    "prompt":[{"type":"text","text":"…"}],
			//    "source_uuid":"<插话的 uuid>","humanTurn":true}}
			//
			// 插话的 uuid 在 `attachment.source_uuid` 里，不是顶层 `uuid`
			// （顶层那条是 attachment 自己的 id）。
			//
			// **出现在哪个窗口**：全库 54 条插话里 16 条走这条路，它们的前一条
			// 无一例外是 `tool_result`、后一条紧跟 `api-request`——也就是
			// 「工具调用之间」那个窗口（工具刚返回、下一次请求还没发出）。
			// 那个时刻 CLI 判成不需要打断模型，于是并进当前回合。
			// 另外 38 条落在 `assistant` 之后（工具调用还没发出），写成普通 user 行。
			//
			// 不放行的话，用户重进前端就少掉这 16 条气泡，而界面上没有任何提示——
			// 见 `interjectionRow`。
			Attachment struct {
				Type       string `json:"type"`
				SourceUUID string `json:"source_uuid"`
			} `json:"attachment"`
			// `rendered` 是 CLI 为这次注入**真正拼进 prompt 的正文**（详见 `Injection`）。
			// 这里只取字节数与角色，正文本身用完就丢——它可能有 100 KB。
			Rendered     []renderedBlock `json:"rendered"`
			RenderedRole string          `json:"renderedRole"`
			// Message 只为轮切分而留：`isTurnStartRow` 要看正文与内容块类型
			// （插话 / 命令回显 / 中断标记 / 任务通知 / 纯图片提问的判据都在正文上）。
			// `Model` 与 `transcriptLine.Message` 保持同形：`isTurnStartRow` 的入参
			// 是那个类型，字段对不上就编译不过（它的内容不参与轮切分）。
			Message struct {
				Content json.RawMessage `json:"content"`
				Model   string          `json:"model"`
			} `json:"message"`
		}
		if err := json.Unmarshal(line, &meta); err != nil {
			return true
		}
		if out.Cwd == "" && meta.Cwd != "" {
			out.Cwd = meta.Cwd
		}
		// **序号先记下来**：不管这一行最终收不收，它都在整份回放序列里占一格。
		// 轮清单的 `Seq` 与窗口的 `FirstSeq` 用的是同一个计数器，漏计一格就让
		// 刻度条整体错位。
		seq := win.seqOf()
		// 轮首 user 行推进轮号（注入按轮分组，见 `InjectionSet`）。判据与前端
		// `isPromptRow` / `model.isTurnHead` 的轮切分对齐：工具回包、meta / 压缩续接行、
		// 插话、本地命令回显、中断标记、`stopped` 的后台通知都不算新一轮——
		// 用错了会让「有工具调用的那一轮」被切成好几段，界面上一轮变成多轮，
		// 分页还会按这个错数切窗口（见 `isTurnStartRow` 的注释）。
		//
		// **轮清单与注入清单在同一条判据上分叉**：轮清单要整份（含窗口外的轮），
		// 注入只收窗口内的。`isTurnStartRow` 是唯一的判据来源，别在两处各写一遍。
		turnStart := isTurnStartRow(transcriptLine{
			Type:                      meta.Type,
			UUID:                      meta.UUID,
			IsMeta:                    meta.IsMeta,
			IsCompactSummary:          meta.IsCompactSummary,
			IsVisibleInTranscriptOnly: meta.IsVisibleInTranscriptOnly,
			IsSidechain:               meta.IsSidechain,
			Message:                   meta.Message,
		}, interjected)
		if turnStart {
			injections.turnStart()
		}
		// 窗口外（`before` 之外）的行：轮清单照样要记（见下），但**行与注入都不下发**。
		stale := win.gated(row)
		// 上下文注入的摘要（见 `Injection`）。**放在所有过滤之前**：这些行本来就是
		// `attachment`，后面那个 switch 会整类丢掉；而插话 / 目标状态虽然也是
		// attachment，却各有自己的渲染路径，由 `injectionScanner` 排除。
		// 摘要**不在 `Transcript` 上逐条回传**，按轮打包见 `InjectionSets`。
		//
		// **窗口外的注入一条都不能收**：前端 `mergeInjections` 是按 `row` 把它们插回
		// 消息流原位的，而窗口里根本没有那些 row——它们会被一股脑插在**第一行之前**，
		// 变成一堆独立条目（典型症状：分页之后刷新，首轮的「上下文注入 · MCP 说明」
		// 等三行被渲染成单独的一轮）。注入只对**这一页真的下发了的行**有意义。
		if !stale {
			injections.observe(meta.Attachment.Type, meta.RenderedRole, meta.Rendered, attachmentOf(line), row)
		}
		if turnStart {
			// `seq` 是这一轮在整份序列里的起点，`row` 是物理行号。
			// `win.beginTurn` 记的是窗口内的下标（按轮裁剪要用），所以只有窗口内的
			// 轮才登记——窗口外的轮本来就不在 `win.lines` 里。
			if !stale {
				win.beginTurn()
			}
			turns.turnStart(seq, row)
			turns.setPrompt(turnPromptOf(line))
		}
		// 助手正文：记下这一轮**最新**一条的预览（轮到结尾才落定，见 `turnCollector`）。
		//
		// **必须放在 `stale` 早退之前**：轮清单是整份的，窗口外那几轮也要有回答
		// 预览——否则「还有 11 轮没加载」的悬停卡片里只有提问、没有回答，与窗口内
		// 的轮长得不一样（同一个字段在两处语义不同，是最容易留下误解的那种不一致）。
		// 轮还在跑 / 被中断时 `pendingReply` 是空串，`settleReply` 会跳过。
		//
		// **但 sidechain 与 meta 必须挡掉**（`isTurnStartRow` 之外还要单独判一次）：
		// 子代理的回答写在同一份文件里，只带 `isSidechain: true`。不挡的话「这一轮
		// 答了什么」会变成子代理说的话——界面上显示一句与实际回答无关的摘要，
		// 而主对话的真实回答被它盖掉（`setReply` 取的是最新一条）。
		if meta.Type == "assistant" && !meta.IsSidechain && !meta.IsMeta {
			turns.setReply(lineText(line))
			// 工具与子代理计数同样要覆盖整份（窗口外那几轮也要有）：
			// 轨迹面板按 `Lines` 切轮，分页时窗口外那几轮一条行都没有，界面上就
			// 只剩一个「3 次工具 · 3 个子代理」的标题、步骤区空空（用户截图报的）。
			// 放在 `stale` 早退之前，理由与 setReply 完全相同。
			turns.countTools(line)
		}
		if stale {
			return true
		}
		// 被吸收的插话：只要 source_uuid 出现在插话记账里就放行。判据用记账文件
		// （`interjected` 在下面才读得到，这里先按类型收下，真正的判定在前端——
		// 后端不该为了这一条把记账文件提前读进来，而 attachment 行本身量很小）。
		if meta.Type == "attachment" && meta.Attachment.Type == "queued_command" && meta.Attachment.SourceUUID != "" {
			win.push(line, row, seq)
			return true
		}
		if meta.IsMeta || (meta.IsSidechain && !keepSidechain) {
			return true
		}
		if meta.Type == "user" && isInjectedUserRow(meta.IsCompactSummary, meta.IsVisibleInTranscriptOnly) {
			return true
		}
		// `/goal` 的目标状态（`attachment/goal_status`）。实测 2.1.337 的四种形态：
		//
		//   {"type":"attachment","attachment":{"type":"goal_status",
		//    "met":false,"sentinel":true,"condition":"分阶段找50篇新闻"}}      ← 快照（设/清）
		//   {"...","met":false,"condition":"…","reason":"…"}                   ← 本轮未达成
		//   {"...","met":true,"condition":"…","iterations":7,"tokens":134900}  ← 达成
		//   {"...","met":false,"failed":true,"condition":"…","reason":"…"}     ← 不可能达成
		//
		// 它**只以 attachment 的形式存在**：用户敲的 `/goal …` 在转录里是
		// `<command-name>` 包装（前端 `isLocalCommandEcho` 丢掉），CLI 回显的
		// `Goal set: …` 是 `system/local_command`（同样丢掉）。而下面那个 switch 的
		// `default` 会把所有 attachment 丢掉，不放行的话目标状态条在实时流里看得见、
		// 一刷新就没了——同一个「实时造得出来、回放造不出来」的坑（见 AGENTS 的横切规则）。
		//
		// 只放行这一种：别的 attachment（`deferred_tools_record` 之类）仍然丢掉，
		// 它们的量可能不小，而且前端也不渲染。
		if meta.Type == "attachment" && meta.Attachment.Type == "goal_status" {
			win.push(line, row, seq)
			return true
		}
		switch meta.Type {
		case "user", "assistant", "system", "result":
		default:
			return true
		}
		// line 的底层数组会被复用，必须复制后再保留（`win.push` 内部会复制）。
		// 内联图片外置（见 images.go）：先改再收，截断预算算的是外置之后的体积。
		lean := externalizeOrKeep(line, images)
		win.push(lean, row, seq)
		return true
	})
	if err != nil {
		return Transcript{}, err
	}
	out.InjectionSets = injections.sets
	out.Turns = turns.finish()
	out.Usage = usage.result()
	out.AgentCalls = calls.calls
	out.AgentOutcomes = calls.outcomes
	win.result(&out)
	return out, nil
}

// isTurnStartRow 判断这一行是不是「一轮的开始」。
//
// **这是轮切分的唯一判据来源**：注入清单、轮清单、列表摘要三处都用它，别在两处各
// 写一遍（漏一条的表现是「有工具调用的那一轮被切成几段」，界面上轮次与用量全错）。
//
// 与前端 `lib/transcriptRows.isPromptRow` 是同一条规则的两份镜像：**两边都要改**。
//
// **「一轮」的判据必须以界面上看得到的轮为准**。这条曾经只挡了 tool_result / meta /
// 压缩续接行，而插话、本地命令回显、中断标记、`stopped` 的任务通知在转录里同样是
// `type:"user"` 的普通行——后端把它们都算成一轮，前端 `model.isTurnHead` 一个都不算。
// 代价不是数字难看：分页按这个数切（`PageTurns`），切点落在一条插话上，首屏就少了
// 一轮真对话，刷新前后轮数还会跳（实测 8 轮窗口装进 7 轮真对话，发一句话变 8、
// 刷新又回 7）。本机 513 份转录里这类"后端算、前端不算"的 user 行有 247 条。
//
// 四个额外判据的**数据来源**分两种，别混：
//   - 插话靠**宿主机记账**（`interjected` 名单，来自 `interjections.jsonl`）。转录里
//     `priority=now` 与排队投递的 user 行字段完全相同（实测 2.1.330，18/18 一致），
//     没有任何可推断的形状——前端 `transcriptRows.interjectedPromptRows` 用的是同一份
//     名单。名单为空（老会话）时一条都不认，插话退化成新一轮（与前端同一取舍）。
//   - 其余三种是**行本身自带的形状**（`isLocalCommandEcho` / `isInterruptMarker` /
//     `isTaskNotification` + `opensTurn`），与前端逐字同一套判据。
func isTurnStartRow(l transcriptLine, interjected map[string]bool) bool {
	if l.Type != "user" || l.IsMeta || l.IsCompactSummary || l.IsVisibleInTranscriptOnly || l.IsSidechain {
		return false
	}
	// 插话并进当前回合：它不新开一轮（与 `model.isTurnHead` 的 `!interjected` 同一条）。
	if l.UUID != "" && interjected[l.UUID] {
		return false
	}
	// 内容块形态的判定顺序与前端的 `isPromptRow` 逐条对齐：
	// 有 tool_result 就不是提问（混排也一样——`applyUser` 对那种行只回填工具卡片，
	// 不造用户气泡）；只发了图片 / PDF 的提问**是**一轮。
	var blocks []struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(l.Message.Content, &blocks) // 字符串形态解不出来时 blocks 为空
	hasToolResult, hasBinary := false, false
	for _, b := range blocks {
		switch b.Type {
		case "tool_result":
			hasToolResult = true
		case "image", "document":
			hasBinary = true
		}
	}
	if hasToolResult {
		return false
	}
	if hasBinary {
		return true
	}
	text := stripContinuation(extractText(l.Message.Content))
	if text == "" {
		return false
	}
	// `/goal <条件>` 的包装行**是**一轮的开始（前端把它还原成气泡），要在
	// `isLocalCommandEcho` 之前先认领——那条正则同样匹配 `<command-name>` 包装。
	if _, ok := userInputCommandText(text); ok {
		return true
	}
	// 本地命令回显 / 中断标记 / 附图注解：都不是人说的话，不占一轮。
	if isLocalCommandEcho(text) || isInterruptMarker(text) || isImageAnnotation(text) {
		return false
	}
	// 后台任务通知：`completed` / `failed` 真的开了新一轮（前端造一条 `wake`，
	// `isTurnHead` 认它），`stopped` 不会——见 `opensTurn`。
	if isTaskNotification(text) {
		return opensTurn(text)
	}
	return true
}

// opensTurn 判定一条 `<task-notification>` 是否**真的开了新一轮**。
//
// 与前端 `transcriptRows.opensTurn` 是同一份规则（**两边都要改**）：
//   - `completed` / `failed` 会：CLI 拿到任务结果后开一轮去回答那个回报；
//   - `stopped` **不会**（实测 2.1.337）：它来自用户手动停止与「上个会话残留任务」
//     的补发，两种都没有新 init、没有正文、没有 result；
//   - 认不出状态时按老行为（算一轮）。
func opensTurn(text string) bool {
	status := strings.ToLower(tagText(text, "status"))
	if status == "" {
		return true
	}
	return status == "completed" || status == "failed"
}

// externalizeOrKeep 把内联图片换成内容地址；没有图片或没改成时返回原行。
//
// 单独抽出来是为了让调用点读起来是「一行代码」——`scanTranscript` 那段已经很长，
// 再嵌一个 `if changed` 就看不到主线了。
func externalizeOrKeep(line []byte, images *imageStore) []byte {
	if images == nil {
		return line
	}
	// 先复制：`line` 的底层数组会被 `scanLines` 复用，直接交给 `externalizeLine`
	// 再收进窗口时，窗口里留下的可能是被下一行覆盖过的内容。
	copied := append([]byte(nil), line...)
	if lean, changed := externalizeLine(copied, images); changed {
		return lean
	}
	return copied
}

// maxInjectionBody 是一次正文回传的上限（**字符数**，不是字节）。
//
// 与 DSH 的 `MAX_CHARS = 20_000` 取同一个量级：展开面板是个 141px 高的滚动区，
// 再多也读不完；而 `hook_additional_context` 实测最大 101 KB，不截断会把一次点击
// 变成一次几 MB 的传输。按字符而不是字节：中文一个字 3 字节，按字节切会切出半个字。
const maxInjectionBody = 20_000

// TailInjections 读整份转录，返回**末尾几轮**的注入清单（实时补读用）。
//
// 为什么不能像 `TailGoalStatuses` 那样只读尾部：注入是**按轮分组**的，而轮号只有
// 从文件头数才准确（工具回包也是 user 行，得逐条判）。代价不大——一次发送只读一遍，
// 而扫描本身是流式的，不保留任何行。
//
// **读不到就返回空**：新建的对话第一轮还在跑时转录可能只有一两条记账行，那不是错误。
func TailInjections(projectsDir, id string, wantTurns int) ([]InjectionSet, error) {
	empty := []InjectionSet{}
	if !validSessionID(id) {
		return nil, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	// 插话名单要参与轮切分（见 `isTurnStartRow`）：这里的分组轮号必须与回放
	// （`scanTranscript`）数出来的是同一套，否则实时补读的注入会被挂到别的轮上。
	interjected := make(map[string]bool)
	for _, u := range loadInterjections(filepath.Dir(path), id) {
		interjected[u] = true
	}
	sc := newInjectionScanner(0)
	total := 0
	err = scanLines(f, 8<<20, func(line []byte) bool {
		// **行号必须在这一行处理完之前取**：用 `defer total++` 的话，回调返回时
		// 计数器已经加过了，`total-1` 拿到的是「上一行」的行号——整份清单错位一格。
		// 症状是每一行展开都拉到它**前一条**注入的正文（实测：MCP 说明那行显示的是
		// 子代理清单、技能清单那行显示的是 MCP 说明，最后一行落到 `prompt_snapshot`
		// 上、压根没有 `rendered`，于是显示「正文不可用」）。
		row := total
		total++
		var meta struct {
			Type                      string `json:"type"`
			UUID                      string `json:"uuid"`
			IsSidechain               bool   `json:"isSidechain"`
			IsMeta                    bool   `json:"isMeta"`
			IsCompactSummary          bool   `json:"isCompactSummary"`
			IsVisibleInTranscriptOnly bool   `json:"isVisibleInTranscriptOnly"`
			Attachment                struct {
				Type string `json:"type"`
			} `json:"attachment"`
			Rendered     []renderedBlock `json:"rendered"`
			RenderedRole string          `json:"renderedRole"`
			Message      struct {
				Content json.RawMessage `json:"content"`
				Model   string          `json:"model"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &meta) != nil {
			return true
		}
		// **判据只有一份**（`isTurnStartRow`）：这里曾经自己抄了一份「user 且非
		// meta/sidechain 且非工具回包」，于是插话 / 命令回显 / 中断标记在这里各自
		// 多算一轮，与回放的轮号对不上。
		if isTurnStartRow(transcriptLine{
			Type:                      meta.Type,
			UUID:                      meta.UUID,
			IsMeta:                    meta.IsMeta,
			IsCompactSummary:          meta.IsCompactSummary,
			IsVisibleInTranscriptOnly: meta.IsVisibleInTranscriptOnly,
			IsSidechain:               meta.IsSidechain,
			Message:                   meta.Message,
		}, interjected) {
			sc.turnStart()
		}
		sc.observe(meta.Attachment.Type, meta.RenderedRole, meta.Rendered, attachmentOf(line), row)
		return true
	})
	if err != nil {
		return nil, err
	}
	sets := sc.sets
	if len(sets) > wantTurns {
		sets = sets[len(sets)-wantTurns:]
	}
	if sets == nil {
		return empty, nil
	}
	return sets, nil
}

// LoadInjectionBody 按物理行号读一条注入的正文。
//
// 为什么按行号而不是按类型名：同一类型的注入会出现很多次（`environment` 一份转录
// 里 66 次），按类型取只能拿到最后一条，而用户点的可能是中间那条。
//
// 行号对不上（文件在两次请求之间被压缩改写、或换了对话）时返回 `ErrTranscriptNotFound`，
// 界面据此显示「正文不可用」——比报错好。
func LoadInjectionBody(projectsDir, id string, row int) (InjectionBody, error) {
	if !validSessionID(id) {
		return InjectionBody{}, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return InjectionBody{}, err
	}
	f, err := os.Open(path)
	if err != nil {
		return InjectionBody{}, err
	}
	defer f.Close()
	var out InjectionBody
	found := false
	physical := 0
	err = scanLines(f, 8<<20, func(line []byte) bool {
		if physical != row {
			physical++
			return true
		}
		found = true
		var rec struct {
			Attachment struct {
				Type  string `json:"type"`
				Files []struct {
					Path string `json:"path"`
				} `json:"files"`
			} `json:"attachment"`
			Rendered     []renderedBlock `json:"rendered"`
			RenderedRole string          `json:"renderedRole"`
		}
		if json.Unmarshal(line, &rec) != nil {
			return false
		}
		var sb strings.Builder
		for _, block := range rec.Rendered {
			sb.WriteString(block.Content)
		}
		text := sb.String()
		out = InjectionBody{Row: row, Type: rec.Attachment.Type, Role: rec.RenderedRole, Text: text}
		for _, entry := range rec.Attachment.Files {
			if entry.Path != "" {
				out.Files = append(out.Files, entry.Path)
			}
		}
		if runes := []rune(text); len(runes) > maxInjectionBody {
			out.Text = string(runes[:maxInjectionBody])
			out.Truncated = true
			out.Total = len(runes)
		}
		return false // 找到了就不必再往下扫
	})
	if err != nil {
		return InjectionBody{}, err
	}
	if !found {
		return InjectionBody{}, ErrTranscriptNotFound
	}
	return out, nil
}

// findTranscript 在 projectsDir/<project>/<id>.jsonl 中查找；同 id 有多份时取最新。
func findTranscript(projectsDir, id string) (string, error) {
	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return "", ErrTranscriptNotFound
		}
		return "", err
	}
	var best string
	var bestMod time.Time
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		cand := filepath.Join(projectsDir, e.Name(), id+".jsonl")
		st, err := os.Stat(cand)
		if err != nil || st.IsDir() {
			continue
		}
		if best == "" || st.ModTime().After(bestMod) {
			best = cand
			bestMod = st.ModTime()
		}
	}
	if best == "" {
		return "", ErrTranscriptNotFound
	}
	return best, nil
}

// TranscriptPath 返回某个会话转录文件的绝对路径（同 id 有多份时取最新）。
//
// 网关 fork 之后要等新转录落盘：新文件与旧会话写在**同一个 project 目录**下
// （cwd 相同 → 目录名相同），拿到旧文件的路径就能只盯旁边那一个候选，
// 不必每 50ms 重扫整个 projects 树。
func TranscriptPath(projectsDir, id string) (string, error) {
	if !validSessionID(id) {
		return "", ErrTranscriptNotFound
	}
	return findTranscript(projectsDir, id)
}

// TranscriptExists 报告某个会话的转录文件是否已经落盘。
func TranscriptExists(projectsDir, id string) bool {
	_, err := TranscriptPath(projectsDir, id)
	return err == nil
}

// TranscriptExistsChecked 同 TranscriptExists，但把「读目录失败」如实返回。
//
// 清理类入口必须用这一版：把权限/挂载异常当成「转录不存在」，会差一点删掉
// 本不该删的对话记录。
func TranscriptExistsChecked(projectsDir, id string) (bool, error) {
	_, err := TranscriptPath(projectsDir, id)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, ErrTranscriptNotFound) {
		return false, nil
	}
	return false, err
}

// ExtendTranscript 把某份转录的**文件 mtime** 推到 now（等于给它续一次保留期）。
//
// 为什么是 mtime：claude 的清理 sweep（`cleanupPeriodDays`）按转录文件的 mtime
// 判定，不看内容里的 timestamp（实测 2.1.346，见 docs/pitfalls/persistence-replay
// 的 4.4.2）。所以「续期」唯一正确的做法就是 `Chtimes`。
//
// **不要改成往转录里追加一行来「touch」**：那会造出一条假消息出现在用户的历史里，
// 而且打开对话框这种事本来就不该往转录里写任何东西。
//
// 同 id 有多份转录时只推最新的那份（与 `findTranscript` 同一口径）——那是 sweep
// 会先删掉的那一份，续它才有意义。
//
// 转录不存在时返回 `ErrTranscriptNotFound`（调用方据此回 404，而不是报成功）：
// 没有文件可续期的条目（空对话 / 已被清理掉的空壳）不该显示成「已续期」。
func ExtendTranscript(projectsDir, id string, now time.Time) error {
	if !validSessionID(id) {
		return ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return err
	}
	if err := os.Chtimes(path, now, now); err != nil {
		if os.IsNotExist(err) {
			return ErrTranscriptNotFound
		}
		return err
	}
	return nil
}

// CloneTranscript 把 oldID 的转录复制成 newID 的转录，返回新文件的绝对路径。
//
// **为什么必须由我们复制，不能用 CLI 的 `--fork-session`**（实测 2.1.336）：
// `--resume 旧 --fork-session --session-id 新` 只有在分叉出来的会话**发出第一条
// user 消息之后**才创建新转录文件。在那之前 `/api/history/transcript?id=新` 一直是
// 404，前端打开分叉出来的对话看到的是「开始新的对话」——历史明明复制过去了，界面
// 上是空的一页（用户截图报过）。而自己先复制好、再用 `--resume 新` 起进程，历史
// 立刻可读，后续追加正常（实测 4 万行 / 5.9MB 的转录复制后 resume 无误）。
//
// 三件事一起做：
//  1. 逐行把 `sessionId`（以及别的字段里出现的旧 id）换成新 id——CLI 认的是行内的
//     `sessionId`，不是文件名。
//  2. **丢掉没有以换行结尾的最后一行**：agent 正在追加时最后一行可能是半截 JSON，
//     复制进去就是一条永久坏行（扫描时会静默跳过，但 `--resume` 读到会报错）。
//  3. 复制会话旁路目录（`<id>/` 下的 tool-results、子代理转录、插话记账）：主转录里
//     的工具结果只存了 `tool-results/xxx.txt` 这样的相对引用，不复制的话分叉出来的
//     对话点开那些卡片就是空的。
//
// atSeq > 0 时**从某条回答处分叉**：只复制前 atSeq 行（含），并补齐截断处的半截
// 工具调用（见 `closeOpenToolCalls`）。0 表示复制整份。
//
// 不修改原转录（只读），原会话完全不受影响。
func CloneTranscript(projectsDir, oldID, newID string, atSeq int) (string, error) {
	if !validSessionID(oldID) || !validSessionID(newID) {
		return "", ErrTranscriptNotFound
	}
	src, err := findTranscript(projectsDir, oldID)
	if err != nil {
		return "", err
	}
	srcDir := filepath.Dir(src)
	dst := filepath.Join(srcDir, newID+".jsonl")
	// 目标已存在就不碰：宁可让调用方看到一个「已经有人在写」的文件，也不要覆盖
	// 一份可能已经追加了新消息的转录。
	if _, err := os.Stat(dst); err == nil {
		return "", fmt.Errorf("history: 目标转录已存在: %s", filepath.Base(dst))
	}
	if err := cloneLines(src, dst, oldID, newID, atSeq); err != nil {
		return "", err
	}
	// 旁路目录按「尽力而为」复制：缺了它分叉出来的对话仍能读，只是工具结果卡片
	// 点开是空的——不该因为一次 copy 失败就把整个分叉否掉。
	if err := cloneSidecar(filepath.Join(srcDir, oldID), filepath.Join(srcDir, newID), oldID, newID); err != nil {
		return dst, nil
	}
	return dst, nil
}

// cloneLines 逐行复制并替换 id；atSeq > 0 时只复制前 atSeq 条完整行并补齐截断处。
//
// 用字节替换而不是 `json.Unmarshal` 再序列化：转录里有些字段（长数字、超深嵌套）
// 经一轮 JSON 往返会变形，而我们只想改一个 id。旧 id 是新 uuid 的一个「词」，
// 不会出现在别的字段的中间（实测同构），所以直接替换是安全的。
//
// 唯一需要解析的是「补半截工具调用」那一步（`closeOpenToolCalls`），它只在下标
// 被截断时跑一次、只读不改已复制的行。
func cloneLines(src, dst, oldID, newID string, atSeq int) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	// 0o600 与 claude 自己写转录的权限一致：转录里可能有凭据片段，不能给同组/其他读。
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	oldB, newB := []byte(oldID), []byte(newID)
	br := bufio.NewReaderSize(in, 1<<20)
	w := bufio.NewWriterSize(out, 1<<20)
	// copied 是**已写出的完整行**（0 基下标 → 行内容），只在按行截断时才收集：
	// 补半截工具调用要回头扫一遍已复制的那些行。
	var copied [][]byte
	limit := 0
	if atSeq > 0 {
		limit = atSeq
		// 不按 `limit` 预分配：`atSeq` 是请求里给的物理行号，一份正常转录也就
		// 几万行；传 `1e9` 时 `make([][]byte, 0, 1e9)` 会直接申请几十 GB 内存。
		// 按需 append 即可。
		copied = make([][]byte, 0, min(limit, 1024))
	}
	written := 0
	for {
		line, readErr := br.ReadBytes('\n')
		complete := len(line) > 0 && line[len(line)-1] == '\n'
		if complete {
			replaced := bytes.ReplaceAll(line, oldB, newB)
			if _, err := w.Write(replaced); err != nil {
				out.Close()
				return err
			}
			if limit > 0 {
				copied = append(copied, replaced)
				written++
				// 到达分叉点：先补齐半截工具调用，然后停止复制。
				if written >= limit {
					if err := w.Flush(); err != nil {
						out.Close()
						return err
					}
					if err := closeOpenToolCalls(w, copied, newID); err != nil {
						out.Close()
						return err
					}
					// 合成行写进了同一个 bufio：**必须再 flush 一次**，否则它留在
					// 缓冲区里、随 out.Close() 一起丢掉——文件里就是一份「工具调用
					// 没有结果」的转录，正是这个函数要修的东西。
					if err := w.Flush(); err != nil {
						out.Close()
						return err
					}
					return out.Close()
				}
			}
		}
		// 没有换行结尾的残行（以及 EOF 时那一段不完整的）整段丢弃。
		if readErr != nil {
			break
		}
	}
	if err := w.Flush(); err != nil {
		out.Close()
		return err
	}
	// 走到这里说明**没在 atSeq 处截到**（atSeq 超过总行数，或转录本来就短）：
	// 整份都复制过去了，末端没有「半截」这回事，所以也不补。
	// **不要**把它改成无条件补——那会给最后一条已经闭合的 tool_use 挂一个假的
	// 「结果未知」，而它的真实结果就在下一行里。
	return out.Close()
}

// openToolCallText 是补出来的那条合成工具结果的正文本。
//
// 内容口径照 DSH 的 `forks` 版本（`dsh-session/src/repair.ts` 的 `CLOSER_TEXT`）：
// **不假装成功**，把「结果不知道」这件事明确告诉模型，并提醒带副作用的操作不要盲重试。
// 写成「成功」会让模型基于错误前提继续；写成空串则可能被当成「工具返回了空」。
const openToolCallText = "The history inherited by this branch records this tool call starting " +
	"but does not include its result. The parent session may have completed it after the fork point. " +
	"Decide whether to retry from the tool semantics: retry only if the operation is read-only or " +
	"idempotent; if it may have side effects, first verify external state or ask the user. " +
	"Do not retry blindly."

// closeOpenToolCalls 在按行截断的分叉里补齐「有 tool_use 但没有 tool_result」的调用。
//
// 为什么必须补：截断点几乎总是落在一个回合中间，而回合里最常见的一段是
// `assistant(tool_use)` → `user(tool_result)`。只复制到前者，新转录里就留着一个
// **永远等不到结果的工具调用**——CLI `--resume` 读这份历史时，模型看到的是
// 「我调了工具但没有任何返回」，轻则上下文错乱，重则工具调用协议不匹配（API 要求
// 每个 tool_use 都有配对结果）。DSH 在 `buildForkSeed` 里也是这么做的
// （`openTurnClosers`，cause 取 `forked`）。
//
// @param w 已写完截断前缀的输出流（这些合成行直接追加在它后面）
// @param copied 已复制的完整行（0 基下标 = 行号）
// @param sessionID 新会话 id（合成行也要带正确的 sessionId，否则归属校验会挑出来）
func closeOpenToolCalls(w io.Writer, copied [][]byte, sessionID string) error {
	if len(copied) == 0 {
		return nil
	}
	// 只统计「还没被结果认领」的 tool_use；按出现顺序保留，顺序进输出。
	pending := make([]string, 0, 4)
	seen := make(map[string]bool, 4)
	for _, line := range copied {
		var row struct {
			Type    string `json:"type"`
			Message struct {
				Content []struct {
					Type      string `json:"type"`
					ID        string `json:"id"`
					ToolUseID string `json:"tool_use_id"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil {
			continue
		}
		// content 可能是字符串（普通 user 消息），那时 Content 是空的，直接跳过。
		for _, part := range row.Message.Content {
			switch part.Type {
			case "tool_use":
				if part.ID != "" && !seen[part.ID] {
					seen[part.ID] = true
					pending = append(pending, part.ID)
				}
			case "tool_result":
				if part.ToolUseID == "" {
					continue
				}
				seen[part.ToolUseID] = true
				for i, id := range pending {
					if id == part.ToolUseID {
						pending = append(pending[:i], pending[i+1:]...)
						break
					}
				}
			}
		}
	}
	if len(pending) == 0 {
		return nil
	}
	// 一条 user 行装下所有缺结果的调用：CLI 自己也是这么写的（多个 tool_result 挤在
	// 一条 user 行的 content 数组里）。
	parts := make([]map[string]any, 0, len(pending))
	for _, id := range pending {
		parts = append(parts, map[string]any{
			"type":        "tool_result",
			"tool_use_id": id,
			"content":     openToolCallText,
			"is_error":    true,
		})
	}
	row := map[string]any{
		"type": "user",
		// 不写 uuid / parentUuid：这两者是 CLI 的消息链标识，编一个假的会与真实链路
		// 打架；缺省时 CLI 按顺序处理（实测 resume 正常）。
		"sessionId": sessionID,
		"message": map[string]any{
			"role":    "user",
			"content": parts,
		},
		// 标记这一行是我们合成的：排查时能一眼认出来，也方便将来清理。
		"isSyntheticToolResult": true,
	}
	enc, err := json.Marshal(row)
	if err != nil {
		return err
	}
	if _, err := w.Write(append(enc, '\n')); err != nil {
		return err
	}
	return nil
}

// cloneSidecar 复制 `<project>/<oldID>/` 这棵目录树，文本文件里的旧 id 一并换掉。
//
// 二进制文件（图片附件）原样复制：它们不含 id，走一遍字节替换只是浪费。
func cloneSidecar(srcDir, dstDir, oldID, newID string) error {
	st, err := os.Stat(srcDir)
	if err != nil || !st.IsDir() {
		// 没有旁路目录是常态（没跑过工具、没有子代理）。
		return nil
	}
	oldB, newB := []byte(oldID), []byte(newID)
	return filepath.WalkDir(srcDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, relErr := filepath.Rel(srcDir, path)
		if relErr != nil {
			return nil
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		if isTextBytes(data) {
			data = bytes.ReplaceAll(data, oldB, newB)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return nil
		}
		return os.WriteFile(target, data, 0o600)
	})
}

// isTextBytes 粗略判断是不是文本：含 NUL 的当二进制处理。
func isTextBytes(b []byte) bool {
	n := len(b)
	if n > 4096 {
		n = 4096
	}
	return !bytes.ContainsRune(b[:n], 0)
}

// TranscriptSize 返回某个会话在磁盘上占用的字节数：主转录（同 id 可能有多份，
// cwd 变过时会出现在多个 project 目录下）加上会话目录整棵树（子代理转录、
// 插话记账、workflows）。
//
// 只统计普通文件，软链不计（不跟随到工作区外）。读不到的条目按 0 算——
// 这是给人看的「大概多大」，不是配额，没必要为一次 stat 失败报错。
func TranscriptSize(projectsDir, id string) int64 {
	if !validSessionID(id) {
		return 0
	}
	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		return 0
	}
	var total int64
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(projectsDir, e.Name())
		if st, err := os.Lstat(filepath.Join(dir, id+".jsonl")); err == nil && st.Mode().IsRegular() {
			total += st.Size()
		}
		sub := filepath.Join(dir, id)
		if st, err := os.Lstat(sub); err != nil || !st.IsDir() {
			continue
		}
		_ = filepath.WalkDir(sub, func(_ string, d os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			if fi, err := d.Info(); err == nil {
				total += fi.Size()
			}
			return nil
		})
	}
	return total
}

// DeleteTranscript 删除某个会话在磁盘上的全部痕迹：主转录 `<project>/<id>.jsonl`
// 与会话目录 `<project>/<id>/`（子代理转录、插话记账、workflows 都在它下面）。
//
// 由「删除对话」调用，**必须等会话进程退出之后再调**：CLI 收尾时还会往转录里追加
// 最后几行，先删文件的话它会把文件重新建出来，留下一个半截的转录。
//
// 同 id 在多个 project 目录下都有转录是可能的（cwd 变过），全部删掉——
// findTranscript 只返回最新的那一份，留着其余的等于「删了还在历史里」。
//
// 顺手清掉按路径记账的两张缓存（见 prunePathCache）：文件没了，条目不会自己消失。
//
// 返回 ErrTranscriptNotFound 表示本来就没有转录（空对话），调用方按成功处理。
func DeleteTranscript(projectsDir, id string) error {
	if !validSessionID(id) {
		return ErrTranscriptNotFound
	}
	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return ErrTranscriptNotFound
		}
		return err
	}
	removed := false
	var firstErr error
	keep := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(projectsDir, e.Name())
		// 主转录：只删普通文件，软链一律跳过（不跟随到别处去）。
		file := filepath.Join(dir, id+".jsonl")
		if st, err := os.Lstat(file); err == nil && st.Mode().IsRegular() {
			if err := os.Remove(file); err != nil {
				keep(err)
			} else {
				removed = true
			}
		}
		sub := filepath.Join(dir, id)
		st, err := os.Lstat(sub)
		if err != nil {
			continue
		}
		// 会话目录是 claude 自己建的；万一它是软链，只删链接本身。
		if st.IsDir() {
			if err := os.RemoveAll(sub); err != nil {
				keep(err)
			} else {
				removed = true
			}
			continue
		}
		if err := os.Remove(sub); err != nil {
			keep(err)
		} else {
			removed = true
		}
	}
	// 缓存按路径记账，文件删掉之后条目还在：不顺手清的话它们会一直躺到进程重启，
	// 而删除恰恰是「这些 id 不会再被问到」最确定的时刻。
	prunePathCache(id)
	if !removed && firstErr == nil {
		return ErrTranscriptNotFound
	}
	return firstErr
}

func validSessionID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// prunePathCache 清掉与某个会话 id 相关的缓存条目（删除对话时调用）。
//
// 两张缓存都按绝对路径记账：主转录摘要（`summaryCache`）与会话目录下每个子代理的
// 累计用量（`subagentUsageCache`）。文件删掉之后条目不会自己消失——它们只在
// 「同一路径再次被扫到、内容变了」时才更新，而这些 id 永远不会再出现。
// 判据按**完整路径段**匹配（`/<id>.jsonl` 或 `/<id>/…`），不用子串：两个 id 互为
// 前缀时子串匹配会误删别人的条目。
func prunePathCache(id string) {
	sep := string(filepath.Separator)
	hit := func(p string) bool {
		return strings.Contains(p, sep+id+".jsonl") || strings.Contains(p, sep+id+sep)
	}
	summaryCache.mu.Lock()
	for p := range summaryCache.m {
		if hit(p) {
			delete(summaryCache.m, p)
		}
	}
	summaryCache.mu.Unlock()

	subagentUsageCache.mu.Lock()
	for p := range subagentUsageCache.m {
		if hit(p) {
			delete(subagentUsageCache.m, p)
		}
	}
	subagentUsageCache.mu.Unlock()
}

// SubagentMeta 是子代理转录旁的 meta.json（best-effort：读不到不算错）。
type SubagentMeta struct {
	AgentType   string `json:"agentType,omitempty"`
	Description string `json:"description,omitempty"`
	ToolUseID   string `json:"toolUseId,omitempty"`
	SpawnDepth  int    `json:"spawnDepth,omitempty"`
	Finished    bool   `json:"finished,omitempty"`
}

// SubagentTranscript 是一个子代理的对话回放。
type SubagentTranscript struct {
	Transcript
	// Agent 是 claude 给这个子代理的 id（也是任务 id）。
	Agent string        `json:"agent"`
	Meta  *SubagentMeta `json:"meta,omitempty"`
}

// LoadSubagentTranscript 读取子代理的转录。
//
// 子代理的对话**不在主转录里**：主 jsonl 没有 sidechain 行，claude 把它单独写在
// <project>/<session>/subagents/agent-<agent>.jsonl（嵌套子代理再深一层，本函数
// 只取直接子级）。所以「查看子代理对话」必须走这条旁路，不能靠回放主转录。
func LoadSubagentTranscript(projectsDir, sessionID, agentID string) (SubagentTranscript, error) {
	if !validSessionID(sessionID) || !validAgentID(agentID) {
		return SubagentTranscript{}, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, sessionID)
	if err != nil {
		return SubagentTranscript{}, err
	}
	dir := filepath.Join(filepath.Dir(path), sessionID, "subagents")
	f, err := os.Open(filepath.Join(dir, "agent-"+agentID+".jsonl"))
	if err != nil {
		if os.IsNotExist(err) {
			return SubagentTranscript{}, ErrTranscriptNotFound
		}
		return SubagentTranscript{}, err
	}
	defer f.Close()

	// 子代理转录里的图片也外置：它们落在**主会话**的 `images/` 下（与主转录共用一份
	// 内容寻址目录），所以 `ImagePath(projectsDir, sessionID, sha)` 对两边都成立，
	// 删除 / 分叉也只需处理会话目录一处。
	tr, err := scanTranscript(f, agentID, true, newImageStore(filepath.Join(filepath.Dir(path), sessionID)), nil, ScanOptions{})
	if err != nil {
		return SubagentTranscript{}, err
	}
	out := SubagentTranscript{Transcript: tr, Agent: agentID}
	if b, err := os.ReadFile(filepath.Join(dir, "agent-"+agentID+".meta.json")); err == nil {
		var meta SubagentMeta
		if json.Unmarshal(b, &meta) == nil {
			out.Meta = &meta
		}
	}
	return out, nil
}

// validAgentID 只接受字母数字与 '-' '_'：agent id 来自前端，不能拼路径。
func validAgentID(id string) bool {
	if len(id) < 1 || len(id) > 128 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// LocateRows 把一串「行身份」（CLI 写在每行 `uuid` 字段里的值）映射成物理行号。
//
// 为什么要它：实时流造出来的条目一开始没有行号（那时内容还没落盘），而「从这条回复
// 分叉」需要行号（`at_seq` 截的是磁盘上的行）。回合结束后转录已经写好，用实时帧
// 带回来的 `uuid` 就能把行号补齐——实测 2.1.336，同一条消息在实时帧与转录里的
// `uuid` 是**同一个值**，所以这个映射是可靠的，不需要「重读整份转录再合并」那一套
// 容易把顺序、时间戳、用量弄乱的重建。
//
// 找不到的 key 不出现在返回值里（调用方据此知道「这条还没落盘」）。
// 同一 uuid 出现多次时取**最后一次**：CLI 会把同一条消息的多个内容块拆成多行，
// 行的物理顺序就是内容顺序，取最后一个才是这条消息「结束」的位置。
func LocateRows(projectsDir, id string, keys []string) (map[string]int, error) {
	if len(keys) == 0 {
		return map[string]int{}, nil
	}
	if !validSessionID(id) {
		return nil, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	want := make(map[string]bool, len(keys))
	for _, k := range keys {
		if k != "" {
			want[k] = true
		}
	}
	out := make(map[string]int, len(want))
	physical := 0
	// 只认 `uuid` 一个字段：这里不需要走 `scanTranscript` 那套过滤（被过滤掉的行
	// 同样有 uuid，而我们要的正是**所有**行的物理编号）。
	err = scanLines(f, 8<<20, func(line []byte) bool {
		row := physical
		physical++
		var meta struct {
			UUID string `json:"uuid"`
		}
		if json.Unmarshal(line, &meta) != nil || meta.UUID == "" {
			return true
		}
		if want[meta.UUID] {
			out[meta.UUID] = row
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// TailGoalStatuses 从转录**末尾**读出「只在磁盘上、实时流不下发」的那几行。
//
// 目前两种，都验证过 stream-json **不会**发给我们（实测 2.1.337，判定失败与判定
// 成功两类会话各跑过，带不带 `--include-hook-events` 都一样）：

//   - `attachment/goal_status`（非 sentinel 的那些 = 判定结果）；
//   - `system/stop_hook_summary`（hook 汇总，带不带 hookErrors 都只有它）。
//
// 于是界面只能靠「刷新页面整份回放」才看得到——这正是用户报的「目标已达成 / 停止
// 检查失败都要刷新才出现」。前端在**回合结束**时调这个接口补一次。
//
// 为什么单独一条路径，不复用 `LoadTranscript`：那个会把整份转录扫一遍（最多 20k 行 /
// 16MB）、解每一行的 JSON、还要算行号与子代理状态。这里每轮对话结束都会被调一次，
// 拿整份扫描只为末尾几行不划算。
//
// 从文件尾往前读 `tailBytes`，按行切开、从后往前收；读不全时返回已收到的部分，
// **不报错**：调用方只是少一两条提示，下一轮结束会再试。
func TailGoalStatuses(projectsDir, id string, tailBytes int64, limit int) ([]json.RawMessage, error) {
	if !validSessionID(id) {
		return nil, ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := st.Size()
	start := int64(0)
	if tailBytes > 0 && size > tailBytes {
		start = size - tailBytes
	}
	buf := make([]byte, size-start)
	// ReadAt 读短（尾部那点不足一个块）时返回 io.EOF，但 buf 里已经是全部内容。
	if _, err := f.ReadAt(buf, start); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	lines := bytes.Split(buf, []byte("\n"))
	// 起点可能切在一行中间：丢掉第一段（除非我们就是从文件头开始读的）。
	if start > 0 && len(lines) > 0 {
		lines = lines[1:]
	}
	out := make([]json.RawMessage, 0, limit)
	for i := len(lines) - 1; i >= 0 && len(out) < limit; i-- {
		line := bytes.TrimSpace(lines[i])
		if len(line) == 0 {
			continue
		}
		// 先做一个便宜的字节预筛：这两串都在 JSON 里以 `"type":"…"` 的形式出现。
		if !bytes.Contains(line, []byte("goal_status")) && !bytes.Contains(line, []byte("stop_hook_summary")) {
			continue
		}
		if !isTailOnlyRow(line) {
			continue
		}
		out = append(out, json.RawMessage(append([]byte(nil), line...)))
	}
	// 倒着收进来的，正回去（调用方按时间顺序接在消息流后面）。
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

// isTailOnlyRow 判断这一行是不是「只写磁盘、实时流不下发」的那种，且值得补。
//
// 两处过滤都不是多余的：
//   - `goal_status` 的 **sentinel** 行是「设 / 清目标」的回执，条件原文已经在用户的
//     `/goal …` 气泡里（`applyUser` 还原），补回去就是同一句话说两遍；
//   - `stop_hook_summary` **没有 hookErrors 就不值得说**：正常的 Stop hook 每轮都会
//     写一条，全是空数组，补回去只会在消息流末尾刷一串空提示。
func isTailOnlyRow(line []byte) bool {
	var probe struct {
		Type       string `json:"type"`
		Subtype    string `json:"subtype"`
		Attachment struct {
			Type     string `json:"type"`
			Sentinel bool   `json:"sentinel"`
		} `json:"attachment"`
		HookErrors []string `json:"hookErrors"`
	}
	if err := json.Unmarshal(line, &probe); err != nil {
		return false
	}
	switch probe.Type {
	case "attachment":
		return probe.Attachment.Type == "goal_status" && !probe.Attachment.Sentinel
	case "system":
		return probe.Subtype == "stop_hook_summary" && len(probe.HookErrors) > 0
	default:
		return false
	}
}
