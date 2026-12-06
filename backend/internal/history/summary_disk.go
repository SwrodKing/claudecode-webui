package history

import (
	"encoding/json"
	"log"
	"os"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// 列表摘要的磁盘缓存。
//
// **为什么需要它**：`summaryCache`（见 history.go）只在内存里，进程一重启就空。
// 而 `List` 会对**每一份**转录从头扫一遍（逐行 JSON 解码，单份上限 20000 行）——
// 实测 40 份 × 20000 行（407 MB）要 8.5 秒，而这条请求正是首屏 `/api/conversations`
// 的唯一耗时来源：冷启动后第一台打开前端的设备要等这么久（「正在连接服务…」），
// 第二台设备几乎瞬间（内存缓存已经热了）。
//
// 落盘之后，重启的代价从「重扫全部字节」降到「逐份 stat + 只重扫变过的那几份」。
// 校验规则与内存缓存完全一致（mtime + size + inode + ctime，见 `cachedSummary`），
// 所以「保留 mtime 的整文件替换」照样会被识别出来。
//
// **改 `summarize` 的口径（标题规则、消息计数、时间轴）时必须 bump
// `summaryDiskSchema`**：否则老缓存会把旧标题一直带下去，而且没有任何东西会纠正它
// ——调试时会以为是新逻辑没生效。

// summaryDiskSchema 是缓存文件的格式与摘要口径版本。口径变了就 +1。
const summaryDiskSchema = 1

// diskSummaryEntry 是一条落盘摘要。
//
// 时间用 UnixNano 而不是 time.Time：这份文件只给我们自己读，数字比较更直接，
// 也避免时区/精度在序列化里绕一圈。
type diskSummaryEntry struct {
	ModTime int64   `json:"mod_time"`
	Size    int64   `json:"size"`
	Inode   uint64  `json:"inode"`
	Ctime   int64   `json:"ctime"`
	Session Session `json:"session"`
}

type diskSummaryFile struct {
	Schema  int                         `json:"schema"`
	Entries map[string]diskSummaryEntry `json:"entries"`
}

// summaryDisk 是磁盘缓存的状态：路径 + 是否已经读过一次。
//
// **不是一个独立的第二份缓存**：读出来之后直接灌进 `summaryCache.m`，之后一律走
// 内存那份（每条仍然按当前 stat 校验）。这样「写盘」只需要写内存快照，不会出现
// 「内存有 A、盘上有 B」的两份真相。
var summaryDisk = struct {
	mu     sync.Mutex
	path   string
	loaded bool
	// writeMu 让整份回写串行化：并发 flush 会各拍一份快照、互相 rename 覆盖，
	// 每份都合法但顺序不确定；排队进来先看 dirty，通常直接空跑。
	writeMu sync.Mutex
	// lastWrite 是上一次成功写完的时刻，用于把密集改动合并成一次写。
	lastWrite time.Time
	// loading 非 nil 表示第一个调用者正在读盘：其余调用者等它关闭再继续。
	// 少了这一步，开机时两台设备同时打开前端会各扫一遍全部转录（缓存还没灌完，
	// 两边都当自己是空的）。
	loading chan struct{}
}{}

// writeErrOnce 让写盘失败只记一行日志：它能自愈（下次 List 还会再写），
// 但用户需要知道「下次重启会重新慢一次」。
var writeErrOnce sync.Once

// SetSummaryCacheFile 指定摘要缓存的落盘路径（空串 = 关闭，仅用内存缓存）。
//
// 由装配层在启动时调用一次（`CCWEB_DATA_DIR/history-summaries.json`）。测试里也会
// 用临时文件打开它。
func SetSummaryCacheFile(path string) {
	summaryDisk.mu.Lock()
	summaryDisk.path = path
	summaryDisk.loaded = false
	summaryDisk.lastWrite = time.Time{}
	summaryDisk.mu.Unlock()
}

// primeSummaryCacheFromDisk 把上次进程留下的摘要灌进内存缓存。
//
// 只在配置了路径时做，且一次进程只读一遍。读不到 / 解析失败 / 版本对不上都当作
// 「没有缓存」处理：这时退化成原来的行为（全量扫一遍），不影响正确性。
func primeSummaryCacheFromDisk() {
	summaryDisk.mu.Lock()
	if summaryDisk.path == "" || summaryDisk.loaded {
		summaryDisk.mu.Unlock()
		return
	}
	if ch := summaryDisk.loading; ch != nil {
		summaryDisk.mu.Unlock()
		<-ch
		return
	}
	ch := make(chan struct{})
	summaryDisk.loading = ch
	path := summaryDisk.path
	summaryDisk.mu.Unlock()

	defer func() {
		summaryDisk.mu.Lock()
		summaryDisk.loaded = true
		summaryDisk.loading = nil
		summaryDisk.mu.Unlock()
		close(ch)
	}()

	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var file diskSummaryFile
	if err := json.Unmarshal(data, &file); err != nil {
		return
	}
	if file.Schema != summaryDiskSchema {
		return
	}

	summaryCache.mu.Lock()
	defer summaryCache.mu.Unlock()
	for p, e := range file.Entries {
		// 内存里已有的优先：它可能刚被本次进程扫过，盘上那份是旧的。
		if _, ok := summaryCache.m[p]; ok {
			continue
		}
		summaryCache.m[p] = summaryEntry{
			modTime: time.Unix(0, e.ModTime),
			size:    e.Size,
			inode:   e.Inode,
			ctime:   e.Ctime,
			sess:    e.Session,
		}
	}
}

// summaryFlushMinInterval 是两次整份回写之间的最小间隔。
//
// 批量删除、连续新建、多设备同时操作都会在很短时间内触发多次 List，而每次
// 「有变化」都要整份重写（400 条约 177 KB）。间隔内的改动合并成一次写：dirty 留着，
// 下一个 List 再写。缓存是可再生的，晚写最多让下次启动多扫几份，不会写错；
// 进程若在此之前退出，丢的也只是这几条新摘要（下次启动按 stat 重扫）。
var summaryFlushMinInterval = time.Second

// flushSummaryDisk 把内存里的摘要整份写回磁盘（原子替换）。
//
// 只在本次 List 真的扫过 / 删过条目时写：没有变化就不产生 I/O。
// 同一时刻只有一个 writer；间隔内的改动合并到下一次。
func flushSummaryDisk() {
	summaryDisk.mu.Lock()
	path := summaryDisk.path
	summaryDisk.mu.Unlock()
	if path == "" {
		return
	}

	summaryDisk.writeMu.Lock()
	defer summaryDisk.writeMu.Unlock()

	summaryCache.mu.Lock()
	if !summaryCache.dirty {
		summaryCache.mu.Unlock()
		return
	}
	summaryDisk.mu.Lock()
	tooSoon := !summaryDisk.lastWrite.IsZero() && time.Since(summaryDisk.lastWrite) < summaryFlushMinInterval
	summaryDisk.mu.Unlock()
	if tooSoon {
		summaryCache.mu.Unlock()
		return
	}
	entries := make(map[string]diskSummaryEntry, len(summaryCache.m))
	for p, e := range summaryCache.m {
		entries[p] = diskSummaryEntry{
			ModTime: e.modTime.UnixNano(),
			Size:    e.size,
			Inode:   e.inode,
			Ctime:   e.ctime,
			Session: e.sess,
		}
	}
	// 先清标记再写：写盘期间别的请求又扫了文件会重新置 true，那次会自己再写一遍
	// ——多写一次无害，漏写才会让下次重启白扫。
	summaryCache.dirty = false
	summaryCache.mu.Unlock()

	data, err := json.Marshal(diskSummaryFile{Schema: summaryDiskSchema, Entries: entries})
	if err == nil {
		// 丢了重扫一次就好，所以 BestEffort（跳过 fsync）：这份文件每次扫到新转录都会
		// 重写，而它只是加速缓存，不是权威数据。落盘本身仍走项目统一的原子替换。
		err = atomicfile.Write(path, data, atomicfile.Options{BestEffort: true, Prefix: ".history-summaries-*"})
	}
	if err != nil {
		summaryCache.mu.Lock()
		summaryCache.dirty = true
		summaryCache.mu.Unlock()
		writeErrOnce.Do(func() {
			// 不影响请求：只是下次启动会退化成全量扫描。
			log.Printf("history: 摘要缓存写入失败（下次启动会重扫转录）: %v", err)
		})
		return
	}
	summaryDisk.mu.Lock()
	summaryDisk.lastWrite = time.Now()
	summaryDisk.mu.Unlock()
}
