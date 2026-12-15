// 出站 HTTP 的「仅在确认没发出去时重试」。
//
// 腾讯 QQ 的 `api.sgroup.qq.com` 从这台机器直连时，TLS 握手会偶发被对端打断：
// 客户端看到 `local error: tls: error decoding message`（实测：两个解析 IP 之一
// 120.204.2.192 约每 20 次握手 3 次失败，立刻重试就成功；另一个 IP 0/20）。这条
// 失败发生在连接建立阶段，请求根本没写出去——但以前它跟着 `Send` 一起失败，
// `supervisor.sendReply` 记一行日志就 return，用户那边的表现正是「模型答完了，
// QQ 里没收到」。
//
// dsh 的参照：核心层按 `retryable` / `rate-limit` 分类重试（`vendor/im/core/src/bot.ts`
// 的 `withRetry`，`PIPELINE_ATTEMPTS = 3`，退避 `STREAM_BACKOFF_BASE_MS = 500`、
// 倍增、上限 `STREAM_BACKOFF_MAX_MS = 8000`）；它敢重试「已经写出去但不保证没送达」
// 的失败，是因为适配器提供了幂等键（飞书 `uuid`、QQ 的 `(msg_id, msg_seq)` 去重）。
// 我们这边三家平台都没有可复用的幂等键（QQ 的 `msg_seq` 只跟着被动回复的 `msg_id`，
// 主动消息没有），所以**不能照搬「5xx / 网络错误一律重试」**：只要请求已经写出去了，
// 重发就可能让同一段回答在聊天里出现两次。
//
// 因此判据收紧成一条：**`WroteRequest` 没被成功回调 = 请求还没写出去** → 安全重发。
// 其余（已经写出、超时、调用方取消）一律把错误原样交回去。
package bot

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sync/atomic"
	"time"
)

// retryAttempts 是一次出站请求最多试几次（含第一次）。
//
// 与 dsh `PIPELINE_ATTEMPTS` 同为 3：两次重试足够把「每 20 次 3 次」的独立失败压到
// 千分之一以下，又不至于在一次真断网时拖太久。是变量而不是常量，测试可以调小。
var retryAttempts = 3

// retryBackoff 是第一次失败后的等待（沿用 dsh 的 `STREAM_BACKOFF_BASE_MS`），之后
// 每次翻倍，上限 retryBackoffMax（`STREAM_BACKOFF_MAX_MS`）。是变量，测试可调到 0。
var retryBackoff = 500 * time.Millisecond

// retryBackoffMax 是退避上限。
var retryBackoffMax = 8 * time.Second

// doRetry 执行一次 HTTP 请求。build 在每次尝试时都会被调用，拿到**全新的**请求：
// 请求体 `io.Reader` 只能用一次，不能跨尝试复用。
//
// 返回值约定与 `http.Client.Do` 相同：拿到响应（哪怕是 4xx / 5xx）时 err 为 nil，
// 平台级错误由调用方按状态码与响应体判定。
func doRetry(ctx context.Context, client *http.Client, build func(context.Context) (*http.Request, error)) (*http.Response, error) {
	if client == nil {
		client = http.DefaultClient
	}
	for attempt := 1; ; attempt++ {
		// **`WroteRequest` 的三种状态要分清**（`net/http/request.go:594` 的 defer 让它在
		// 写出阶段结束时一定会被调用，连接 / TLS 握手失败时则根本走不到写出阶段）：
		//   - 没被调用：连接 / TLS 握手 / DNS 阶段就失败了 → 请求肯定没写出去，可以重发；
		//   - 被调用且 `Err != nil`：写到一半失败 → 对端可能已读到，不重发；
		//   - 被调用且 `Err == nil`：请求已写出 → 更不重发。
		// 所以只记一个 bool 不够（「没回调」和「回调了但带错」会混成同一个值）。
		var wrote atomic.Int32
		trace := &httptrace.ClientTrace{
			WroteRequest: func(info httptrace.WroteRequestInfo) {
				if info.Err == nil {
					wrote.Store(2)
				} else {
					wrote.Store(1)
				}
			},
		}
		req, err := build(httptrace.WithClientTrace(ctx, trace))
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err == nil {
			return resp, nil
		}
		if resp != nil {
			resp.Body.Close()
		}
		if attempt >= retryAttempts || !retryableTransport(err, wrote.Load() == 0, ctx.Err()) {
			return nil, err
		}
		delay := retryBackoff << (attempt - 1)
		// `retryBackoff <= 0` 表示「不等待」（测试会设成 0）；**不能把它当无效值去
		// 顶到上限**——那样测试每轮要睡 8 秒。
		if delay > retryBackoffMax {
			delay = retryBackoffMax
		}
		if delay <= 0 {
			if ctx.Err() != nil {
				return nil, err
			}
			continue
		}
		select {
		case <-ctx.Done():
			return nil, err
		case <-time.After(delay):
		}
	}
}

// retryableTransport 判断这次失败是否「请求肯定还没写出去」，因而可以原样重发。
//
// 五条判据缺一不可：
//  1. **请求还没写出去**（`WroteRequest` 没被调用）：连接 / TLS 握手 / DNS 阶段就
//     失败了。这时重发不可能让平台收到两条消息。**「回调了但带 Err」不算**——
//     那说明写到一半，对端可能已读到。（一旦写出去了，即使失败在等回包阶段也不
//     重试——三家平台都没有幂等键，见文件头。）
//  2. 调用方没有取消：ctx 结束了，重试只会再拖一轮。
//  3. 不是超时：含 `http.Client.Timeout` 触发的超时——再等一个超时没有意义。
//  4. 是 `*url.Error`：`http.Client.Do` 对传输层失败的统一包装。自己构造请求时
//     的错误、或平台级错误都不该走到重试。
//  5. 不是 `ErrAuth`：凭据类错误重试一万次也不会好。
func retryableTransport(err error, notWritten bool, ctxErr error) bool {
	if err == nil || !notWritten || ctxErr != nil {
		return false
	}
	if errors.Is(err, ErrAuth) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return false
	}
	var ue *url.Error
	return errors.As(err, &ue)
}
