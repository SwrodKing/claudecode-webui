// QQ 机器人扫码绑定（q.qq.com 官方 bind-task 协议）。
//
// QQ 的凭据本来就有两条路：去 QQ 开放平台后台抄 AppID / AppSecret 填进来，或者
// **用手机 QQ 扫码**——后者是官方 Agent 接入推荐的路径（bot.qq.com 的文档、
// @tencent-connect/qqbot-connector SDK 走的就是它）。这里用 Go 标准库按协议直连，
// 不引 Node SDK。
//
// 协议（三个接口，全在 q.qq.com）：
//
//	POST /lite/create_bind_task   {key}        → {task_id}        key 是 32 字节随机 AES key（base64）
//	POST /lite/poll_bind_result   {task_id}    → {status, bot_appid, bot_encrypt_secret, user_openid}
//	二维码内容 = https://q.qq.com/qqbot/openclaw/connect.html?task_id=…&source=…&_wv=2
//
// status：0=NONE 1=PENDING 2=COMPLETED 3=EXPIRED。
//
// **密钥是本地生成的 AES-256-GCM 密钥**：create 时把 base64 的 key 交给服务端，
// 服务端用它加密 `bot_encrypt_secret` 回传，只有本进程能解——明文密钥不过网。
// 密文布局（base64 解码后）：IV(12) ‖ ciphertext(N) ‖ AuthTag(16)。
//
// 扫码成功后返回 `appId` / `appSecret`（解出来的 client_secret）/ `userOpenid`
// （扫码人的 openid，可以存进绑定当 UserID）。**凭据写进 bots.json 的 AppID / Secret**，
// 与手工填的那条路完全等价（后续的连接、收发都走 qq.go 那套）。
package bot

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// qqPortalHost 是扫码绑定接口的宿主（测试可以覆盖成 httptest 的地址）。
var qqPortalHost = "https://q.qq.com"

// qqBindPollInterval 是轮询间隔（与官方 SDK 一致：2 秒）。
const qqBindPollInterval = 2 * time.Second

// qqBindTTL 是一个绑定任务的有效期（官方 SDK 允许一直刷新到用户取消；这里给 10 分钟）。
const qqBindTTL = 10 * time.Minute

// qqBindMaxRefreshes 是二维码过期后最多刷新几次（与官方 SDK 一致）。
const qqBindMaxRefreshes = 3

// qqBindStatus 是 poll_bind_result 的 status。
const (
	qqBindNone      = 0
	qqBindPending   = 1
	qqBindCompleted = 2
	qqBindExpired   = 3
)

// qqPortalHTTP 是扫码绑定用的 HTTP 客户端（q.qq.com 是境内站点，不走代理）。
var qqPortalHTTP = &http.Client{Timeout: 10 * time.Second}

// QQBindSession 是一次进行中的扫码绑定。
type QQBindSession struct {
	ID        string
	TaskID    string
	// Key 是本地生成的 AES-256 key（base64），只在本进程内存里——用来解密
	// `bot_encrypt_secret`。
	Key       string
	QrcodeURL string
	StartedAt time.Time
	// Refreshes 是二维码过期后已经刷新过几次。
	Refreshes int
}

// qqBindSessions 是进行中的绑定会话表（进程内、有界、重启即失）。
var qqBindSessions = struct {
	sync.Mutex
	m     map[string]*QQBindSession
	order []string
}{m: map[string]*QQBindSession{}}

const qqBindSessionMax = 16

// QQBindResult 是一次轮询的结果。
type QQBindResult struct {
	// Status 是原始状态：pending / completed / expired。
	Status string
	// Done 表示流程结束（completed 或刷新次数用完）。
	Done bool
	// AppID / AppSecret / UserOpenID 只在 completed 时有值。
	AppID      string
	AppSecret  string
	UserOpenID string
	// QrcodeURL 在 expired 换新任务后更新，前端据此重绘。
	QrcodeURL string
	Message   string
}

// qqPortalPost 向 q.qq.com 发一个 POST JSON 请求。
//
// **必须带 `Accept: application/json`**：不带的话 q.qq.com 会回一个 JS 反爬页面
// （官方 SDK 的注释里写了这一条）。
func qqPortalPost(ctx context.Context, path string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	u := strings.TrimRight(qqPortalHost, "/") + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := doRetry(ctx, qqPortalHTTP, func(context.Context) (*http.Request, error) {
		// 每次尝试都要新的 Reader（请求体只能读一次）。
		r, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json")
		return r, nil
	})
	if err != nil {
		return fmt.Errorf("bot/qq: 扫码绑定请求失败: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/qq: %s（%s）: %s", path, resp.Status, truncate(string(respBody), 200)), resp.StatusCode)
	}
	if err := json.Unmarshal(respBody, out); err != nil {
		return fmt.Errorf("bot/qq: 解析 %s 响应: %w", path, err)
	}
	return nil
}

// qqBindEnvelope 是 q.qq.com 两个接口的通用信封。
type qqBindEnvelope struct {
	Retcode int             `json:"retcode"`
	Msg     string          `json:"msg"`
	Data    json.RawMessage `json:"data"`
}

// StartQQBind 发起一次扫码绑定，返回会话 id 与二维码内容（一个 URL）。
func StartQQBind(ctx context.Context) (sessionID, qrcodeURL string, err error) {
	// 本地生成 32 字节 AES key（base64）——服务端用它加密 client_secret。
	keyBytes := make([]byte, 32)
	if _, err := rand.Read(keyBytes); err != nil {
		return "", "", err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)

	var env qqBindEnvelope
	if err := qqPortalPost(ctx, "/lite/create_bind_task", map[string]any{"key": key}, &env); err != nil {
		return "", "", err
	}
	if env.Retcode != 0 {
		return "", "", fmt.Errorf("bot/qq: create_bind_task 失败: %s", firstNonEmpty(env.Msg, "平台返回错误"))
	}
	var data struct {
		TaskID string `json:"task_id"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil || data.TaskID == "" {
		return "", "", errors.New("bot/qq: create_bind_task 没有返回 task_id")
	}

	id := randomID()
	now := time.Now()

	qqBindSessions.Lock()
	for k, v := range qqBindSessions.m {
		if now.Sub(v.StartedAt) > qqBindTTL {
			delete(qqBindSessions.m, k)
		}
	}
	qr := qqConnectURL(data.TaskID, "")
	qqBindSessions.m[id] = &QQBindSession{
		ID:        id,
		TaskID:    data.TaskID,
		Key:       key,
		QrcodeURL: qr,
		StartedAt: now,
	}
	qqBindSessions.order = append(qqBindSessions.order, id)
	for len(qqBindSessions.order) > qqBindSessionMax {
		old := qqBindSessions.order[0]
		qqBindSessions.order = qqBindSessions.order[1:]
		delete(qqBindSessions.m, old)
	}
	qqBindSessions.Unlock()
	return id, qr, nil
}

// qqConnectURL 拼二维码里要装的那个链接（与官方 SDK 的 buildConnectUrl 一致）。
func qqConnectURL(taskID, source string) string {
	return "https://q.qq.com/qqbot/openclaw/connect.html?task_id=" +
		url.QueryEscape(taskID) + "&source=" + url.QueryEscape(source) + "&_wv=2"
}

// PollQQBind 轮询一次扫码结果。
//
// completed 时会用本地那份 key 解开 `bot_encrypt_secret`（AES-256-GCM），拿到
// 明文的 client_secret。expired 时自动换一个新任务（最多 3 次）。
func PollQQBind(ctx context.Context, sessionID string) (QQBindResult, error) {
	qqBindSessions.Lock()
	s := qqBindSessions.m[sessionID]
	qqBindSessions.Unlock()
	if s == nil {
		return QQBindResult{}, errors.New("bot/qq: 绑定会话不存在或已过期，请重新发起")
	}
	if time.Since(s.StartedAt) > qqBindTTL {
		qqBindSessions.Lock()
		delete(qqBindSessions.m, sessionID)
		qqBindSessions.Unlock()
		return QQBindResult{Status: "expired", Done: true, Message: "二维码已过期，请重新发起"}, nil
	}

	var env qqBindEnvelope
	if err := qqPortalPost(ctx, "/lite/poll_bind_result", map[string]any{"task_id": s.TaskID}, &env); err != nil {
		return QQBindResult{}, err
	}
	if env.Retcode != 0 {
		return QQBindResult{}, fmt.Errorf("bot/qq: poll_bind_result 失败: %s", firstNonEmpty(env.Msg, "平台返回错误"))
	}
	var data struct {
		Status           int    `json:"status"`
		BotAppID         string `json:"bot_appid"`
		BotEncryptSecret string `json:"bot_encrypt_secret"`
		UserOpenID       string `json:"user_openid"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil {
		return QQBindResult{}, fmt.Errorf("bot/qq: 解析 poll_bind_result 数据: %w", err)
	}

	switch data.Status {
	case qqBindCompleted:
		secret, err := qqDecryptBindSecret(data.BotEncryptSecret, s.Key)
		if err != nil {
			return QQBindResult{}, fmt.Errorf("bot/qq: 解密 client_secret 失败: %w", err)
		}
		qqBindSessions.Lock()
		delete(qqBindSessions.m, sessionID)
		qqBindSessions.Unlock()
		return QQBindResult{
			Status:     "completed",
			Done:       true,
			AppID:      data.BotAppID,
			AppSecret:  secret,
			UserOpenID: data.UserOpenID,
			Message:    "绑定成功",
		}, nil
	case qqBindExpired:
		// 二维码过期：换一个新任务（最多 3 次）。
		if s.Refreshes >= qqBindMaxRefreshes {
			qqBindSessions.Lock()
			delete(qqBindSessions.m, sessionID)
			qqBindSessions.Unlock()
			return QQBindResult{Status: "expired", Done: true, Message: "二维码多次失效，请重新发起绑定"}, nil
		}
		keyBytes := make([]byte, 32)
		if _, err := rand.Read(keyBytes); err != nil {
			return QQBindResult{}, err
		}
		key := base64.StdEncoding.EncodeToString(keyBytes)
		var createEnv qqBindEnvelope
		if err := qqPortalPost(ctx, "/lite/create_bind_task", map[string]any{"key": key}, &createEnv); err != nil {
			return QQBindResult{}, err
		}
		var created struct {
			TaskID string `json:"task_id"`
		}
		if err := json.Unmarshal(createEnv.Data, &created); err != nil || created.TaskID == "" {
			return QQBindResult{Status: "expired", Done: true, Message: "二维码已过期，请重新发起绑定"}, nil
		}
		qr := qqConnectURL(created.TaskID, "")
		qqBindSessions.Lock()
		s.TaskID = created.TaskID
		s.Key = key
		s.QrcodeURL = qr
		s.Refreshes++
		s.StartedAt = time.Now()
		qqBindSessions.Unlock()
		return QQBindResult{Status: "expired", QrcodeURL: qr, Message: "二维码已过期，已刷新，请重新扫描"}, nil
	}
	return QQBindResult{Status: "pending", Message: "等待扫码"}, nil
}

// QQBindQRCode 返回某个绑定会话当前的二维码链接（过期刷新后要用）。
func QQBindQRCode(sessionID string) string {
	qqBindSessions.Lock()
	defer qqBindSessions.Unlock()
	if s := qqBindSessions.m[sessionID]; s != nil {
		return s.QrcodeURL
	}
	return ""
}

// qqDecryptBindSecret 用本地生成的 AES-256 key 解开 `bot_encrypt_secret`。
//
// 密文布局（base64 解码后）：IV(12) ‖ ciphertext(N) ‖ AuthTag(16)。
// 这是官方 SDK 的布局（Node 的 `createDecipheriv` 从尾部切 16 字节 tag、头部
// 12 字节 IV，中间是密文），Go 的 `cipher.NewGCM` 要的是 ciphertext‖tag 拼在一起。
func qqDecryptBindSecret(encryptedBase64, keyBase64 string) (string, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(keyBase64))
	if err != nil {
		return "", fmt.Errorf("key 不是合法 base64: %w", err)
	}
	if len(key) != 32 {
		return "", fmt.Errorf("key 长度 %d，应为 32 字节（AES-256）", len(key))
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encryptedBase64))
	if err != nil {
		return "", fmt.Errorf("密文不是合法 base64: %w", err)
	}
	if len(raw) < 12+16 {
		return "", fmt.Errorf("密文太短（%d 字节）", len(raw))
	}
	iv := raw[:12]
	cipherWithTag := raw[12:]
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	plain, err := gcm.Open(nil, iv, cipherWithTag, nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}
