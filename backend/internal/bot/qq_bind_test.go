package bot

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 加密 helper（测试里模拟服务端：用 key 加密 client_secret 回传）。
func encryptForTest(t *testing.T, plain, keyBase64 string) string {
	t.Helper()
	key, err := base64.StdEncoding.DecodeString(keyBase64)
	if err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		t.Fatal(err)
	}
	ct := gcm.Seal(nil, iv, []byte(plain), nil)
	raw := append(iv, ct...)
	return base64.StdEncoding.EncodeToString(raw)
}

// 扫码绑定：create → poll(pending) → poll(completed)，client_secret 要能被解开。
func TestQQBindFlow(t *testing.T) {
	orig := qqPortalHost
	defer func() { qqPortalHost = orig }()

	var keySeen string
	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// **必须带 Accept: application/json**（不带会回反爬页面）。
		if r.Header.Get("Accept") != "application/json" {
			_, _ = w.Write([]byte("<html>challenge</html>"))
			return
		}
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/lite/create_bind_task":
			var req struct {
				Key string `json:"key"`
			}
			_ = json.Unmarshal(body, &req)
			keySeen = req.Key
			_, _ = w.Write([]byte(`{"retcode":0,"msg":"success","data":{"task_id":"task-1"}}`))
		case "/lite/poll_bind_result":
			if polls.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"retcode":0,"msg":"success","data":{"status":1,"bot_appid":"0","bot_encrypt_secret":"","user_openid":""}}`))
				return
			}
			// 用 create 时拿到的 key 加密 client_secret。
			enc := encryptForTest(t, "the-client-secret", keySeen)
			resp, _ := json.Marshal(map[string]any{
				"retcode": 0, "msg": "success",
				"data": map[string]any{
					"status": 2, "bot_appid": "102999", "bot_encrypt_secret": enc, "user_openid": "user-openid-1",
				},
			})
			_, _ = w.Write(resp)
		}
	}))
	defer srv.Close()
	qqPortalHost = srv.URL

	id, qr, err := StartQQBind(context.Background())
	if err != nil || id == "" || !strings.Contains(qr, "task_id=task-1") {
		t.Fatalf("start: id=%q qr=%q err=%v", id, qr, err)
	}
	if !strings.Contains(qr, "q.qq.com/qqbot/openclaw/connect.html") {
		t.Fatalf("二维码链接形状不对: %q", qr)
	}
	if len(keySeen) != 44 { // base64(32 bytes)
		t.Fatalf("key 应是 base64 的 32 字节: %q (len=%d)", keySeen, len(keySeen))
	}

	res, err := PollQQBind(context.Background(), id)
	if err != nil || res.Status != "pending" || res.Done {
		t.Fatalf("第一次 poll = %+v err=%v", res, err)
	}
	res, err = PollQQBind(context.Background(), id)
	if err != nil || res.Status != "completed" || !res.Done {
		t.Fatalf("第二次 poll = %+v err=%v", res, err)
	}
	if res.AppID != "102999" || res.AppSecret != "the-client-secret" || res.UserOpenID != "user-openid-1" {
		t.Fatalf("绑定结果 = %+v", res)
	}
	// 会话用掉就没了。
	if _, err := PollQQBind(context.Background(), id); err == nil {
		t.Fatal("completed 之后会话应被清掉")
	}
}

// 二维码过期时自动换一个新任务，并把新链接记下来。
func TestQQBindExpiredRefreshes(t *testing.T) {
	orig := qqPortalHost
	defer func() { qqPortalHost = orig }()
	var tasks atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/lite/create_bind_task":
			n := tasks.Add(1)
			resp, _ := json.Marshal(map[string]any{
				"retcode": 0, "msg": "success",
				"data": map[string]any{"task_id": "task-" + string(rune('0'+n))},
			})
			_, _ = w.Write(resp)
		case "/lite/poll_bind_result":
			_, _ = w.Write([]byte(`{"retcode":0,"msg":"success","data":{"status":3}}`))
		}
	}))
	defer srv.Close()
	qqPortalHost = srv.URL

	id, _, err := StartQQBind(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	res, err := PollQQBind(context.Background(), id)
	if err != nil || res.Status != "expired" || res.Done {
		t.Fatalf("expired 应换新任务而不是结束: %+v err=%v", res, err)
	}
	if tasks.Load() != 2 {
		t.Fatalf("应重新 create 了一次任务: %d", tasks.Load())
	}
	if qr := QQBindQRCode(id); !strings.Contains(qr, "task_id=task-2") {
		t.Fatalf("新链接没记下来: %q", qr)
	}
	// 再过期 3 次之后应该放弃（Done）。
	for i := 0; i < 3; i++ {
		res, err = PollQQBind(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
	}
	if !res.Done {
		t.Fatalf("刷新次数用完后应结束: %+v", res)
	}
}

// 解密失败（密文/密钥不匹配）要报错，不能把垃圾当 client_secret 存进去。
func TestQQDecryptBindSecretRejectsBadInput(t *testing.T) {
	key := base64.StdEncoding.EncodeToString(make([]byte, 32))
	if _, err := qqDecryptBindSecret("not-base64!!", key); err == nil {
		t.Fatal("坏 base64 应报错")
	}
	if _, err := qqDecryptBindSecret(base64.StdEncoding.EncodeToString([]byte("short")), key); err == nil {
		t.Fatal("太短的密文应报错")
	}
	// 密钥不对（换一把）→ GCM 认证失败。
	enc := encryptForTest(t, "secret", key)
	otherKey := base64.StdEncoding.EncodeToString([]byte("01234567890123456789012345678901"))
	if _, err := qqDecryptBindSecret(enc, otherKey); err == nil {
		t.Fatal("密钥不匹配应报错")
	}
}

// retcode 非 0 要报错（平台拒绝）。
func TestQQBindPlatformError(t *testing.T) {
	orig := qqPortalHost
	defer func() { qqPortalHost = orig }()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"retcode":1001,"msg":"拒绝"}`))
	}))
	defer srv.Close()
	qqPortalHost = srv.URL
	if _, _, err := StartQQBind(context.Background()); err == nil || !strings.Contains(err.Error(), "拒绝") {
		t.Fatalf("平台报错应原样带出: %v", err)
	}
}

// 扫码拿到的凭据写回 QQ 机器人；平台对不上要拒绝（不能把 QQ 凭据写进微信机器人）。
func TestQQSetCredentials(t *testing.T) {
	s, _ := Open(t.TempDir() + "/bots.json")
	if _, err := s.Add(Bot{ID: "q1", Platform: PlatformQQ, Label: "QQ", AppID: "102", Secret: "old"}); err != nil {
		t.Fatal(err)
	}
	got, err := s.SetQQCredentials("q1", "102999", "new-secret")
	if err != nil {
		t.Fatalf("写回凭据: %v", err)
	}
	if got.AppID != "102999" || got.Secret != "new-secret" {
		t.Fatalf("凭据没写进去: %+v", got)
	}
	// 微信机器人不能写 QQ 的扫码凭据。
	if _, err := s.Add(Bot{ID: "w1", Platform: PlatformWeixin, Label: "微信"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetQQCredentials("w1", "102999", "new-secret"); err == nil {
		t.Fatal("平台不匹配应拒绝")
	}
	// 同一个 AppID 不能绑两条 QQ 机器人。
	if _, err := s.Add(Bot{ID: "q2", Platform: PlatformQQ, Label: "QQ2", AppID: "102", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetQQCredentials("q2", "102999", "x"); err == nil {
		t.Fatal("重复 AppID 应拒绝")
	}
	_ = time.Now()
}
