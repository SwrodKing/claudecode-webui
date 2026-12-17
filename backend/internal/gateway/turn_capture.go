package gateway

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"ccweb/backend/internal/atomicfile"
)

// 文件工具改动的「改前内容」捕获（对齐 DSH workspace-changes 的 whole-file capture）。
//
// 为什么需要它：轮末改动卡的 git 侧只看得到仓库跟踪 / 未跟踪的文件——
//   - 仓库内被 `.gitignore` 忽略的文件，`git status` 根本不列；
//   - 仓库外的文件（/tmp 产物、别的工作区）；
//   - 会话 cwd 不在任何仓库里（连 git 基线都没有）。
//
// 这些路径上模型用 Write / Edit 改的文件，以前只剩前端工具推导看得见（仓库内被
// mergeTurnChanges 按「仓库内以 git 为准」丢掉，仓库外靠 structuredPatch）。这里
// 在工具**真正执行之前**把目标文件整份复制一份（内容寻址存成 blob，每轮每路径
// 只拍一次），轮末再拍一次做行对比，算出增删行与 binary / oversized 标记，补上
// 漏报的那一块。只覆盖文件工具：Bash 直接改的 ignored / 仓库外文件仍然看不到
// （与 DSH 同一条已知限制）。
//
// 触发时机有两个：
//  1. CLI 发出 `assistant` 帧、里面带 `tool_use` 块时（按入参形状认文件写入工具）；
//  2. `can_use_tool` 审批到达时（CLI 正停在审批上等回包，此刻拍一定在改动之前）。
// 第 2 条兜住需要审批的档位；第 1 条尽量覆盖 acceptEdits / bypass 这类不弹审批的
// 档位——CLI 从发出帧到写盘之间还有自己的调度开销，读一个文件（上限 2MB）通常
// 赶得上；万一来不及，改前与改后相同只会让这个文件从捕获兜底里缺席，不会报错数。

const (
	// turnDiffMaxFileBytes 是保存一份内容（改前 / 改后 / 基线副本）与做 diff 的字节上限。
	// 超过它的文件不存内容，标 oversized（与 DSH 的 maxFileBytes 默认值一致）。
	turnDiffMaxFileBytes = 2 << 20
	// 三类 blob 各有独立预算：基线脏文件副本、文件工具改前捕获、轮末 diff 内容源。
	// 以前共用一份总预算时，一个满是未提交改动的脏工作区会在 NoteTurnStart 就把额度
	// 用光，紧接着本轮真正编辑的文件反而拿不到内容。任何一类用尽只让那一类标
	// unavailable（卡片仍列路径），不会互相饿死。
	turnBaseMaxTotalBytes    = 32 << 20
	turnCaptureMaxTotalBytes = 64 << 20
	turnSourceMaxTotalBytes  = 64 << 20
	// turnBinaryProbeBytes 是判断二进制时检查的字节数（git 同口径）。
	turnBinaryProbeBytes = 8000
)

// turnBudget 是一类 blob 的剩余字节额度；并发捕获（不同帧回调）安全。
type turnBudget struct {
	mu   sync.Mutex
	left int64
}

func (b *turnBudget) take(n int) bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.left < int64(n) {
		return false
	}
	b.left -= int64(n)
	return true
}

// 内容引用的种类。
const (
	turnRefAbsent      = "absent"      // 文件不存在（新建之前 / 被删除）
	turnRefFile        = "file"        // 内容在 blob 里
	turnRefBinary      = "binary"      // 二进制内容（不存 blob，不显示文本差异）
	turnRefOversized   = "oversized"   // 超过 turnDiffMaxFileBytes
	turnRefUnavailable = "unavailable" // 读不了 / 预算用尽
)

// turnContentRef 是一侧文件内容的引用（JSON 落盘形态）。
//
// binary / oversized 不存完整内容（不展示文本 diff），但仍记 `Digest` / `Size`
// 用来判断「改前与改后是不是同一个文件」：只按 Kind 判相同的话，覆盖一个被忽略的
// 二进制文件或超 2MB 的文件会被当成没变而漏报。
type turnContentRef struct {
	Kind   string `json:"kind"`
	Blob   string `json:"blob,omitempty"`
	Digest string `json:"digest,omitempty"`
	Size   int64  `json:"size,omitempty"`
}

// sameTurnContentRef 判断两侧内容是否确定相同。
func sameTurnContentRef(a, b turnContentRef) bool {
	if a.Kind != b.Kind {
		return false
	}
	switch a.Kind {
	case turnRefAbsent, turnRefUnavailable:
		return true
	case turnRefBinary, turnRefOversized:
		return a.Digest != "" && a.Digest == b.Digest && a.Size == b.Size
	case turnRefFile:
		return a.Blob == b.Blob
	}
	return false
}

// isTextTurnRef 表示这一侧能读出文本内容（存在或不存在都算，binary/oversized 不算）。
func isTextTurnRef(ref turnContentRef) bool {
	return ref.Kind == turnRefFile || ref.Kind == turnRefAbsent
}

// canonicalTurnPath 解析真实路径；文件还不存在时沿最近存在的祖先目录解析，
// 这样「新建之前」与「新建之后」两种拼写会归到同一个 canonical 路径上。
func canonicalTurnPath(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		return filepath.Clean(path)
	}
	head := abs
	var missing []string
	for {
		if real, err := filepath.EvalSymlinks(head); err == nil {
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, real)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Join(parts...)
		}
		parent := filepath.Dir(head)
		if parent == head {
			return filepath.Clean(abs)
		}
		missing = append(missing, filepath.Base(head))
		head = parent
	}
}

// turnBlobDir 是一条会话本轮 blob 的目录（每会话只留最近一轮，新一轮开始 / 对话删除时清掉）。
func (s *Server) turnBlobDir(id string) string {
	dir := s.d.Cfg.DataDir
	if dir == "" || !turnGitValidID(id) {
		return ""
	}
	return filepath.Join(dir, turnGitDirName, "blobs", id)
}

func (s *Server) removeTurnBlobs(id string) {
	if dir := s.turnBlobDir(id); dir != "" {
		_ = os.RemoveAll(dir)
	}
}

// moveTurnBlobs 在 `/clear` 换 id 时把 blob 目录一起搬走（调用方已决定由来源覆盖目标）。
func (s *Server) moveTurnBlobs(from, to string) {
	fromDir, toDir := s.turnBlobDir(from), s.turnBlobDir(to)
	if fromDir == "" || toDir == "" {
		return
	}
	if _, err := os.Stat(fromDir); err != nil {
		return
	}
	// 目标目录可能是旧 id 的残留：来源才是当前这一轮有效的，先清掉目标再搬。
	_ = os.RemoveAll(toDir)
	if err := os.Rename(fromDir, toDir); err != nil {
		s.log.Printf("迁移轮末改动 blob 目录 %s → %s 失败: %v", from, to, err)
	}
}

// validTurnBlobHash 校验 blob 文件名（sha256 十六进制，挡路径穿越）。
func validTurnBlobHash(hash string) bool {
	if len(hash) != 64 {
		return false
	}
	for _, r := range hash {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') {
			continue
		}
		return false
	}
	return true
}

// storeTurnBlob 把一份内容按 sha256 存进当前会话的 blob 目录（已存在就不重复写）。
//
// blob 是可再生的对比内容（丢了只影响 diff 展示，不影响卡片列表），写盘走
// BestEffort 跳过 fsync：捕获发生在读循环的帧回调里，不该为它多等一次落盘。
func (s *Server) storeTurnBlob(id string, data []byte, budget *turnBudget) turnContentRef {
	dir := s.turnBlobDir(id)
	if dir == "" {
		return turnContentRef{Kind: turnRefUnavailable}
	}
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	path := filepath.Join(dir, hash)
	if _, err := os.Stat(path); err != nil {
		if !budget.take(len(data)) {
			return turnContentRef{Kind: turnRefUnavailable}
		}
		if err := atomicfile.Write(path, data, atomicfile.Options{
			MkdirPerm:  0o700,
			Perm:       0o600,
			Prefix:     ".turn-blob-",
			BestEffort: true,
		}); err != nil {
			return turnContentRef{Kind: turnRefUnavailable}
		}
	}
	return turnContentRef{Kind: turnRefFile, Blob: hash}
}

// readTurnBlob 读回一份 blob 内容。
func (s *Server) readTurnBlob(id, hash string) ([]byte, error) {
	if !validTurnBlobHash(hash) {
		return nil, errors.New("turn: blob 名不合法")
	}
	dir := s.turnBlobDir(id)
	if dir == "" {
		return nil, errors.New("turn: 未配置数据目录")
	}
	return os.ReadFile(filepath.Join(dir, hash))
}

// readTurnRef 把一侧内容引用读成文本；absent 返回 exists=false。
func (s *Server) readTurnRef(id string, ref turnContentRef) (text string, exists bool, err error) {
	switch ref.Kind {
	case turnRefAbsent:
		return "", false, nil
	case turnRefFile:
		b, err := s.readTurnBlob(id, ref.Blob)
		if err != nil {
			return "", false, err
		}
		return string(b), true, nil
	default:
		return "", false, errors.New("turn: 该侧没有文本内容")
	}
}

// captureTurnContent 拍下 path 当前的内容，存成引用（文本进 blob；binary / oversized
// 记摘要与大小用于判断是否变化）。
func (s *Server) captureTurnContent(id, path string, budget *turnBudget) turnContentRef {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return turnContentRef{Kind: turnRefAbsent}
		}
		return turnContentRef{Kind: turnRefUnavailable}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return turnContentRef{Kind: turnRefUnavailable}
	}
	data, err := io.ReadAll(io.LimitReader(f, turnDiffMaxFileBytes+1))
	if err != nil {
		return turnContentRef{Kind: turnRefUnavailable}
	}
	if len(data) > turnDiffMaxFileBytes {
		sum := sha256.Sum256(data)
		return turnContentRef{Kind: turnRefOversized, Digest: hex.EncodeToString(sum[:]), Size: info.Size()}
	}
	probe := data
	if len(probe) > turnBinaryProbeBytes {
		probe = probe[:turnBinaryProbeBytes]
	}
	if bytes.IndexByte(probe, 0) >= 0 {
		sum := sha256.Sum256(data)
		return turnContentRef{Kind: turnRefBinary, Digest: hex.EncodeToString(sum[:]), Size: int64(len(data))}
	}
	return s.storeTurnBlob(id, data, budget)
}

// ObserveTurnFrame 观察一条 CLI 原始帧：assistant 消息里的文件工具调用在真正
// 执行之前先把目标文件复制下来（见本文件头的说明）。
func (s *Server) ObserveTurnFrame(sid, cliType string, raw json.RawMessage) {
	if sid == "" || cliType != "assistant" || len(raw) == 0 {
		return
	}
	var msg struct {
		Message *struct {
			Content []struct {
				Type  string          `json:"type"`
				Input json.RawMessage `json:"input"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(raw, &msg) != nil || msg.Message == nil {
		return
	}
	for _, block := range msg.Message.Content {
		if block.Type != "tool_use" || len(block.Input) == 0 {
			continue
		}
		for _, path := range toolMutationPaths(block.Input) {
			s.captureTurnPath(sid, path)
		}
	}
}

// NotePermissionTarget 在审批请求到达时拍下目标文件：此刻 CLI 正停在
// can_use_tool 上等回包，捕获一定发生在工具执行之前。
func (s *Server) NotePermissionTarget(sid string, data json.RawMessage) {
	if sid == "" || len(data) == 0 {
		return
	}
	var payload struct {
		Input json.RawMessage `json:"input"`
	}
	if json.Unmarshal(data, &payload) != nil || len(payload.Input) == 0 {
		return
	}
	for _, path := range toolMutationPaths(payload.Input) {
		s.captureTurnPath(sid, path)
	}
}

// toolMutationPaths 从工具入参里按**形状**取出会被改写的文件路径。
//
// 不看工具名（与前端 `lib/diff.fileToolDiff` 同一条口径）：`file_path` 配上
// `content` / `old_string` / `new_string` / `edits` 就是写文件的工具；笔记本
// 工具是 `notebook_path` + `new_source` 等；`str_replace_editor` 那类是
// `path` + `file_text` / `old_str` / `new_str` / `insert_line`。Read 只有
// `file_path`，不会被当成改写。
func toolMutationPaths(raw json.RawMessage) []string {
	var input map[string]any
	if json.Unmarshal(raw, &input) != nil || input == nil {
		return nil
	}
	var paths []string
	if p, ok := input["file_path"].(string); ok && strings.TrimSpace(p) != "" && hasAnyInputKey(input,
		"content", "old_string", "new_string", "edits", "file_text", "old_str", "new_str", "insert_line") {
		paths = append(paths, p)
	}
	if p, ok := input["notebook_path"].(string); ok && strings.TrimSpace(p) != "" && hasAnyInputKey(input,
		"new_source", "edit_mode", "cell_id", "cell_type") {
		paths = append(paths, p)
	}
	if p, ok := input["path"].(string); ok && strings.TrimSpace(p) != "" && hasAnyInputKey(input,
		"file_text", "old_str", "new_str", "insert_line") {
		paths = append(paths, p)
	}
	return paths
}

func hasAnyInputKey(input map[string]any, keys ...string) bool {
	for _, key := range keys {
		if _, ok := input[key]; ok {
			return true
		}
	}
	return false
}

// captureTurnPath 在本轮第一次碰到这个文件时拍下它的改前内容。
func (s *Server) captureTurnPath(sid, rawPath string) {
	if sid == "" || strings.TrimSpace(rawPath) == "" {
		return
	}
	s.turnGitMu.Lock()
	entry := s.turnGit[sid]
	s.turnGitMu.Unlock()
	if entry == nil {
		return
	}
	abs := rawPath
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(entry.cwd, abs)
	}
	canonical := canonicalTurnPath(abs)
	entry.mu.Lock()
	if entry.done {
		entry.mu.Unlock()
		return
	}
	if _, ok := entry.captures[canonical]; ok {
		entry.mu.Unlock()
		return
	}
	entry.mu.Unlock()
	ref := s.captureTurnContent(sid, canonical, &entry.budget)
	entry.mu.Lock()
	if entry.done {
		entry.mu.Unlock()
		return
	}
	if _, ok := entry.captures[canonical]; ok {
		entry.mu.Unlock()
		return
	}
	if entry.captures == nil {
		entry.captures = make(map[string]turnContentRef)
	}
	entry.captures[canonical] = ref
	entry.mu.Unlock()
	// 条目已经被新一轮替换掉（或会话关闭回收）时不写盘：旧一轮的捕获没有意义。
	s.turnGitMu.Lock()
	cur := s.turnGit[sid]
	s.turnGitMu.Unlock()
	if cur != entry {
		return
	}
	// 捕获发生在读循环的帧回调里：这一次只做原子替换、跳过 fsync（丢了也只影响
	// 重启后的对比内容，不影响卡片列表）；轮末结果落盘仍是 durable。
	s.persistTurnGit(sid, entry, false)
}
