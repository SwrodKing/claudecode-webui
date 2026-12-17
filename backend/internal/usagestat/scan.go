package usagestat

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// countingReader 统计底层 Reader 实际吐出的字节数。
//
// 给续读 offset 记账用：scanLines 会丢弃超长行、裁 CRLF，回调拿到的长度不是
// 文件里的真实字节数；这里数的是从文件读出来的原始字节，与下一次 `Seek(offset)`
// 的坐标系一致。
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// scanLines 逐行读取并回调 fn；fn 返回 false 时停止。
//
// 与 history.scanLines 同一套行为（单行超过 limit 只丢这一行、继续读后面），
// 但没有从 history 导出——那边是包内私有，而这里也不想为了两行代码把
// history 拆开。**不要换成 bufio.Scanner**：一条带 base64 图片的 tool_result
// 实测能到 3.8MB，Scanner 会返回 ErrTooLong，整次扫描变 500。
func scanLines(r io.Reader, limit int, fn func(line []byte) bool) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var buf []byte
	dropping := false
	for {
		chunk, err := br.ReadSlice('\n')
		if len(chunk) > 0 {
			switch {
			case dropping:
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

// assistantRow 是扫描时关心的最小字段集。
//
// 刻意只取这几个：整行 JSON 解码是扫描的主要开销（1.46GB、36 万行），
// 字段越少 encoding/json 的分支越短。实测这份库里 90% 的行是 user / attachment，
// 先用两个子串粗筛掉它们再解码。
type assistantRow struct {
	Type    string `json:"type"`
	Cwd     string `json:"cwd"`
	TS      string `json:"timestamp"`
	Message struct {
		ID    string `json:"id"`
		Model string `json:"model"`
		Usage *struct {
			Input       int64 `json:"input_tokens"`
			CacheCreate int64 `json:"cache_creation_input_tokens"`
			CacheRead   int64 `json:"cache_read_input_tokens"`
			Output      int64 `json:"output_tokens"`
			Details     *struct {
				Thinking int64 `json:"thinking_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`
	} `json:"message"`
}

// ScanResult 是一次扫描的产出概览。
type ScanResult struct {
	// Files 本次检查过的转录数（含因未变而跳过的）。
	Files int
	// Scanned 真正从头到尾 / 从 offset 读过的份数。
	Scanned int
	// Messages 本次新计入的 assistant 消息数（去重后）。
	Messages int
	// Elapsed 耗时。
	Elapsed time.Duration
}

// Scan 扫描转录目录，把新行计入账本。
//
// 老对话**照样计入**：首次启用时全量扫一遍（实测 640 份转录 / 1.46GB / 3.8 秒，
// 冷盘十几秒），之后按 offset 增量续读。不做「启用前的历史不算」那套基线，
// 因为那会让界面上的总数从零开始，而用户想看的正是「我一共花了多少」。
//
// 只增不重算：每份转录按上次的 offset 续读（见 sessionFile），日志只增不减的
// 前提下，续读与全扫得到同一个结果。文件被截断或整份替换（size 变小 / 同大小换
// inode）时整份重扫，**但上一次计入的量不撤**——转录是 append-only 的事实来源，
// 重写只可能是 `/rewind` 之类的截断；撤账会连正常历史一起抹掉，而被截断掉的
// 那些请求确实发生过、也确实花了 token。
func (s *Store) Scan(projectsDir string) (ScanResult, error) {
	started := time.Now()
	var res ScanResult

	s.scanMu.Lock()
	defer s.scanMu.Unlock()

	if !s.Enabled() {
		return res, nil
	}

	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return res, nil
		}
		return res, err
	}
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
			seen[path] = true
			res.Files++
			n, scanned, err := s.scanFile(path)
			if err != nil {
				// 单份读不动不影响其余：用户可能在扫的过程中删掉了一条对话。
				continue
			}
			if scanned {
				res.Scanned++
			}
			res.Messages += n
		}
		// 子代理转录：`<proj>/<sid>/subagents/agent-*.jsonl`。
		//
		// 它们必须单独扫：CLI 不在主转录里写 sidechain 行（实测 98,810 条 assistant
		// 行里 0 条 isSidechain），子代理的消耗只存在于这些文件里。实测一条审查
		// 对话里子代理吃掉 3.7M 输入、主会话只有 0.5M——不扫等于少算 7/8。
		for _, sub := range subagentFiles(projectDir, files) {
			seen[sub] = true
			res.Files++
			n, scanned, err := s.scanFile(sub)
			if err != nil {
				continue
			}
			if scanned {
				res.Scanned++
			}
			res.Messages += n
		}
	}
	s.pruneProgress(seen)
	if err := s.Flush(true); err != nil {
		log.Printf("usagestat: 写账本失败（下轮重试）: %v", err)
	}
	res.Elapsed = time.Since(started)
	return res, nil
}

// subagentFiles 找某项目目录下所有子代理转录。
//
// 不能用 ReadDir(projectDir) 的返回：那已经列过了，而子代理文件在
// `<projectDir>/<sid>/subagents/` 里，要再下钻一层。
func subagentFiles(projectDir string, top []os.DirEntry) []string {
	var out []string
	for _, d := range top {
		if !d.IsDir() {
			continue
		}
		sub := filepath.Join(projectDir, d.Name(), "subagents")
		entries, err := os.ReadDir(sub)
		if err != nil {
			continue
		}
		for _, f := range entries {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			out = append(out, filepath.Join(sub, f.Name()))
		}
	}
	return out
}

// scanFile 扫一份转录的新内容，返回新计入的消息数与「这次真的读了没有」。
func (s *Store) scanFile(path string) (int, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, false, err
	}
	inode, ctime := fileIdentity(info)

	prog, known := s.progress(path)
	// 「续读还是重扫」的判据必须区分**追加**与**替换**——这里是整个增量方案的要害。
	//
	// Linux 上 ctime 是 inode 的变更时间，**追加写入也会更新它**。所以
	// 「ctime 变了就重扫」会把每一次追加都变成全量重扫：offset 归零、
	// `last_message_id` 清空，于是下一次扫描把同一条 message 的后续内容块
	// 又计一遍（实测 Requests 直接翻倍）。而续读的前提恰恰是「文件只在尾部增长」。
	//
	// 正确的判据是**ขนาด**：
	//   - 文件比读到的地方还短 → 截断（`/rewind`），重扫；
	//   - 大小不变但 inode 变了 → 整文件被替换（`rsync -a` / 备份恢复），重扫；
	//   - 大小变大了 → 只可能是追加，续读。此时 ctime 必然变，**不能**拿它当依据。
	//
	// 「同 inode 且变大，但内容被改成另一份」理论上存在（保留 mtime 的替换且更长），
	// 这里接受这个风险：转录是 claude 自己 append-only 写的，唯一会「替换成更长
	// 文件」的操作是用户从备份恢复一份更全的转录——那时多算一段历史，也不会少算。
	offset := prog.Offset
	truncated := known && info.Size() < offset
	replaced := known && info.Size() == offset && prog.Inode != inode && prog.Inode != 0
	if !known || truncated || replaced {
		offset = 0
		prog = sessionFile{Cwd: prog.Cwd, Kind: kindOf(path)}
	}
	if known && info.Size() == offset && !replaced {
		// 完全没变：不读文件、不写进度（日常路径，绝大多数文件走这里）。
		return 0, false, nil
	}

	f, err := os.Open(path)
	if err != nil {
		return 0, false, err
	}
	defer f.Close()
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return 0, false, err
		}
	}

	lastID := prog.LastMessageID
	count := 0
	// offset 必须按**实际消费的字节**记账，不能在回调里拼 `len(line)+1`：
	// 超长被丢弃的行不回调、CRLF 行 TrimRight 会多剥一个字节、EOF 无换行行
	// 多算 1 字节——任何一处偏差都会让下一次续读从行中间开始，重复计入后面的
	// assistant 行（或跳过下一行行首）。
	consumed := &countingReader{r: io.LimitReader(f, info.Size()-offset)}
	_ = scanLines(consumed, maxLineBytes, func(line []byte) bool {
		// 粗筛：绝大多数行是 user / attachment / api-request，整行解码不便宜。
		if !bytes.Contains(line, []byte(`"assistant"`)) || !bytes.Contains(line, []byte(`"usage"`)) {
			return true
		}
		var row assistantRow
		if json.Unmarshal(line, &row) != nil || row.Type != "assistant" || row.Message.Usage == nil {
			return true
		}
		if prog.Cwd == "" && row.Cwd != "" {
			prog.Cwd = row.Cwd
		}
		// 同一条 message 的多行是连续的（实测 200 份转录 0 例断裂），
		// 所以只比"上一个 id"：整份文件的 id 集合不必常驻内存。
		id := row.Message.ID
		if id != "" && id == lastID {
			return true
		}
		if id != "" {
			lastID = id
		}
		at, err := time.Parse(time.RFC3339Nano, row.TS)
		if err != nil {
			// 没有时间戳就没法按小时归属，只能跳过——把它算进「今天」是错的。
			return true
		}
		u := row.Message.Usage
		v := Usage{
			In:          u.Input,
			CacheRead:   u.CacheRead,
			CacheCreate: u.CacheCreate,
			Out:         u.Output,
		}
		if u.Details != nil {
			v.Think = u.Details.Thinking
		}
		if v.Empty() {
			// 全零的 usage（`<synthetic>` 行）是 CLI 的合成记账，不是一次请求。
			return true
		}
		v.Requests = 1
		s.addUsage(at, row.Message.Model, v)
		count++
		return true
	})

	prog.Offset = offset + consumed.n
	prog.Size = info.Size()
	prog.ModTime = info.ModTime().UnixNano()
	prog.Inode = inode
	prog.Ctime = ctime
	prog.LastMessageID = lastID
	if prog.Kind == "" {
		prog.Kind = kindOf(path)
	}
	s.updateProgress(path, prog)
	return count, true, nil
}

// kindOf 标记子代理转录（路径里有 `/subagents/`）。
//
// 只用于诊断：主转录与子代理的「会话」是同一个（子代理文件没有自己的 sessionId
// 语义，它属于父会话），所以这里不参与任何聚合。
func kindOf(path string) string {
	if strings.Contains(filepath.ToSlash(path), "/subagents/") {
		return "sub"
	}
	return ""
}
