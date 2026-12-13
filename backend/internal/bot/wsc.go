// 出站 WebSocket 客户端：钉钉 Stream 与 QQ 官方机器人都用它。
//
// 为什么不用 wsframe：那个包是**服务端视角**（读帧时不解掩码，写帧时不加掩码），
// 而这两家平台都是服务端，我们作为客户端发出去的帧必须掩码、收到的是未掩码帧。
// 太容易在「哪一端加锁」上搞混——客户端单独一份、只做这一条方向，比给服务端那份
// 加一堆 mode 开关更可控。仍然零依赖，只用 net / crypto，与仓库的取向一致。
package bot

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// wsConn 是一条客户端 WebSocket 连接。
//
// 只支持平台需要的子集：文本帧、ping/pong、close；不分片发送，接收时聚合分片。
type wsConn struct {
	conn net.Conn
	r    *bufio.Reader
	// wmu 串行化写：钉钉/QQ 都不允许多个 goroutine 交错写帧。
	wmu sync.Mutex
}

// dialWebSocket 连上一个 wss/http 地址（URL 里可以带 query，例如 ticket）。
func dialWebSocket(rawURL string, timeout time.Duration) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("bot: 解析 WebSocket 地址: %w", err)
	}
	if u.Scheme != "wss" && u.Scheme != "ws" {
		return nil, fmt.Errorf("bot: 不支持的 WebSocket 协议 %q", u.Scheme)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		if u.Scheme == "wss" {
			host += ":443"
		} else {
			host += ":80"
		}
	}
	dialer := &net.Dialer{Timeout: timeout}
	var conn net.Conn
	if u.Scheme == "wss" {
		conn, err = tls.DialWithDialer(dialer, "tcp", host, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
	} else {
		conn, err = dialer.Dial("tcp", host)
	}
	if err != nil {
		return nil, fmt.Errorf("bot: 连接 WebSocket: %w", err)
	}

	// 握手：客户端固定带随机 key，服务端回 101 + accept。
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(nonce[:])
	req := "GET " + u.RequestURI() + " HTTP/1.1\r\n" +
		"Host: " + u.Host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + key + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n" +
		"\r\n"
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if _, err := io.WriteString(conn, req); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("bot: WebSocket 握手写入: %w", err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("bot: WebSocket 握手响应: %w", err)
	}
	// 101 的 Body 是空 NoBody；只在拒绝时关连接。
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, fmt.Errorf("bot: WebSocket 握手被拒: %s", resp.Status)
	}
	if got := wsAccept(key); got != resp.Header.Get("Sec-WebSocket-Accept") {
		_ = conn.Close()
		return nil, errors.New("bot: WebSocket accept 校验失败")
	}
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{conn: conn, r: br}, nil
}

// wsAccept 计算 RFC 6455 §4.2.2 的 accept 值。
func wsAccept(key string) string {
	h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	return base64.StdEncoding.EncodeToString(h[:])
}

// WriteText 发一条文本帧（客户端帧必须掩码）。
func (c *wsConn) WriteText(payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.conn.Write(encodeMasked(0x1, payload)); err != nil {
		return fmt.Errorf("bot: 写 WebSocket: %w", err)
	}
	return nil
}

// ReadMessage 读一条完整消息（聚合分片），返回 opcode 与载荷。
func (c *wsConn) ReadMessage(maxBytes int) (byte, []byte, error) {
	op, fin, payload, err := readWSFrame(c.r, maxBytes)
	if err != nil {
		return 0, nil, err
	}
	if op >= 0x8 {
		return op, payload, nil
	}
	first := op
	buf := append([]byte(nil), payload...)
	for !fin {
		remaining := maxBytes - len(buf)
		if remaining <= 0 {
			return 0, nil, errors.New("bot: WebSocket 消息超长")
		}
		op2, fin2, p2, err := readWSFrame(c.r, remaining)
		if err != nil {
			return 0, nil, err
		}
		if op2 != 0x0 {
			return 0, nil, errors.New("bot: 期望 continuation 帧")
		}
		buf = append(buf, p2...)
		fin = fin2
	}
	return first, buf, nil
}

func readWSFrame(r *bufio.Reader, maxBytes int) (op byte, fin bool, payload []byte, err error) {
	if maxBytes <= 0 {
		return 0, false, nil, errors.New("bot: WebSocket 消息超长")
	}
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, false, nil, err
	}
	fin = hdr[0]&0x80 != 0
	op = hdr[0] & 0x0f
	masked := hdr[1]&0x80 != 0
	length := uint64(hdr[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, false, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, false, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	// 服务端帧按规范不掩码；仍然容忍掩码，免得换一家平台就断开。
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, false, nil, err
		}
	}
	if length > uint64(maxBytes) {
		return 0, false, nil, fmt.Errorf("bot: WebSocket 帧超长 %d", length)
	}
	payload = make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, false, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return op, fin, payload, nil
}

// encodeMasked 编一个掩码文本帧（客户端 → 服务端）。
func encodeMasked(op byte, payload []byte) []byte {
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	n := len(payload)
	head := []byte{0x80 | op}
	switch {
	case n < 126:
		head = append(head, 0x80|byte(n))
	case n <= 0xffff:
		head = append(head, 0x80|126, byte(n>>8), byte(n))
	default:
		head = append(head, 0x80|127, 0, 0, 0, 0, byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
	}
	out := make([]byte, 0, len(head)+4+n)
	out = append(out, head...)
	out = append(out, mask[:]...)
	for i, b := range payload {
		out = append(out, b^mask[i%4])
	}
	return out
}

// Close 关闭连接。
func (c *wsConn) Close() error {
	return c.conn.Close()
}

// SetReadDeadline 设置读截止时间（心跳/踢下线检测用）。
func (c *wsConn) SetReadDeadline(t time.Time) { _ = c.conn.SetReadDeadline(t) }
