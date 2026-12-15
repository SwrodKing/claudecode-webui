// 出站 HTTP 的「仅在确认没发出去时重试」（retry.go）。
//
// 三个回归点：
//  1. TLS 握手 / 连接阶段失败（`WroteRequest` 没被调用）→ 重试并成功；
//  2. 请求写出去之后（`WroteRequest` 被调用，无论带不带错）的失败 → **不重试**，
//     直接原样报错（三家平台都没有幂等键，重发可能让同一条消息出现两次）；
//  3. 请求体在每次尝试时重新构造——复用同一个 Reader 会让第二次发出空包。
package bot

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 第一次尝试在 TLS 握手阶段被掐断，第二次成功：doRetry 重试，拿到结果。
//
// 复现的是运行日志里的真实失败形状（`local error: tls: error decoding message`）：
// 握手阶段失败 = 请求还没写出去（`WroteRequest` 不会被成功回调）。用假 `Transport`
// 直接返回 `*url.Error` 包装的 tls 错误来模拟这一路径；真实 TLS 服务端会在握手
// 被拒后给连接加数秒防握手延迟，拖慢整套测试，不是这里要验证的东西。
func TestDoRetryRetriesHandshakeFailure(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var attempts atomic.Int32
	var seen []string
	rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		seen = append(seen, string(b))
		if attempts.Add(1) == 1 {
			return nil, &url.Error{Op: "Post", URL: r.URL.String(), Err: tls.RecordHeaderError{Msg: "tls: error decoding message"}}
		}
		return &http.Response{
			StatusCode: 200,
			Body:       io.NopCloser(strings.NewReader("ok:" + string(b))),
			Header:     make(http.Header),
			Request:    r,
		}, nil
	})
	client := &http.Client{Transport: rt}

	resp, err := doRetry(context.Background(), client, func(ctx context.Context) (*http.Request, error) {
		// 每次都要新建请求（请求体是新的 Reader）。
		return http.NewRequestWithContext(ctx, http.MethodPost, "https://api.sgroup.qq.com/v2/groups/x/messages", strings.NewReader("payload"))
	})
	if err != nil {
		t.Fatalf("握手失败应当重试并成功，实际: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if string(body) != "ok:payload" {
		// 这条同时验证「请求体在每次尝试时重新构造」：如果复用了第一次的 Reader，
		// 第二次发出去的是空包，这里会是 `ok:`。
		t.Fatalf("第二次尝试的请求体丢了: %q", string(body))
	}
	if got := attempts.Load(); got != 2 {
		t.Fatalf("应尝试 2 次，实际 %d", got)
	}
	if len(seen) != 2 || seen[0] != "payload" || seen[1] != "payload" {
		t.Fatalf("两次请求体应当一样且非空: %v", seen)
	}
}

// 请求已经写出之后的失败（TLS 握手成功、请求发出后连接被服务端断开）**不重试**：
// 重发可能让同一条消息在聊天里出现两次。
func TestDoRetryDoesNotRetryAfterRequestWritten(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	// 服务端读完请求体后直接断开连接，不写响应。
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		if hj, ok := w.(http.Hijacker); ok {
			conn, _, err := hj.Hijack()
			if err == nil {
				conn.Close()
				return
			}
		}
		panic(http.ErrAbortHandler)
	}))
	defer srv.Close()

	var attempts atomic.Int32
	client := &http.Client{Timeout: 5 * time.Second}
	_, err := doRetry(context.Background(), client, func(ctx context.Context) (*http.Request, error) {
		attempts.Add(1)
		return http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, strings.NewReader("payload"))
	})
	if err == nil {
		t.Fatal("请求已写出后断连应当报错")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("请求已写出就不该重试，实际尝试了 %d 次", got)
	}
	var ue *url.Error
	if !errors.As(err, &ue) {
		t.Fatalf("错误形状应当是 *url.Error: %v", err)
	}
}

// 永不响应（触发 http.Client.Timeout）**不重试**：再等一个超时没有意义。
func TestDoRetryDoesNotRetryTimeout(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var attempts atomic.Int32
	// 请求发出后等到客户端超时（服务端不回响应）。
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-block
	}))
	defer func() {
		close(block)
		srv.Close()
	}()

	client := &http.Client{Timeout: 200 * time.Millisecond}
	_, err := doRetry(context.Background(), client, func(ctx context.Context) (*http.Request, error) {
		attempts.Add(1)
		return http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, bytes.NewReader([]byte("x")))
	})
	if err == nil {
		t.Fatal("超时应当报错")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("超时不重试，实际尝试 %d 次", got)
	}
}

// ctx 已取消：不再重试。
func TestDoRetryStopsWhenCtxCanceled(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	var attempts atomic.Int32
	_, err := doRetry(ctx, &http.Client{Timeout: 5 * time.Second}, func(ctx context.Context) (*http.Request, error) {
		attempts.Add(1)
		return http.NewRequestWithContext(ctx, http.MethodPost, "https://api.sgroup.qq.com/v2/groups/x/messages", nil)
	})
	if err == nil {
		t.Fatal("ctx 已取消应当报错")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("ctx 取消后不该重试，实际尝试 %d 次", got)
	}
}

// 重试次数上限：一直握手失败也只试 retryAttempts 次。
func TestDoRetryStopsAtAttemptLimit(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	origAttempts := retryAttempts
	retryAttempts = 3
	t.Cleanup(func() {
		retryBackoff = origBackoff
		retryAttempts = origAttempts
	})

	var attempts atomic.Int32
	rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		attempts.Add(1)
		return nil, &url.Error{Op: "Post", URL: r.URL.String(), Err: tls.RecordHeaderError{Msg: "tls: error decoding message"}}
	})
	_, err := doRetry(context.Background(), &http.Client{Transport: rt}, func(ctx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodPost, "https://api.sgroup.qq.com/v2/groups/x/messages", strings.NewReader("x"))
	})
	if err == nil {
		t.Fatal("握手一直失败应当最终报错")
	}
	if got := attempts.Load(); got != 3 {
		t.Fatalf("应当是 retryAttempts=3 次，实际 %d", got)
	}
}

// `ErrAuth` 不该被当成「可以重试的传输层失败」。
func TestRetryableTransportRejectsAuthError(t *testing.T) {
	// 直接调判据：凭据错误、超时、已写出、写到一半，四者都不该重试。
	if retryableTransport(fmt.Errorf("%w: x", ErrAuth), true, nil) {
		t.Fatal("ErrAuth 不该重试")
	}
	if retryableTransport(&url.Error{Op: "Post", URL: "x", Err: context.DeadlineExceeded}, true, nil) {
		t.Fatal("超时不该重试")
	}
	// 第三个参数是 notWritten：false = 已经写出去了（或写到一半失败了）。
	if retryableTransport(&url.Error{Op: "Post", URL: "x", Err: errors.New("tls: error decoding message")}, false, nil) {
		t.Fatal("请求已经写出 / 写到一半失败后不该重试")
	}
	if retryableTransport(&url.Error{Op: "Post", URL: "x", Err: errors.New("tls: error decoding message")}, true, context.Canceled) {
		t.Fatal("调用方已取消时不该重试")
	}
	if !retryableTransport(&url.Error{Op: "Post", URL: "x", Err: errors.New("local error: tls: error decoding message")}, true, nil) {
		t.Fatal("未写出的 TLS 握手失败应当可以重试")
	}
}

// **`WroteRequest` 回调带错（写到一半失败）不重试**：请求可能已被对端读到。
//
// 判据不能只看「`WroteRequest` 有没有被调用」——`net/http/request.go` 的 defer 让它
// 总是会被调用，必须看回调里带的 `Err`。这个用假 Transport 直接给一个带错的回调
// 来覆盖：三条状态里只有「没回调」才是可以重发的。
func TestDoRetryDoesNotRetryPartialWrite(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var attempts atomic.Int32
	rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		attempts.Add(1)
		// 模拟「写出阶段失败」：WroteRequest 被调用且带 Err。
		if trace := httptrace.ContextClientTrace(r.Context()); trace != nil && trace.WroteRequest != nil {
			trace.WroteRequest(httptrace.WroteRequestInfo{Err: errors.New("write: broken pipe")})
		}
		return nil, &url.Error{Op: "Post", URL: r.URL.String(), Err: errors.New("write: broken pipe")}
	})
	_, err := doRetry(context.Background(), &http.Client{Transport: rt}, func(ctx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodPost, "https://api.sgroup.qq.com/v2/groups/x/messages", strings.NewReader("payload"))
	})
	if err == nil {
		t.Fatal("写到一半失败应当报错")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("写到一半失败不该重试，实际尝试 %d 次", got)
	}
}

// 真实场景的最小复现：TLS 握手被中途打断（`tls: error decoding message` 来自
// 服务端回了一个畸形记录）。这里用一个假 `RoundTripper` 直接在握手阶段失败，
// 确认经过 `doRetry` 之后第二次能拿到响应，且第二次请求体完整。
func TestDoRetryReplaysRequestBodyPerAttempt(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var seen []string
	rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		seen = append(seen, string(b))
		if len(seen) == 1 {
			// 模拟「连接建立阶段失败」：没写出，Do 包成 *url.Error 交回来。
			return nil, &url.Error{Op: "Post", URL: r.URL.String(), Err: tls.RecordHeaderError{Msg: "tls: error decoding message"}}
		}
		return &http.Response{
			StatusCode: 200,
			Body:       io.NopCloser(strings.NewReader("ok")),
			Header:     make(http.Header),
			Request:    r,
		}, nil
	})
	client := &http.Client{Transport: rt}

	resp, err := doRetry(context.Background(), client, func(ctx context.Context) (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodPost, "https://api.sgroup.qq.com/v2/groups/x/messages", bytes.NewReader([]byte(`{"content":"hi"}`)))
	})
	if err != nil {
		t.Fatalf("应当重试并成功: %v", err)
	}
	resp.Body.Close()
	if len(seen) != 2 {
		t.Fatalf("应尝试 2 次，实际 %d", len(seen))
	}
	if seen[0] != `{"content":"hi"}` || seen[1] != `{"content":"hi"}` {
		t.Fatalf("两次请求体应当一样且非空: %v", seen)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
