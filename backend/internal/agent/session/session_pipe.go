// 与会话后端之间的字节管道：写队列、超时、读循环。
//
// 为什么单独一个文件：这里每一条约束都是踩过坑之后定下来的——写不得阻塞读循环、
// 写要有超时、stdin 不能关。和状态机混在两千行里时，改动很容易只看一半。
package session

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
)

// Transport 是与会话后端通信的双工通道。
// 真实实现是子进程管道，测试用 net.Pipe 即可，无需真的拉起 claude。
type Transport interface {
	io.Reader
	io.Writer
	io.Closer
}

// writeReq 是一条待写入 stdin 的行；ack 非空时调用方等待写入结果。
type writeReq struct {
	line []byte
	ack  chan error
}

// pendingCall 是一次等待回包的控制请求。
//
// ch 只由读循环写、由 request 读，**永远不被 close**；done 只由 Close 关闭。
// 曾经在 Close 里 close(ch)，而读循环是「从 map 取出 ch 后就放手发送」，
// 两者交错会 panic（send on closed channel），panic 发生在读循环 goroutine 里
// 没有 recover，整个 ccweb 进程会跟着退出。现在关闭方只关 done，发送方 select 它。
type pendingCall struct {
	ch   chan controlResponse
	done chan struct{}
}

// controlResponse 是一条控制回包。subtype 必须一起带上：
// CLI 拒绝请求时回 subtype=error 且载荷为空，只看载荷会把失败当成功。
type controlResponse struct {
	payload json.RawMessage
	subtype string
	errText string
}

// writeLine 写一行 NDJSON。写操作必须串行，否则两条消息会交错。
func (s *Session) writeLine(b []byte) error {
	req := writeReq{line: append(b, '\n'), ack: make(chan error, 1)}
	select {
	case s.send <- req:
	case <-s.done:
		return errors.New("session: 会话已关闭")
	}
	select {
	case err := <-req.ack:
		return err
	case <-s.done:
		return errors.New("session: 会话已关闭")
	}
}

// writeAsync 只入队、不等待写入结果。用于读循环里的回包（失败的会话反正会被关掉）。
// 队列满说明对端长时间不读 stdin，此时会话已经不可用：直接关闭，别把读循环挂住。
func (s *Session) writeAsync(b []byte) {
	select {
	case s.send <- writeReq{line: append(b, '\n')}:
	case <-s.done:
	default:
		_ = s.Close()
	}
}

// writeLoop 串行写 stdin。写失败即关会话：stdin 断了等于会话结束。
func (s *Session) writeLoop() {
	for {
		select {
		case <-s.done:
			return
		case req := <-s.send:
			err := s.writeNow(req.line)
			if req.ack != nil {
				req.ack <- err
			}
			if err != nil {
				_ = s.Close()
				return
			}
		}
	}
}

// WriteTimeout 是单次写入 stdin 的上限。
//
// `tr.Write` 在管道写满时会一直阻塞——只有对端（claude）在持续读时它才会返回。
// 进程活着但卡住（例如它自己的 stdin 缓冲被某个不退出的事件占满）时，这条路径
// 会把等 ack 的调用方一起挂死：`/api/session` 的 prompt、审批回包、切模式都走它，
// 表现为「点发送之后请求永远不返回」，而界面没有任何可解释的状态。
//
// 10 秒是「正常写入一定够快」的量级：一条 prompt 最多几百 KB（附件另算，走 base64
// 也已限 10MB），本机管道几毫秒就能写完。超时按「会话不可用」处理——继续留着
// 一个写不进 stdin 的进程没有意义，重开会话才能恢复。
var WriteTimeout = 10 * time.Second

// writeNow 把一行写进 stdin，带超时保护。
//
// 写操作本身没有可用的 deadline（Linux 的 pipe 不支持 SetWriteDeadline，
// Transport 也只是 io.Writer），所以在 goroutine 里写、主流程等结果或超时。
// 超时后**不能让那个 goroutine 一直占着 wmu**：它自己持锁，而 wmu 是串行化的
// 依据；这里直接关会话（Close 会关掉底层管道，被阻塞的 Write 随之返回）。
func (s *Session) writeNow(b []byte) error {
	done := make(chan error, 1)
	go func() {
		s.wmu.Lock()
		defer s.wmu.Unlock()
		_, err := s.tr.Write(b)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("session: 写入失败: %w", err)
		}
		s.idle.Store(time.Now().UnixNano())
		return nil
	case <-s.done:
		return errors.New("session: 会话已关闭")
	case <-time.After(WriteTimeout):
		return fmt.Errorf("session: 写入超时（%s，claude 进程没有读取 stdin）", WriteTimeout)
	}
}

// request 发送一条控制请求并等待其回包。
func (s *Session) request(line []byte, requestID string, timeout time.Duration) (controlResponse, error) {
	call := &pendingCall{ch: make(chan controlResponse, 1), done: make(chan struct{})}
	s.pmu.Lock()
	if _, dup := s.pending[requestID]; dup {
		s.pmu.Unlock()
		return controlResponse{}, fmt.Errorf("session: request_id %q 重复", requestID)
	}
	s.pending[requestID] = call
	s.pmu.Unlock()

	if err := s.writeLine(line); err != nil {
		s.removePending(requestID)
		return controlResponse{}, err
	}

	select {
	case resp := <-call.ch:
		return resp, nil
	case <-time.After(timeout):
		s.removePending(requestID)
		return controlResponse{}, fmt.Errorf("session: 等待 %q 回包超时（%s）", requestID, timeout)
	case <-s.done:
		return controlResponse{}, errors.New("session: 会话已关闭")
	}
}

func (s *Session) removePending(id string) {
	s.pmu.Lock()
	delete(s.pending, id)
	s.pmu.Unlock()
}

// readLoop 持续读取 CLI 输出并分发事件。
func (s *Session) readLoop() {
	defer func() {
		// 先关 readLoopDone 再调 Close：Close 会等读循环退出，反过来等会死锁。
		close(s.readLoopDone)
		// 读循环结束意味着进程退出/管道断开。
		s.Close()
	}()

	sc := bufio.NewScanner(s.tr)
	sc.Buffer(make([]byte, 0, 64*1024), int(s.lineLimit()))
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		s.idle.Store(time.Now().UnixNano())
		s.handleLine(line)
	}
	// Scan 返回 false 也可能是「行太长」而不是 EOF。不检查 Err 的话会话会
	// 无声无息地 close，前端只看到一条 closed，根本不知道发生了什么。
	if err := sc.Err(); err != nil {
		// 我们自己关掉的会话不算「读取中断」：Close 会先关掉管道，Scanner 拿到的是
		// `file already closed`。空闲回收、用户点「结束进程」、切换 claude 版本都会
		// 走到这里——报出去只会在「连接已关闭」旁边多一条吓人的红字。
		// 真正的故障（进程崩了、单行超限）此时 done 还没关，照常报。
		select {
		case <-s.done:
			return
		default:
		}
		s.emitData(KindError, map[string]any{
			"message": fmt.Sprintf("读取 claude 输出中断：%v（单行上限 %d 字节）", err, s.lineLimit()),
		})
	}
}
