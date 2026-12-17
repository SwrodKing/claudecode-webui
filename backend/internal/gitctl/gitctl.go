// Package gitctl 是右侧栏 Git 面板的只读/轻写后端。
//
// 实现参考 dsh-better-sidebar 的 src/git.ts（MIT，见 THIRD_PARTY_NOTICES.md）：
// 每次都 spawn 系统 git（无状态、无 libgit2），输出用 -z / 单元分隔符解析，
// 固定 -C <cwd> --no-pager -c color.ui=false -c core.quotePath=false，
// 让中文路径与空白路径原样返回。提交沿用用户全局身份，绝不设置 user.name/email。
//
// 安全边界：
//   - cwd 由网关校验必须落在授权目录内；
//   - path 只接受仓库内相对路径，拒绝绝对路径与 `..` 分量；
//   - 所有路径参数前加 --literal-pathspecs，防止 `a[1].txt` 被当通配符误伤；
//   - rev / hash / 分支前加 --end-of-options，防止以 `-` 开头的参数变成选项。
package gitctl

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/envpath"
	"ccweb/backend/internal/netproxy"
)

// 输出与行数上限：一个病态仓库不能把网关内存打爆。
const (
	maxOutputBytes = 8 << 20
	maxEntries     = 2000
	commandTimeout = 25 * time.Second
)

// LineCounts 是一侧的增删行数；Binary 为 true 时表示 git 报告 `-`/`-`。
type LineCounts struct {
	Additions int  `json:"additions"`
	Deletions int  `json:"deletions"`
	Binary    bool `json:"binary,omitempty"`
}

// StatusEntry 是 `git status --porcelain=v2` 的一条文件记录。
//
// XY 保留 git 的两位语义（X=索引侧，Y=工作区侧，`??` 表示未跟踪）。
// Staged/Unstaged 是该侧 numstat 的结果；nil 表示 git 没有这一侧的统计
// （未跟踪文件没有统计），不要把它渲染成 +0 −0。
type StatusEntry struct {
	Path     string      `json:"path"`
	XY       string      `json:"xy"`
	Staged   *LineCounts `json:"staged,omitempty"`
	Unstaged *LineCounts `json:"unstaged,omitempty"`
}

// Snapshot 是 Git 面板快照。
type Snapshot struct {
	IsRepo   bool   `json:"is_repo"`
	Branch   string `json:"branch,omitempty"`
	Upstream string `json:"upstream,omitempty"`
	// Head 是 HEAD 指向的提交号（`branch.oid`）。**不是给面板显示的**（面板要的是
	// 分支名），只用于 `WatchSet` 的快照键：没有它，一次 commit 之后 status 的输出
	// 一个字节都不变（文件已经进 HEAD、工作区干净），键不变 → 不推送 → 历史页
	// 永远停在旧的一页上（用户报的「模型提交了，历史不刷新」）。
	Head      string        `json:"head,omitempty"`
	Ahead     int           `json:"ahead,omitempty"`
	Behind    int           `json:"behind,omitempty"`
	Detached  bool          `json:"detached,omitempty"`
	Entries   []StatusEntry `json:"entries"`
	Truncated bool          `json:"truncated,omitempty"`
	Root      string        `json:"root,omitempty"`
}

// LogEntry 是 `git log` 的一行。
type LogEntry struct {
	Hash     string   `json:"hash"`
	HashFull string   `json:"hash_full"`
	Parents  []string `json:"parents"`
	Subject  string   `json:"subject"`
	Author   string   `json:"author"`
	Date     string   `json:"date"`
	Refs     string   `json:"refs"`
}

// CommitDetail 是一次提交的详情：元数据 + 补丁。
//
// 元数据与补丁在界面上分两页（提交详情 / 差异），所以一次请求一起给：
// 只有补丁时，详情页要么再发一次请求、要么只能显示列表里那几行（没有正文、
// 没有完整 hash、没有父提交）。
type CommitDetail struct {
	Hash        string   `json:"hash"`
	HashFull    string   `json:"hash_full"`
	Subject     string   `json:"subject"`
	Message     string   `json:"message"`
	Author      string   `json:"author"`
	AuthorEmail string   `json:"author_email,omitempty"`
	Date        string   `json:"date"`
	Parents     []string `json:"parents"`
	Refs        string   `json:"refs"`
	Diff        string   `json:"diff"`
}

// BranchRef 是分支查看下拉里的一项。
//
// Ref 是完整 refname：历史按它取 tip（`--end-of-options` 之后原样传，不做名字拼接），
// Remote 只影响界面的图标与分组——远程分支能看不能切，checkout 走的仍然是 Names。
type BranchRef struct {
	Ref    string `json:"ref"`
	Name   string `json:"name"`
	Remote bool   `json:"remote,omitempty"`
}

// BranchList 是分支清单。
//
// Names 只放**本地分支**（当前分支在最前）：它是底栏那颗切换分支胶囊的选项，
// 把 origin/xxx 摆进去等于给「切到分离 HEAD」开一个入口。Refs 是历史页的查看
// 过滤选项，本地 + 远程都在里头。
type BranchList struct {
	Current string      `json:"current"`
	Names   []string    `json:"names"`
	Refs    []BranchRef `json:"refs"`
}

// LogOptions 是历史页的一次查询：翻页 + 「只看某个分支」。
type LogOptions struct {
	// Count 每页条数；0 取默认值，上限 200。
	Count int
	// Skip 已经拿到的条数（翻页游标）。
	Skip int
	// Branch 是完整 ref（refs/heads/x 或 refs/remotes/origin/x）；空串 = 所有分支。
	Branch string
}

// LogPage 是一页历史。
//
// HasMore 靠「多取一条」判定，不另外数一遍：同一份输出里定边界，最后一条恰好排满
// 一页时列表底部才不会永远挂着一颗「加载更多」。
type LogPage struct {
	Entries []LogEntry `json:"entries"`
	HasMore bool       `json:"has_more,omitempty"`
}

// CommandError 是一次 git 失败；Message 优先取 stderr，便于前端直接展示。
type CommandError struct {
	Args    []string
	Message string
	Code    int
}

func (e *CommandError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("git %s 退出码 %d", strings.Join(e.Args, " "), e.Code)
}

// IsNotRepo 判断错误是否只是「不在仓库里」。
func IsNotRepo(err error) bool {
	if err == nil {
		return false
	}
	var ce *CommandError
	if errors.As(err, &ce) {
		return strings.Contains(strings.ToLower(ce.Message), "not a git repository")
	}
	return false
}

// RepoIssue 是「已知种类」的 git 故障，供界面直接给人话。
//
// git 的 stderr 是给在终端里跑它的人看的：英文、带完整路径、往往还有一句
// 「去执行某条命令」。原样摆进面板有两个问题——读中文界面的人要先翻译一遍，
// 而像 `dubious ownership` 这种恰好是可操作的，原文却把关键的那句埋在中间。
//
// 分类只在这里做（这一层是唯一知道那条 stderr 是什么意思的地方），界面按 kind
// 取文案；kind 认不出时前端照旧显示原文——**不要在这里把不认识的错误也糊成
// 一句通用的「操作失败」**，那等于把真正的失败原因吞掉。
type RepoIssue struct {
	// Kind 是稳定标识，前端据此选文案：dubious / not_repo / index_lock / 空串(未分类)。
	Kind string `json:"kind"`
	// Path 是出问题的仓库路径（dubious ownership 时是 git 报的那一个，通常就是仓库根）。
	Path string `json:"path,omitempty"`
	// Detail 是原文，供界面在「详情」里展开——不丢掉，否则用户没法自己去搜。
	Detail string `json:"detail,omitempty"`
}

// 已知的 RepoIssue.Kind。界面文案与这里一一对应（frontend/src/lib/gitIssue.ts）。
const (
	IssueDubiousOwnership = "dubious"
	IssueNotRepo          = "not_repo"
	IssueIndexLock        = "index_lock"
)

/**
 * ClassifyError 把一次 git 失败归到已知种类；认不出时返回 nil。
 *
 * 只做识别，不改写错误本身：调用方（网关）把原文与分类一起回给前端，界面按分类
 * 给一句人话、把原文收进「详情」。
 */
func ClassifyError(err error) *RepoIssue {
	if err == nil {
		return nil
	}
	msg := err.Error()
	low := strings.ToLower(msg)
	switch {
	// git 2.35.2+ 的安全检查：仓库属主与当前用户不一致时拒绝操作。飞牛上应用以
	// 独立应用用户跑、工作区目录属于飞牛用户，这条必然触发——不解释的话用户只看到
	// 一段英文；解释了也只说了「去执行某条命令」，没说为什么。
	case strings.Contains(low, "detected dubious ownership"):
		return &RepoIssue{Kind: IssueDubiousOwnership, Path: dubiousPath(msg), Detail: msg}
	case IsNotRepo(err):
		return &RepoIssue{Kind: IssueNotRepo, Detail: msg}
	// 上一次 git 被中断（进程被杀、面板动作撞在一起）留下的锁文件。
	// 原文是 `Unable to create '…/index.lock': File exists.`，用户看不出该删哪个。
	case strings.Contains(low, "index.lock") && strings.Contains(low, "file exists"):
		return &RepoIssue{Kind: IssueIndexLock, Detail: msg}
	}
	return nil
}

/**
 * dubiousPath 从 `fatal: detected dubious ownership in repository at '/x/y'` 里摘出路径。
 *
 * 摘不出就返回空串（界面退回只显示原文）：那段话在 git 升级后可能变形，
 * 猜一个路径等于给用户指错目录。
 */
func dubiousPath(msg string) string {
	const marker = "repository at '"
	idx := strings.Index(msg, marker)
	if idx < 0 {
		return ""
	}
	rest := msg[idx+len(marker):]
	end := strings.IndexByte(rest, '\'')
	if end < 0 {
		return ""
	}
	return rest[:end]
}

// ReadStatus 读取仓库快照；cwd 不在仓库内时返回 IsRepo=false 而不是错误。
func ReadStatus(ctx context.Context, cwd string) (Snapshot, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		if IsNotRepo(err) {
			return Snapshot{IsRepo: false, Entries: []StatusEntry{}}, nil
		}
		return Snapshot{}, err
	}
	raw, err := run(ctx, root,
		"status", "--porcelain=v2", "--branch", "--ahead-behind", "-z", "--untracked-files=all")
	if err != nil {
		return Snapshot{}, err
	}
	status := parseStatus(raw)
	status.Root = root
	if len(status.Entries) > maxEntries {
		status.Truncated = true
		status.Entries = status.Entries[:maxEntries]
	}
	if len(status.Entries) == 0 {
		return status, nil
	}

	// numstat 只是 UI 的行数徽标，失败时降级为「没有统计」，不能拖垮整个面板。
	if staged, err := run(ctx, root, "diff", "--cached", "--numstat", "-z"); err == nil {
		applyCounts(status.Entries, parseNumstat(staged), true)
	}
	if unstaged, err := run(ctx, root, "diff", "--numstat", "-z"); err == nil {
		applyCounts(status.Entries, parseNumstat(unstaged), false)
	}
	return status, nil
}

// Diff 返回工作区（staged=false）或索引（staged=true）相对 HEAD 的补丁。
func Diff(ctx context.Context, cwd, path string, staged bool) (string, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return "", err
	}
	path, err = cleanPath(path)
	if err != nil {
		return "", err
	}
	args := []string{"--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", "-U3"}
	if staged {
		args = append(args, "--cached")
	}
	if path != "" {
		args = append(args, "--", path)
	}
	return run(ctx, root, args...)
}

// CommitDetails 返回一次提交的元数据与补丁（合并提交取第一父）。
//
// 两条命令分别跑：补丁那次必须带 `--format=`，否则提交信息会混进 diff 文本，
// 前端按 `diff --git` 切文件时它就变成一段无法归属的头部；而带 `--format=`
// 之后就取不到元数据了，所以元数据单独用 `show -s` 读一次。
func CommitDetails(ctx context.Context, cwd, hash string) (CommitDetail, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return CommitDetail{}, err
	}
	hash, err = cleanHash(hash)
	if err != nil {
		return CommitDetail{}, err
	}
	meta, err := run(ctx, root, "show", "-s",
		"--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%ai%x1f%D%x1f%P%x1f%B",
		"--end-of-options", hash)
	if err != nil {
		return CommitDetail{}, err
	}
	fields := strings.SplitN(strings.TrimSuffix(meta, "\n"), "\x1f", 9)
	if len(fields) < 9 {
		return CommitDetail{}, errors.New("git: 无法解析提交信息")
	}
	diff, err := run(ctx, root, "show", "--no-ext-diff", "--no-color", "--format=", "-m", "--first-parent", "--end-of-options", hash)
	if err != nil {
		return CommitDetail{}, err
	}
	parents := []string{}
	if strings.TrimSpace(fields[7]) != "" {
		parents = strings.Fields(fields[7])
	}
	return CommitDetail{
		Hash:        fields[1],
		HashFull:    fields[0],
		Subject:     fields[2],
		Author:      fields[3],
		AuthorEmail: fields[4],
		Date:        fields[5],
		Refs:        fields[6],
		Parents:     parents,
		Message:     strings.TrimRight(fields[8], "\n"),
		Diff:        diff,
	}, nil
}

// cleanHash 校验并规整提交 ID。
func cleanHash(hash string) (string, error) {
	hash = strings.TrimSpace(hash)
	if !validHash(hash) {
		return "", errors.New("git: 非法的提交 ID")
	}
	return hash, nil
}

// 历史页的取数边界。
const (
	defaultLogPage = 60
	maxLogPage     = 200
	// 翻页游标上限：再往下翻，git 每次都要把整条历史重走一遍，而面板不是历史浏览器。
	maxLogSkip = 10000
)

// Log 返回一页提交（默认 60 条，最多 200）。
//
// 排序固定 `--topo-order`：泳道图要求「子提交一定排在父提交之前」，而默认的日期序
// 在 rebase / 时区混乱的仓库上不满足这一条，画出来的线会连到还没出现的提交上。
func Log(ctx context.Context, cwd string, opts LogOptions) (LogPage, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return LogPage{}, err
	}
	count := opts.Count
	if count <= 0 {
		count = defaultLogPage
	}
	if count > maxLogPage {
		count = maxLogPage
	}
	skip := opts.Skip
	if skip < 0 {
		skip = 0
	}
	if skip > maxLogSkip {
		return LogPage{}, errors.New("git: 历史已翻到 10000 条上限")
	}
	// -n 多取一条：这一页还有没有下一条，只能由同一份输出说了算。
	args := []string{"log", "--topo-order",
		"-n", strconv.Itoa(count + 1), "--skip", strconv.Itoa(skip), "--decorate=short",
		"--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P"}
	if opts.Branch == "" {
		args = append(args, "--all")
	} else {
		ref, err := knownBranchRef(ctx, root, opts.Branch)
		if err != nil {
			return LogPage{}, err
		}
		// 历史只从这一条 ref 的 tip 往下走，不再叠 --all。
		args = append(args, "--end-of-options", ref)
	}
	raw, err := run(ctx, root, args...)
	if err != nil {
		if IsNotRepo(err) || strings.Contains(strings.ToLower(err.Error()), "does not have any commits") {
			return LogPage{Entries: []LogEntry{}}, nil
		}
		return LogPage{}, err
	}
	entries := parseLog(raw)
	hasMore := len(entries) > count
	if hasMore {
		entries = entries[:count]
	}
	return LogPage{Entries: entries, HasMore: hasMore}, nil
}

/**
 * knownBranchRef 校验「查看某个分支」传进来的 ref，并原样返回。
 *
 * 先对形状（必须是 refs/heads/ 或 refs/remotes/ 开头，没有空白与 `..`／`@{`），
 * 再对着一份 for-each-ref 核对它真的存在。两道都要：
 *   - 只对形状不做核对，删掉的分支会让 git 回一句英文的 `ambiguous argument`；
 *   - 只核对不校验形状，`refs/heads/../../x` 这类串会先被 git 归一化再匹配上别的 ref。
 * 前缀白名单本身也挡住了「以 `-` 开头被当成选项」这件事，`--end-of-options` 只是第二道。
 */
func knownBranchRef(ctx context.Context, root, ref string) (string, error) {
	if !strings.HasPrefix(ref, "refs/heads/") && !strings.HasPrefix(ref, "refs/remotes/") {
		return "", errors.New("git: 未知分支")
	}
	if len(ref) > 1024 || strings.ContainsRune(ref, 0) ||
		strings.ContainsAny(ref, " \t\r\n") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") {
		return "", errors.New("git: 未知分支")
	}
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(raw, "\n") {
		if line == ref {
			return ref, nil
		}
	}
	return "", errors.New("git: 未知分支")
}

// ListBranches 返回分支清单：Names 是本地分支（当前分支最前），Refs 含远程分支。
func ListBranches(ctx context.Context, cwd string) (BranchList, error) {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return BranchList{}, err
	}
	current := ""
	if raw, err := run(ctx, root, "symbolic-ref", "--short", "-q", "HEAD"); err == nil {
		current = strings.TrimSpace(raw)
	}
	// 一次取全：refname / symref。`refs/remotes/origin/HEAD` 这类符号引用不是一条
	// 真分支（它指向 origin/master），列进下拉就是同一根树枝出现两次。
	//
	// 短名自己裁、不用 `%(refname:short)`：那个在「本地也有个叫 origin/master 的分支」
	// 之类的情况下会加长成 `remotes/origin/master` 来消歧义，而下拉里要的名字应当与
	// `git log --decorate` 的 `%D` 长得一样（远程是 `origin/master`），两处对不上就
	// 分不清胶囊和选项说的是不是同一条分支。
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname)%1f%(symref)", "refs/heads", "refs/remotes")
	if err != nil {
		return BranchList{}, err
	}
	names := make([]string, 0, 8)
	refs := make([]BranchRef, 0, 8)
	seen := make(map[string]bool)
	if current != "" {
		names = append(names, current)
		seen[current] = true
	}
	for _, line := range strings.Split(raw, "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\x1f", 2)
		if len(parts) < 2 || parts[1] != "" {
			continue
		}
		ref := parts[0]
		remote := strings.HasPrefix(ref, "refs/remotes/")
		short := strings.TrimPrefix(ref, "refs/heads/")
		if remote {
			short = strings.TrimPrefix(ref, "refs/remotes/")
		}
		if ref == "" || short == "" {
			continue
		}
		refs = append(refs, BranchRef{Ref: ref, Name: short, Remote: remote})
		if remote {
			continue
		}
		if seen[short] {
			continue
		}
		names = append(names, short)
		seen[short] = true
	}
	return BranchList{Current: current, Names: names, Refs: refs}, nil
}

// ErrNotRepo 表示 cwd 不在任何 Git 仓库里（或仓库无法解析）。
var ErrNotRepo = errors.New("git: 不是 Git 仓库")

// Checkout 切换到已有本地分支。
//
// 分支名必须真的在 `refs/heads` 白名单里：不能把任意 rev / pathspec 交给
// `git checkout`——实测 `*` 会被当成 pathspec 还原全部已跟踪文件（未提交改动静默
// 丢失），`HEAD~1` / tag 会切到 detached HEAD，都违背「只切本地分支」。
func Checkout(ctx context.Context, cwd, branch string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	branch = strings.TrimSpace(branch)
	if branch == "" || len(branch) > 255 || strings.ContainsRune(branch, 0) {
		return errors.New("git: 非法的分支名")
	}
	raw, err := run(ctx, root, "for-each-ref", "--format=%(refname:short)", "refs/heads")
	if err != nil {
		return err
	}
	found := false
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) == branch {
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("git: 没有名为 %q 的本地分支", branch)
	}
	_, err = run(ctx, root, "checkout", "--end-of-options", branch)
	return err
}

// Stage 暂存一个路径；path 为空表示全部。
func Stage(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	args := []string{"--literal-pathspecs", "add", "-A"}
	if path != "" {
		args = append(args, "--", path)
	}
	_, err = run(ctx, root, args...)
	return err
}

// Unstage 取消暂存一个路径；path 为空表示全部。
func Unstage(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	args := []string{"--literal-pathspecs", "reset", "-q"}
	if path != "" {
		args = append(args, "--", path)
	}
	_, err = run(ctx, root, args...)
	return err
}

// Discard 丢弃一个已跟踪文件的工作区改动（索引不动）。
func Discard(ctx context.Context, cwd, path string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	path, err = cleanPath(path)
	if err != nil {
		return err
	}
	if path == "" {
		return errors.New("git: 丢弃改动必须指定文件")
	}
	_, err = run(ctx, root, "--literal-pathspecs", "checkout", "--", path)
	return err
}

// Commit 用给定消息提交已暂存内容。作者身份完全沿用用户 git 配置。
func Commit(ctx context.Context, cwd, message string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return errors.New("git: 提交信息不能为空")
	}
	if len(message) > 100<<10 {
		return errors.New("git: 提交信息过长")
	}
	_, err = run(ctx, root, "commit", "-m", message)
	return err
}

func repoRoot(ctx context.Context, cwd string) (string, error) {
	raw, err := runAt(ctx, cwd, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", err
	}
	root := strings.TrimSpace(raw)
	if root == "" {
		return "", errors.New("git: 无法确定仓库根目录")
	}
	return root, nil
}

// RepoScope 返回 git 实际会使用的工作树根、git 目录与公共 git 目录（绝对路径）。
//
// 只看 `.git` 是否存在是不够的：`.git/config` 里的 `core.worktree` 或 `.git`
// 文件里的 `gitdir:` 能把 git 指向工作区外的另一个仓库；网关靠这里的结果做
// 工作区围栏，三处路径都要校验。不是仓库时返回 ErrNotRepo。
func RepoScope(ctx context.Context, cwd string) (root, gitDir, commonDir string, err error) {
	raw, err := runAt(ctx, cwd, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir")
	if err != nil {
		var ce *CommandError
		if errors.As(err, &ce) {
			return "", "", "", fmt.Errorf("%w: %s", ErrNotRepo, ce.Message)
		}
		return "", "", "", err
	}
	lines := strings.Split(strings.TrimRight(raw, "\r\n"), "\n")
	if len(lines) < 3 {
		return "", "", "", ErrNotRepo
	}
	root = filepath.Clean(strings.TrimRight(lines[0], "\r"))
	gitDir = filepath.Clean(strings.TrimRight(lines[1], "\r"))
	commonDir = strings.TrimRight(lines[2], "\r")
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(cwd, commonDir)
	}
	commonDir = filepath.Clean(commonDir)
	if root == "" || root == "." || gitDir == "" || commonDir == "" {
		return "", "", "", ErrNotRepo
	}
	return root, gitDir, commonDir, nil
}

// run 以仓库根为 -C 执行命令；调用方通常已拿到 root。
func run(ctx context.Context, cwd string, args ...string) (string, error) {
	return runAt(ctx, cwd, args...)
}

// runAt 固定 git 的机器可读参数与环境。
func runAt(ctx context.Context, cwd string, args ...string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		return "", errors.New("git: 缺少工作目录")
	}
	base := []string{"-C", cwd, "--no-pager", "-c", "color.ui=false", "-c", "core.quotePath=false",
		// 仓库自己配置的 fsmonitor 是一条可执行命令；服务端执行 git 时不跑它。
		"-c", "core.fsmonitor=false"}
	full := append(base, args...)

	cctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, "git", full...)
	cmd.Env = gitEnv()
	cmd.WaitDelay = 2 * time.Second
	var stdout, stderr limitedBuffer
	stdout.max = maxOutputBytes
	stderr.max = 32 << 10
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		if stdout.truncated {
			return "", &CommandError{Args: args, Message: "git 输出超过 8MB，已中止"}
		}
		return stdout.String(), nil
	}
	var exitErr *exec.ExitError
	code := -1
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	}
	msg := strings.TrimSpace(stderr.String())
	if msg == "" {
		msg = err.Error()
	}
	return "", &CommandError{Args: args, Message: msg, Code: code}
}

// gitEnv 继承操作者环境，但剔除会把 -C 重定向到别处的仓库变量。
// 否则部署环境里一个 GIT_DIR 就能让面板读写另一个仓库。
// proxySource 返回面板设置里的代理地址（空 = 直连）。
//
// 为什么要显式传：git 自己只看环境变量，而「设置里的代理」不在进程环境里；
// 不注入的话 `git pull` 永远是直连——用户在代理里看不到任何流量。
var proxySource func() string

// SetProxySource 注册代理来源（装配层在启动时注入）。
func SetProxySource(fn func() string) {
	proxySource = fn
}

func gitEnv() []string {
	src := os.Environ()
	out := make([]string, 0, len(src)+10)
	for _, kv := range src {
		skip := false
		for _, key := range []string{"GIT_DIR=", "GIT_WORK_TREE=", "GIT_INDEX_FILE=", "GIT_OBJECT_DIRECTORY=", "GIT_ALTERNATE_OBJECT_DIRECTORIES="} {
			if strings.HasPrefix(kv, key) {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, kv)
		}
	}
	// 继承的代理变量先剔除，再按设置注入：否则宿主机环境会和面板设置打架，
	// 出现「面板里填了代理却按宿主机变量直连」这种难查的状态。
	out = netproxy.StripEnv(out)
	if proxySource != nil {
		out = append(out, netproxy.Env(proxySource())...)
	}
	out = append(out, "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1")
	return envpath.Ensure(out)
}

// limitedBuffer 是带上限的 stdout/stderr 收集器；超过上限只标记，不无限增长。
type limitedBuffer struct {
	buf       bytes.Buffer
	max       int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.max <= 0 {
		return b.buf.Write(p)
	}
	room := b.max - b.buf.Len()
	if room <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > room {
		_, _ = b.buf.Write(p[:room])
		b.truncated = true
		return len(p), nil
	}
	return b.buf.Write(p)
}

func (b *limitedBuffer) String() string { return b.buf.String() }

// --- porcelain / numstat / log 解析（纯函数，单测覆盖） ---

func parseStatus(raw string) Snapshot {
	out := Snapshot{IsRepo: true, Entries: make([]StatusEntry, 0, 16)}
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		field := tokens[i]
		if field == "" {
			continue
		}
		if strings.HasPrefix(field, "# ") {
			parseHeader(&out, field[2:])
			continue
		}
		switch {
		case strings.HasPrefix(field, "? "):
			out.Entries = append(out.Entries, StatusEntry{Path: field[2:], XY: "??"})
		case strings.HasPrefix(field, "1 "):
			path, ok := fieldsAfter(field, 8)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
		case strings.HasPrefix(field, "2 "):
			path, ok := fieldsAfter(field, 9)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
			// 重命名/复制记录的下一个 NUL 字段是原路径，跳过。
			if i+1 < len(tokens) {
				i++
			}
		case strings.HasPrefix(field, "u "):
			path, ok := fieldsAfter(field, 10)
			if !ok {
				continue
			}
			out.Entries = append(out.Entries, StatusEntry{Path: path, XY: normalizeXY(field[2:4])})
		}
	}
	return out
}

func parseHeader(s *Snapshot, line string) {
	switch {
	case strings.HasPrefix(line, "branch.oid "):
		oid := strings.TrimSpace(line[len("branch.oid "):])
		if oid == "(initial)" {
			// 空仓库：还没有任何提交，`s.Branch` 本来就该是空（原来这一支这么写）。
			s.Branch = ""
			return
		}
		// 记下 HEAD 的提交号：`WatchSet` 靠它发现「提交了」（见 Snapshot.Head）。
		s.Head = oid
	case strings.HasPrefix(line, "branch.head "):
		head := strings.TrimSpace(line[len("branch.head "):])
		if head == "(detached)" {
			s.Detached = true
			s.Branch = ""
			return
		}
		s.Branch = head
	case strings.HasPrefix(line, "branch.upstream "):
		s.Upstream = strings.TrimSpace(line[len("branch.upstream "):])
	case strings.HasPrefix(line, "branch.ab "):
		fields := strings.Fields(line[len("branch.ab "):])
		for _, f := range fields {
			if strings.HasPrefix(f, "+") {
				s.Ahead, _ = strconv.Atoi(f[1:])
			} else if strings.HasPrefix(f, "-") {
				s.Behind, _ = strconv.Atoi(f[1:])
			}
		}
	}
}

// fieldsAfter 跳过 n 个空格分隔字段，返回剩下的原始文本（保留路径内的连续空格）。
func fieldsAfter(s string, n int) (string, bool) {
	idx := 0
	for i := 0; i < n; i++ {
		j := strings.IndexByte(s[idx:], ' ')
		if j < 0 {
			return "", false
		}
		idx += j + 1
	}
	if idx >= len(s) {
		return "", false
	}
	return s[idx:], true
}

func normalizeXY(xy string) string {
	if len(xy) != 2 {
		return xy
	}
	return strings.ReplaceAll(xy, ".", " ")
}

func parseNumstat(raw string) map[string]*LineCounts {
	out := make(map[string]*LineCounts)
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); i++ {
		token := tokens[i]
		if token == "" {
			continue
		}
		parts := strings.SplitN(token, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		add, del, path := parts[0], parts[1], parts[2]
		if path == "" {
			// rename: 下两个字段是 old, new。
			if i+2 < len(tokens) {
				path = tokens[i+2]
				i += 2
			} else {
				continue
			}
		}
		counts := &LineCounts{}
		if add == "-" || del == "-" {
			counts.Binary = true
		} else {
			counts.Additions, _ = strconv.Atoi(add)
			counts.Deletions, _ = strconv.Atoi(del)
		}
		out[path] = counts
	}
	return out
}

func applyCounts(entries []StatusEntry, counts map[string]*LineCounts, staged bool) {
	for i := range entries {
		if c, ok := counts[entries[i].Path]; ok {
			if staged {
				entries[i].Staged = c
			} else {
				entries[i].Unstaged = c
			}
		}
	}
}

func parseLog(raw string) []LogEntry {
	lines := strings.Split(raw, "\n")
	out := make([]LogEntry, 0, len(lines))
	for _, line := range lines {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\x1f")
		if len(parts) < 7 {
			continue
		}
		parents := []string{}
		if strings.TrimSpace(parts[6]) != "" {
			parents = strings.Fields(parts[6])
		}
		out = append(out, LogEntry{
			Hash:     parts[0],
			Subject:  parts[1],
			Author:   parts[2],
			Date:     parts[3],
			HashFull: parts[4],
			Refs:     parts[5],
			Parents:  parents,
		})
	}
	return out
}

func cleanPath(path string) (string, error) {
	// 不能 TrimSpace：git 允许文件名以空格开头/结尾，去掉会指向另一个文件。
	if path == "" {
		return "", nil
	}
	if strings.ContainsRune(path, 0) {
		return "", errors.New("git: 路径包含非法字符")
	}
	path = filepath.ToSlash(path)
	if strings.HasPrefix(path, "/") || strings.HasPrefix(path, "../") || path == ".." {
		return "", errors.New("git: 路径必须在仓库内")
	}
	for _, part := range strings.Split(path, "/") {
		if part == ".." {
			return "", errors.New("git: 路径必须在仓库内")
		}
	}
	return path, nil
}

func validHash(hash string) bool {
	if len(hash) < 7 || len(hash) > 64 {
		return false
	}
	for _, r := range hash {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') && (r < 'A' || r > 'F') {
			return false
		}
	}
	return true
}

// Fetch 只更新远程追踪引用，不动工作区、不动当前分支。
//
// 为什么需要它：`git status --porcelain=v2 --branch` 的 `branch.ab` 是拿 HEAD 与
// **本地保存的** `refs/remotes/<remote>/<branch>` 比，而那个引用只在 fetch / pull
// 时更新。不 fetch 的话面板上的 behind 永远是 0——远端多了提交，界面毫无反应，
// 用户只能去终端里跑一次 `git fetch` 才知道自己落后了。
//
// **不加 `--prune`**：prune 会删掉远端已经不存在的追踪分支，那是会改变用户仓库
// 状态的写操作，而这里只是「问一句远端有什么新东西」，不该顺手删东西。
// 也不加 `--tags` / `--all`：只更新当前分支配置的 remote，与 pull 的口径一致。
//
// 只允许由用户主动触发的动作调用（面板右上角的刷新按钮）。**不要把它接进
// gitctl.WatchSet 的轮询**：那会让 NAS 每 3 秒对远端发一次请求。
func Fetch(ctx context.Context, cwd string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	_, err = run(ctx, root, "fetch", "--no-tags")
	return err
}

// Pull 拉取上游（仅 fast-forward）。分叉时明确失败，不在无头面板里制造 merge commit。
func Pull(ctx context.Context, cwd string) error {
	root, err := repoRoot(ctx, cwd)
	if err != nil {
		return err
	}
	_, err = run(ctx, root, "pull", "--ff-only")
	return err
}
