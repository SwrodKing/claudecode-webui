//go:build linux

package terminal

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Linux ioctl 常量（asm-generic/ioctls.h）。
const (
	ioctlTIOCGPTN   = 0x80045430
	ioctlTIOCSPTLCK = 0x40045431
	ioctlTIOCSWINSZ = 0x5414
)

type winsize struct {
	Row    uint16
	Col    uint16
	Xpixel uint16
	Ypixel uint16
}

// Session 是一个运行中的 PTY shell。
//
// 主设备（master）由本进程持有；从设备在子进程里是 fd 0/1/2。
// Close 会向 shell 所在会话发 SIGHUP，必要时升级为 SIGKILL，确保子进程
// 不会因为前端关页而变成孤儿。
type Session struct {
	master *os.File
	cmd    *exec.Cmd

	done     chan struct{}
	waitErr  error
	closeOne sync.Once
}

// Start 在 cwd 打开一个带 PTY 的交互 shell。
func Start(shell, cwd string, cols, rows uint16) (*Session, error) {
	return StartCommand([]string{shell}, nil, cwd, cols, rows)
}

// StartCommand 用完整 argv / 环境启动 PTY（agent 终端用它套 bwrap 沙箱）。
// env 为 nil 时使用用户终端的继承环境。
func StartCommand(argv []string, env []string, cwd string, cols, rows uint16) (*Session, error) {
	if len(argv) == 0 {
		return nil, fmt.Errorf("terminal: 命令为空")
	}
	cols, rows = clampSize(cols, rows)

	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, fmt.Errorf("terminal: 打开 /dev/ptmx: %w", err)
	}
	// 解锁从设备并取编号；两步 ioctl 是 Linux 伪终端的标准握手。
	var unlock int32
	if err := ioctl(master.Fd(), ioctlTIOCSPTLCK, unsafe.Pointer(&unlock)); err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 解锁 PTY: %w", err)
	}
	var ptyNo uint32
	if err := ioctl(master.Fd(), ioctlTIOCGPTN, unsafe.Pointer(&ptyNo)); err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 读取 PTY 编号: %w", err)
	}
	slavePath := "/dev/pts/" + strconv.FormatUint(uint64(ptyNo), 10)
	slave, err := os.OpenFile(slavePath, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 打开 %s: %w", slavePath, err)
	}
	if err := resize(master, cols, rows); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, err
	}

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	if env == nil {
		env = shellEnv(cwd)
	}
	cmd.Env = env
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	// Ctty 是「子进程里的 fd 编号」：stdin 已被分配到 0，从设备就是控制终端。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}

	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("terminal: 启动 %s: %w", argv[0], err)
	}
	// 父子各持一份从设备；父进程必须立刻关掉，否则子进程退出后 master 读不到 EIO。
	_ = slave.Close()

	s := &Session{master: master, cmd: cmd, done: make(chan struct{})}
	go func() {
		s.waitErr = cmd.Wait()
		close(s.done)
	}()
	return s, nil
}

// Read 读取终端输出（原始字节，含 ANSI 转义序列）。
func (s *Session) Read(p []byte) (int, error) { return s.master.Read(p) }

// Write 把用户输入写进 PTY。
func (s *Session) Write(p []byte) (int, error) { return s.master.Write(p) }

// Resize 更新 PTY 窗口尺寸。
func (s *Session) Resize(cols, rows uint16) error {
	cols, rows = clampSize(cols, rows)
	return resize(s.master, cols, rows)
}

// Wait 等待 shell 退出并返回退出状态。
func (s *Session) Wait() error {
	<-s.done
	return s.waitErr
}

// Done 在 shell 退出后关闭，便于读循环与 Wait 解耦。
func (s *Session) Done() <-chan struct{} { return s.done }

// ExitCode 返回退出码；尚未退出时返回 -1。
func (s *Session) ExitCode() int {
	select {
	case <-s.done:
		if s.waitErr == nil {
			return 0
		}
		var exitErr *exec.ExitError
		if ok := asExitError(s.waitErr, &exitErr); ok {
			return exitErr.ExitCode()
		}
		return -1
	default:
		return -1
	}
}

// Pid 返回 shell 的进程号。
func (s *Session) Pid() int {
	if s.cmd.Process == nil {
		return -1
	}
	return s.cmd.Process.Pid
}

// Close 结束 shell（幂等）。先 SIGHUP 让交互式 shell 走正常退出流程，
// 2 秒内没退再 SIGKILL 整个进程组。
func (s *Session) Close() error {
	s.closeOne.Do(func() {
		// Wait 已经回收进程时，PID 可能被系统复用；此时只关主设备，绝不能发信号。
		select {
		case <-s.done:
			_ = s.master.Close()
			return
		default:
		}
		if s.cmd.Process != nil {
			pid := s.cmd.Process.Pid
			_ = syscall.Kill(-pid, syscall.SIGHUP)
			_ = s.master.Close()
			select {
			case <-s.done:
				// shell 自己退了，但交互式 bash 的作业控制会为每个 job 建独立进程组：
				// `npm run dev &` 这类后台作业既不在 shell 的 pgrp 里、也不是前台组，
				// 上面那两次信号都碰不到它们。按会话回扫一遍收尾。
				killSession(pid, syscall.SIGKILL)
			case <-time.After(2 * time.Second):
				_ = syscall.Kill(-pid, syscall.SIGKILL)
				killSession(pid, syscall.SIGKILL)
				<-s.done
			}
			return
		}
		_ = s.master.Close()
	})
	return nil
}

func resize(f *os.File, cols, rows uint16) error {
	ws := winsize{Row: rows, Col: cols}
	if err := ioctl(f.Fd(), ioctlTIOCSWINSZ, unsafe.Pointer(&ws)); err != nil {
		return fmt.Errorf("terminal: 设置窗口尺寸: %w", err)
	}
	return nil
}

func ioctl(fd uintptr, req uintptr, arg unsafe.Pointer) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(arg))
	if errno != 0 {
		return errno
	}
	return nil
}

// shellEnv 复制当前环境，但固定 PWD/TERM/COLORTERM。
// 终端是给用户直接用的，保留操作者的环境（PATH、代理、语言等）；只删掉
// 会让 shell 误判目录/终端能力的旧值。
func shellEnv(cwd string) []string {
	src := os.Environ()
	out := make([]string, 0, len(src)+3)
	for _, kv := range src {
		switch {
		case strings.HasPrefix(kv, "PWD="), strings.HasPrefix(kv, "OLDPWD="),
			strings.HasPrefix(kv, "TERM="), strings.HasPrefix(kv, "COLORTERM="):
			continue
		}
		out = append(out, kv)
	}
	out = append(out, "PWD="+cwd, "TERM=xterm-256color", "COLORTERM=truecolor")
	// **必须给一个 UTF-8 locale**：本应用由系统的启动器拉起，继承环境里常常
	// 一个 LANG / LC_* 都没有。此时 bash 的 `\w`（以及 ls、git 等一切按 locale
	// 判定字符集的东西）会把非 ASCII 字节逐字节转义成 `M-fM-~\M-^X` 一类形态——
	// 中文目录名在提示符里就变成乱码，`ls` 的中文文件名也会显示成 `'...'`。
	//
	// 为什么只补 LC_CTYPE 而不补 LANG：LC_CTYPE 管「字符集与宽字符」，正是这里
	// 需要的那一项；LANG 还会影响消息语言，用户环境里若已有别的语言设置，
	// 不该被这行悄悄改掉。**已显式设过的不覆盖**——用户自己的选择优先。
	if !hasAnyLocale(src) {
		out = append(out, "LC_CTYPE=C.UTF-8")
	}
	return out
}

func asExitError(err error, target **exec.ExitError) bool {
	for err != nil {
		if e, ok := err.(*exec.ExitError); ok {
			*target = e
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

// killSession 向「会话 id 等于 sid」的所有进程发信号。
//
// Setsid 让 shell 成为会话首进程（sid == pid），它派生的一切都留在该会话里；
// 只按进程组杀会漏掉 bash 作业控制给后台 job 另建的组。
func killSession(sid int, sig syscall.Signal) {
	if sid <= 0 {
		return
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == sid {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		// 格式：pid (comm) state ppid pgrp session ...；comm 可能含空格与括号。
		idx := strings.LastIndexByte(string(b), ')')
		if idx < 0 {
			continue
		}
		fields := strings.Fields(string(b[idx+1:]))
		if len(fields) < 4 {
			continue
		}
		if got, err := strconv.Atoi(fields[3]); err == nil && got == sid {
			_ = syscall.Kill(pid, sig)
		}
	}
}

// sessionHasOtherProcesses 报告 shell 所在的 POSIX 会话里是否还有除顶层 shell
// 以外的进程（前台命令、后台任务、REPL 都算）。用于空闲回收前的「确认空闲」：
// 只看到 shell 自己时才算空闲；/proc 读不到时返回错误，调用方按未知（不回收）处理。
//
// 套了 bwrap 时顶层 pid 是 bwrap，会话里常驻的 bwrap 包装进程与它拉起的 shell
// 都不算「还在忙」；其余进程（shell 的子命令、嵌套 shell 等）才算。
func sessionHasOtherProcesses(pid int, shell string, wrapped bool) (bool, error) {
	if pid <= 0 {
		return false, nil
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return false, err
	}
	if wrapped {
		var procs []procSample
		for _, e := range entries {
			p, err := strconv.Atoi(e.Name())
			if err != nil {
				continue
			}
			fields, err := procStatFields(p)
			if err != nil || len(fields) < 4 {
				continue
			}
			if got, err := strconv.Atoi(fields[3]); err != nil || got != pid {
				continue
			}
			ppid, _ := strconv.Atoi(fields[1])
			comm, _ := os.ReadFile("/proc/" + e.Name() + "/comm")
			exe, _ := os.Readlink("/proc/" + e.Name() + "/exe")
			procs = append(procs, procSample{pid: p, ppid: ppid, comm: strings.TrimSpace(string(comm)), exe: exe})
		}
		return wrappedSessionBusy(pid, shell, procs), nil
	}
	for _, e := range entries {
		pid2, err := strconv.Atoi(e.Name())
		if err != nil || pid2 == pid {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		// 格式：pid (comm) state ppid pgrp session ...；comm 可含空格/括号。
		idx := strings.LastIndexByte(string(b), ')')
		if idx < 0 {
			continue
		}
		fields := strings.Fields(string(b[idx+1:]))
		if len(fields) < 4 {
			continue
		}
		if got, err := strconv.Atoi(fields[3]); err == nil && got == pid {
			return true, nil
		}
	}
	return false, nil
}

// procSample 是判断包装终端是否空闲所需的最小 /proc 样本。
type procSample struct {
	pid  int
	ppid int
	comm string
	exe  string
}

// wrappedSessionBusy 判断 bwrap 包装的会话里是否还有包装链与基础 shell 之外的进程。
//
// 包装链：顶层 pid（bwrap）以及同会话里 exe 与顶层相同的嵌套 bwrap；基础 shell：
// 名字与 shell 匹配、父进程是包装链的进程。只认这一层 shell，shell 里再起一个同名
// 子 shell 仍然是「有活在跑」。
func wrappedSessionBusy(sid int, shell string, procs []procSample) bool {
	byPid := make(map[int]procSample, len(procs))
	for _, p := range procs {
		byPid[p.pid] = p
	}
	top := byPid[sid]
	isWrapper := func(p procSample) bool {
		if p.pid == sid {
			return true
		}
		if top.exe != "" {
			return p.exe == top.exe
		}
		return p.comm == "bwrap"
	}
	names := map[string]bool{}
	if base := filepath.Base(shell); base != "" && base != "." && base != "/" {
		names[base] = true
	}
	if real, err := filepath.EvalSymlinks(shell); err == nil {
		names[filepath.Base(real)] = true
	}
	baseSeen := false
	for _, p := range procs {
		if isWrapper(p) {
			continue
		}
		if !baseSeen && names[p.comm] {
			parent, ok := byPid[p.ppid]
			if p.ppid == sid || (ok && isWrapper(parent)) {
				baseSeen = true
				continue
			}
		}
		return true
	}
	return false
}

// procStatFields 读取 /proc/<pid>/stat 中 comm 之后的字段：
// [0]=state [1]=ppid [2]=pgrp [3]=session [4]=tty_nr [5]=tpgid ...
func procStatFields(pid int) ([]string, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return nil, err
	}
	idx := strings.LastIndexByte(string(b), ')')
	if idx < 0 {
		return nil, fmt.Errorf("terminal: /proc/%d/stat 格式异常", pid)
	}
	return strings.Fields(string(b[idx+1:])), nil
}

// foregroundIsShell 报告终端当前前台进程组是否停在 shell 自己身上（即等待输入）。
//
// 未套沙箱时顶层 pid 就是 shell；套了 bwrap 时顶层 pid 是 bwrap，shell 是会话里
// 名为 shell 可执行文件的进程（bwrap 0.8 会多一层 bwrap 子进程），因此在前台
// 进程组里找 comm == shell basename 的进程。无法观察时返回 false（调用方退化为
// 静默/超时推断，不把不可观察说成空闲）。
func foregroundIsShell(pid int, shell string, wrapped bool) bool {
	if pid <= 0 {
		return false
	}
	fields, err := procStatFields(pid)
	if err != nil || len(fields) < 6 {
		return false
	}
	tpgid, err := strconv.Atoi(fields[5])
	if err != nil || tpgid <= 0 {
		return false
	}
	if !wrapped {
		return tpgid == pid
	}
	want := filepath.Base(shell)
	wantReal := ""
	if real, err := filepath.EvalSymlinks(shell); err == nil {
		wantReal = filepath.Base(real)
	}
	if want == "" || want == "." || want == "/" {
		return false
	}
	for _, e := range procEntries() {
		cpid, err := strconv.Atoi(e)
		if err != nil || cpid == pid {
			continue
		}
		cf, err := procStatFields(cpid)
		if err != nil || len(cf) < 4 {
			continue
		}
		sid, err := strconv.Atoi(cf[3])
		if err != nil || sid != pid {
			continue
		}
		pgrp, err := strconv.Atoi(cf[2])
		if err != nil || pgrp != tpgid {
			continue
		}
		comm, err := os.ReadFile("/proc/" + e + "/comm")
		if err == nil {
			name := strings.TrimSpace(string(comm))
			if name == want || (wantReal != "" && name == wantReal) {
				return true
			}
		}
	}
	return false
}

// procEntries 返回 /proc 下的数字目录名；失败时返回 nil（调用方按不可观察处理）。
func procEntries() []string {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}
