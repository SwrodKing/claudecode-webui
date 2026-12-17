package usagestat

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// Store 是账本：扫描进度（meta.json）+ 按 UTC 天分片的用量（day-*.json）。
//
// # 落盘布局
//
//	<dir>/meta.json            跟踪起点、是否启用、每份转录的扫描进度
//	<dir>/day-20261213.json    那一天的桶（UTC 小时 × 模型）
//	<dir>/day-20261213-p1.json 同一天的分片（单份超过 dayFileMaxBytes 时）
//
// # 为什么按天分文件
//
// 一份大 JSON 每次 flush 都要「读回整份 → 合并 → 写回整份」。而「今天」这个桶
// 每次扫描都在变，合成一份就等于「改一个数重写全部历史」，耗时随在用天数线性增长，
// 最后变成每次扫描都写几 MB。按天分之后一次 flush 只碰当天那一两份，
// 历史文件写完就再也不用读——所以 `dayFileMaxBytes` 才是真正的兜底：
// 「一天里桶特别多」的极端情况会被切成 part，不会让当天的文件无限膨胀。
//
// # 为什么进度要和用量分开存
//
// 用量是**可重建**的权威数据（转录还在，删了账本重扫就回来）；进度只是加速缓存
// （丢了就全量重扫一次）。两者写在同一个文件里的话，一次进度更新（每次扫描都会
// 改 offset）就要把整份用量重写一遍。
type Store struct {
	dir string

	mu sync.RWMutex
	// meta 是扫描进度与开关。session 条目随磁盘上的转录增减，prune 时清掉消失的。
	meta metaState
	// enabled 是否统计。关掉时不扫描、也不清已有账本（重新打开可以从旧 offset 续读）。
	enabled bool

	// dirty 是还没落盘的桶：`day -> hour -> model -> Usage`。
	//
	// 按天分组是因为 flush 的粒度就是「天」：一次扫描通常会落到 1–2 天里
	// （跨零点的那一轮除外），其余历史天不用碰。
	dirty map[string]map[string]map[string]Usage

	// writeMu 串行化 flush（合并 → 写盘 → 清 dirty）。mu 只保护内存态，
	// 写盘不能占着它——读请求（Query）会因此被一次 fsync 挡住。
	writeMu sync.Mutex

	// lastFlush 让密集扫描合并成一次写（同 summary_disk 的 summaryFlushMinInterval）。
	lastFlush time.Time

	// dayFileMax 是单份日账本的分片阈值（字节）。默认 dayFileMaxBytes；
	// 测试会把它调小来验证分片逻辑，不要在生产路径上改它。
	dayFileMax int

	// scanMu 保证同一时刻只有一次扫描在跑。
	scanMu sync.Mutex
	// loading 是给「第一个调用者正在读盘」用的（进程刚起来、两次扫描撞在一起时，
	// 后者不必自己再读一遍）。
	loading chan struct{}
	loaded  bool
}

type metaState struct {
	Schema int `json:"schema"`
	// TrackingSince 是**最早**一次启用的时刻（UTC），只用于展示「从什么时候开始统计」。
	//
	// 它**不参与过滤**：老对话的历史也算进来（实测 640 份转录 / 1.46GB 全扫 3.8 秒，
	// 冷盘也就十几秒，后台扫一次即可）。留着它是为了让界面能回答「这份数从哪天起」，
	// 也是将来真要「只统计某个时刻之后」时的唯一凭据——但不要拿它去挡扫描。
	TrackingSince time.Time `json:"tracking_since"`
	// Sessions 是每份转录的进度，键是绝对路径。
	Sessions map[string]sessionFile `json:"sessions"`
}

// flushMinInterval 是两次写盘之间的最小间隔：扫描循环很密（每轮都可能改 offset），
// 每个 offset 变化都写一次盘纯属浪费。间隔内的改动合并到下一次。
const flushMinInterval = 5 * time.Second

// Open 打开账本目录并读入 meta。目录不存在时创建。
//
// 读不到 / 版本对不上 / 解析失败一律当「没有账本」：这时退化成全新开始
// （按需全量扫一次），不影响正确性，也不会把旧口径的数带进界面。
func Open(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("usagestat: 目录为空")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("usagestat: 建目录 %s: %w", dir, err)
	}
	s := &Store{
		dir:        dir,
		dirty:      map[string]map[string]map[string]Usage{},
		meta:       metaState{Sessions: map[string]sessionFile{}},
		dayFileMax: dayFileMaxBytes,
	}
	if err := s.loadMeta(); err != nil {
		return nil, err
	}
	return s, nil
}

// Dir 返回账本目录（测试与诊断用）。
func (s *Store) Dir() string { return s.dir }

func (s *Store) metaPath() string { return filepath.Join(s.dir, "meta.json") }

// dayPath 返回某天账本的文件名；seq>0 时是分片。
func (s *Store) dayPath(day string, seq int) string {
	if seq == 0 {
		return filepath.Join(s.dir, "day-"+day+".json")
	}
	return filepath.Join(s.dir, "day-"+day+"-p"+strconv.Itoa(seq)+".json")
}

// loadMeta 读 meta.json。不存在 = 全新账本（首次启用时由 SetEnabled 写 tracking_since）。
func (s *Store) loadMeta() error {
	data, err := os.ReadFile(s.metaPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("usagestat: 读 %s: %w", s.metaPath(), err)
	}
	var m metaState
	if err := json.Unmarshal(data, &m); err != nil || m.Schema != schemaVersion {
		// 版本对不上就是「另一种口径的账本」：整份丢弃，别把两套口径混着求和。
		return nil
	}
	if m.Sessions == nil {
		m.Sessions = map[string]sessionFile{}
	}
	s.mu.Lock()
	s.meta = m
	s.mu.Unlock()
	return nil
}

// Enabled 报告统计是否开启。
func (s *Store) Enabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.enabled
}

// SetEnabled 开关统计。
//
// 关掉**不清账本**：用户可能只是想暂时不扫，重新打开还能接着用已有数据。
// tracking_since 只在第一次启用时写一次，之后不再变（它是「从哪天起有这个功能」
// 的事实，不是过滤条件）。
func (s *Store) SetEnabled(on bool) error {
	s.mu.Lock()
	s.enabled = on
	if on && s.meta.TrackingSince.IsZero() {
		s.meta.TrackingSince = time.Now().UTC()
	}
	s.mu.Unlock()
	return s.saveMeta()
}

// TrackingSince 返回统计起点（零值表示还没启用过）。
func (s *Store) TrackingSince() time.Time {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.meta.TrackingSince
}

// saveMeta 原子写 meta.json。
func (s *Store) saveMeta() error {
	s.mu.RLock()
	data, err := json.Marshal(metaState{
		Schema:        schemaVersion,
		TrackingSince: s.meta.TrackingSince,
		Sessions:      s.meta.Sessions,
	})
	s.mu.RUnlock()
	if err != nil {
		return fmt.Errorf("usagestat: 序列化 meta: %w", err)
	}
	// meta 是加速缓存（丢了重扫即可），所以 BestEffort 跳过 fsync。
	if err := atomicfile.Write(s.metaPath(), data, atomicfile.Options{BestEffort: true, Prefix: ".usage-meta-"}); err != nil {
		return fmt.Errorf("usagestat: 写 meta: %w", err)
	}
	return nil
}

// addUsage 把一条 assistant 请求计进「小时 × 模型」桶。
func (s *Store) addUsage(at time.Time, model string, v Usage) {
	day := DayKey(at)
	hour := BucketKey(at)
	if hour == "" {
		return
	}
	if model == "" {
		model = "unknown"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	byHour := s.dirty[day]
	if byHour == nil {
		byHour = map[string]map[string]Usage{}
		s.dirty[day] = byHour
	}
	byModel := byHour[hour]
	if byModel == nil {
		byModel = map[string]Usage{}
		byHour[hour] = byModel
	}
	cur := byModel[model]
	cur.Add(v)
	byModel[model] = cur
}

// updateProgress 记录一份转录的扫描进度。
func (s *Store) updateProgress(path string, st sessionFile) {
	s.mu.Lock()
	s.meta.Sessions[path] = st
	s.mu.Unlock()
}

// progress 读一份转录的进度。
func (s *Store) progress(path string) (sessionFile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st, ok := s.meta.Sessions[path]
	return st, ok
}

// pruneProgress 清掉磁盘上已经不存在的转录的进度条目。
//
// 必须做：不清理的话 meta.json 会随「历史上建过的每条对话」永久增长，
// 而它每次 flush 都要整份读写。调用方给出本次扫到的全部路径。
func (s *Store) pruneProgress(seen map[string]bool) {
	s.mu.Lock()
	removed := false
	for p := range s.meta.Sessions {
		if !seen[p] {
			delete(s.meta.Sessions, p)
			removed = true
		}
	}
	s.mu.Unlock()
	if removed {
		_ = s.saveMeta()
	}
}

// Flush 把内存里的桶落盘。
//
// 只在真的有待写数据时动盘；同一时刻只有一个 writer；间隔太近就留到下一次
// （dirty 不清，下轮再写）。空天数会跳过。
func (s *Store) Flush(force bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.mu.RLock()
	if len(s.dirty) == 0 {
		s.mu.RUnlock()
		return nil
	}
	if !force && !s.lastFlush.IsZero() && time.Since(s.lastFlush) < flushMinInterval {
		s.mu.RUnlock()
		return nil
	}
	// 取走 dirty 的副本：写盘期间可能又扫出新桶，那些应当留到下一轮，
	// 而不是被这次写盘吃掉（写盘失败的话就全丢了）。
	snapshot := s.dirty
	s.dirty = map[string]map[string]map[string]Usage{}
	s.mu.RUnlock()

	var firstErr error
	for day, byHour := range snapshot {
		if err := s.writeDay(day, byHour); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			// 写失败的桶放回去：下次 flush 再试，别静默丢账。
			s.mu.Lock()
			back, ok := s.dirty[day]
			if !ok {
				back = map[string]map[string]Usage{}
				s.dirty[day] = back
			}
			for hour, byModel := range byHour {
				dst := back[hour]
				if dst == nil {
					dst = map[string]Usage{}
					back[hour] = dst
				}
				for model, v := range byModel {
					cur := dst[model]
					cur.Add(v)
					dst[model] = cur
				}
			}
			s.mu.Unlock()
		}
	}
	if firstErr == nil {
		s.mu.Lock()
		s.lastFlush = time.Now()
		s.mu.Unlock()
	}
	_ = s.saveMeta()
	return firstErr
}

// writeDay 把一天的桶合并进那一天的账本文件（必要时另起分片）。
//
// 从来只改**最后一片**：历史分片写完就不再碰，所以「改了今天的一个数」不会
// 触发重写历史。
func (s *Store) writeDay(day string, byHour map[string]map[string]Usage) error {
	seq, cur, err := s.loadLastPart(day)
	if err != nil {
		return err
	}
	if cur.Buckets == nil {
		cur.Buckets = map[string]map[string]Usage{}
	}
	// 判据是「这一批并进去**之后**会不会超」。第一片会一直长到接近上限才切换，
	// 之后每一片同样如此——历史分片写完就再也不碰，只有最后一片在变，
	// 这才是按天分文件想换到的东西。
	//
	// 不用「已经超了才切」：那样阈值永远差一口气（每批都刚好塞到不超为止，
	// 下一批再塞就必超），单片会无限逼近上限而不切换，等于没分片。
	if usagestatEstimateWith(cur.Buckets, byHour) > s.dayFileMax {
		if seq < maxParts {
			next := DayFile{Schema: schemaVersion, Day: day, Seq: seq + 1, Buckets: copyBuckets(byHour)}
			return s.writeDayFile(next)
		}
		// 分片数也到顶了：只能往最后一片里塞。这条日志是「该加新维度了」的信号。
		log.Printf("usagestat: %s 的分片数已达上限 %d，继续并入最后一片", day, maxParts)
	}
	for hour, byModel := range byHour {
		dst := cur.Buckets[hour]
		if dst == nil {
			dst = map[string]Usage{}
			cur.Buckets[hour] = dst
		}
		for model, v := range byModel {
			u := dst[model]
			u.Add(v)
			dst[model] = u
		}
	}
	return s.writeDayFile(cur)
}

// maxParts 是单日分片数上限。按 dayFileMaxBytes 折算，256KB × 64 ≈ 16MB/天，
// 那已经远超「一天里正常能产生的桶数」，再往上说明这个部署的模型维度爆炸了。
const maxParts = 64

// loadLastPart 找某天最后一个分片并读出来（不存在则返回空账本，seq=0）。
func (s *Store) loadLastPart(day string) (int, DayFile, error) {
	seq := 0
	for {
		if _, err := os.Stat(s.dayPath(day, seq+1)); err != nil {
			break
		}
		seq++
	}
	path := s.dayPath(day, seq)
	cur := DayFile{Schema: schemaVersion, Day: day, Seq: seq, Buckets: map[string]map[string]Usage{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return seq, cur, nil
		}
		return seq, cur, fmt.Errorf("usagestat: 读 %s: %w", path, err)
	}
	var f DayFile
	if err := json.Unmarshal(data, &f); err != nil || f.Schema != schemaVersion {
		// 坏文件：这份内容丢了（账本不是权威数据，转录还在就能重扫），
		// 但**不能覆写一半**——按「空账本继续追加」处理，并记一行日志。
		log.Printf("usagestat: %s 无法解析，按空账本重建这一片: %v", path, err)
		return seq, cur, nil
	}
	if f.Buckets != nil {
		cur.Buckets = f.Buckets
	}
	return seq, cur, nil
}

func (s *Store) writeDayFile(f DayFile) error {
	data, err := json.Marshal(f)
	if err != nil {
		return fmt.Errorf("usagestat: 序列化 %s: %w", f.Day, err)
	}
	if err := atomicfile.Write(s.dayPath(f.Day, f.Seq), data, atomicfile.Options{BestEffort: true, Prefix: ".usage-day-"}); err != nil {
		return fmt.Errorf("usagestat: 写 %s 第 %d 片: %w", f.Day, f.Seq, err)
	}
	return nil
}

// usagestatEstimate 估算一天账本序列化后的字节数（用于分片判断）。
func usagestatEstimate(buckets map[string]map[string]Usage) int {
	n := 0
	for _, byModel := range buckets {
		n += len(byModel)
	}
	return n * bucketEntrySize
}

// usagestatEstimateWith 估算「把 add 并进 base 之后」的条目数：两者的小时键若有
// 重叠，重叠那几个模型不能算两遍。
func usagestatEstimateWith(base, add map[string]map[string]Usage) int {
	models := map[string]struct{}{}
	for hour, byModel := range base {
		for model := range byModel {
			models[hour+"\x00"+model] = struct{}{}
		}
	}
	for hour, byModel := range add {
		for model := range byModel {
			models[hour+"\x00"+model] = struct{}{}
		}
	}
	return len(models) * bucketEntrySize
}

func copyBuckets(src map[string]map[string]Usage) map[string]map[string]Usage {
	out := make(map[string]map[string]Usage, len(src))
	for hour, byModel := range src {
		dst := make(map[string]Usage, len(byModel))
		for model, v := range byModel {
			dst[model] = v
		}
		out[hour] = dst
	}
	return out
}

// dayFiles 列出某天要读的全部文件（主片 + 分片），按 seq 升序。
func (s *Store) dayFiles(day string) []string {
	var out []string
	for seq := 0; seq <= maxParts; seq++ {
		p := s.dayPath(day, seq)
		if _, err := os.Stat(p); err != nil {
			if seq == 0 {
				continue
			}
			break
		}
		out = append(out, p)
	}
	return out
}

// readDay 汇总某天的全部桶（跨分片合并）。
func (s *Store) readDay(day string) map[string]map[string]Usage {
	out := map[string]map[string]Usage{}
	for _, p := range s.dayFiles(day) {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var f DayFile
		if json.Unmarshal(data, &f) != nil || f.Schema != schemaVersion {
			continue
		}
		for hour, byModel := range f.Buckets {
			dst := out[hour]
			if dst == nil {
				dst = map[string]Usage{}
				out[hour] = dst
			}
			for model, v := range byModel {
				u := dst[model]
				u.Add(v)
				dst[model] = u
			}
		}
	}
	return out
}

// dayRange 返回 from..to 覆盖到的 UTC 日期列表（含两端）。
func dayRange(from, to time.Time) []string {
	start := from.UTC().Truncate(24 * time.Hour)
	end := to.UTC().Truncate(24 * time.Hour)
	var out []string
	for d := start; !d.After(end); d = d.AddDate(0, 0, 1) {
		out = append(out, DayKey(d))
	}
	return out
}

// HourBucket 是查询结果里的一个小时桶。
//
// `Hour` 是 UTC 整点键（`2026030114`，与账本键同形）。**不是 RFC3339**：
// 前端要把它按用户时区还原成时刻（`lib/usageRange.utcHourToMs`），一个紧凑键
// 比带时区后缀的字符串少一次格式化/解析，也少一处会漂移的格式约定。
type HourBucket struct {
	Hour  string `json:"hour"`
	Model string `json:"model,omitempty"`
	Usage Usage  `json:"usage"`
}

// RangeOptions 是一次查询的区间（from/to 是绝对时刻，时区由调用方决定）。
type RangeOptions struct {
	From time.Time
	To   time.Time
}

// Query 汇总区间内的桶。返回按小时升序的切片；model 维度已展开。
//
// **区间裁剪是小时粒度的、且两端都含**：
//
//   - 左端：只取 `>= BucketKey(from)` 的小时；
//   - 右端：只取**开头早于 to** 的小时，判据是「这个小时间的起点 < to」，即
//     `<= BucketKey(to)` —— **不是 `<`**。写成 `<` 的话，`to = 现在` 会把
//     「当前这个小时」整桶丢掉：用户看「今日」，最近一小时产生的用量永远不出现
//     （实测漏掉 136 条请求 / 2.4M token，界面上的数比实际少一截，而且每过一小
//     时就「自动」少一小时）。
//
// 精度限制是明确的：桶只记到小时，所以 `to = 14:30` 会把 14:00–15:00 那段整桶
// 算进来（含 14:30 之后的）。这是存储粒度决定的取舍——按分钟存会让账本涨 60 倍，
// 而用量统计的用途是看趋势与对总量，不是秒表。界面上区间右端取「现在」，
// 那个差异最多是本小时内到此刻为止的那一小段，不会被感知成「数不准」。
func (s *Store) Query(opts RangeOptions) []HourBucket {
	if !opts.To.After(opts.From) {
		return nil
	}
	fromKey := BucketKey(opts.From)
	toKey := BucketKey(opts.To)
	var out []HourBucket
	for _, day := range dayRange(opts.From, opts.To) {
		// 必须拷一份再解锁：`s.dirty[day]` 里的嵌套 map 会被并发的 addUsage
		// 原地写（扫描循环与 /api/usage 同时跑）。只取引用就解锁的话，下面的
		// 遍历会撞上 map 写 → 触发 Go 的 concurrent map iteration and map write，
		// 整个常驻进程直接退出。
		s.mu.RLock()
		pending := copyBuckets(s.dirty[day])
		s.mu.RUnlock()
		merged := s.readDay(day)
		// 还没 flush 的桶也要算进去，否则刚扫完的一轮在界面上是空的。
		for hour, byModel := range pending {
			dst := merged[hour]
			if dst == nil {
				dst = map[string]Usage{}
				merged[hour] = dst
			}
			for model, v := range byModel {
				u := dst[model]
				u.Add(v)
				dst[model] = u
			}
		}
		for hour, byModel := range merged {
			if hour < fromKey || hour > toKey {
				continue
			}
			for model, v := range byModel {
				if v.Empty() {
					continue
				}
				out = append(out, HourBucket{Hour: hour, Model: model, Usage: v})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Hour != out[j].Hour {
			return out[i].Hour < out[j].Hour
		}
		return out[i].Model < out[j].Model
	})
	return out
}

// ModelTotals 返回区间内按模型的合计（降序）。
type ModelTotals struct {
	Model string `json:"model"`
	Usage Usage  `json:"usage"`
}

// SumByModel 把区间内的桶按模型合并，按总消耗降序。
func (s *Store) SumByModel(opts RangeOptions) []ModelTotals {
	agg := map[string]Usage{}
	for _, b := range s.Query(opts) {
		u := agg[b.Model]
		u.Add(b.Usage)
		agg[b.Model] = u
	}
	if len(agg) == 0 {
		return nil
	}
	out := make([]ModelTotals, 0, len(agg))
	for model, u := range agg {
		out = append(out, ModelTotals{Model: model, Usage: u})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Usage.Total() != out[j].Usage.Total() {
			return out[i].Usage.Total() > out[j].Usage.Total()
		}
		return out[i].Model < out[j].Model
	})
	return out
}

// EarliestDay 返回账本里最早的一天（没有数据时返回空串）。
func (s *Store) EarliestDay() string {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return ""
	}
	best := ""
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "day-") || !strings.HasSuffix(name, ".json") {
			continue
		}
		day := strings.TrimSuffix(strings.TrimPrefix(name, "day-"), ".json")
		if i := strings.IndexByte(day, '-'); i > 0 {
			day = day[:i]
		}
		if len(day) != 8 {
			continue
		}
		if best == "" || day < best {
			best = day
		}
	}
	return best
}
