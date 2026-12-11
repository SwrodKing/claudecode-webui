package settings

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 验证模型失败时要把**原始响应体**带回去。
//
// `Detail` 里那份被截到 200 字符、且换行压成了空格：JSON 一旦被截断，前端就解析
// 不出来，只能把一坨转义过的原文原样贴在界面上（用户截图报的就是这个）。
// 界面现在按字段渲染（`lib/apiError`），要的是能 `JSON.parse` 的那一份。
func TestVerifyModelReturnsRawBody(t *testing.T) {
	// 比 200 字符长：正是「Detail 装不下、Raw 装得下」的那条分界线。
	body := `{"code":6004,"msg":"usage exceeds frequency limit, please wait until it resets",` +
		`"requestId":"01a2563721d403dc0a4ded43c843baa8","resetAt":1796788840,` +
		`"padding":"` + strings.Repeat("x", 200) + `"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, body)
	}))
	defer srv.Close()

	p := Provider{ID: "gw", BaseURL: srv.URL, APIKey: "sk-test", Auth: AuthXAPIKey}
	res := VerifyModel(context.Background(), p, "v-model")
	if res.OK {
		t.Fatalf("429 不该判成可用: %+v", res)
	}
	if res.Status != http.StatusTooManyRequests {
		t.Fatalf("status = %d", res.Status)
	}
	if res.Raw != body {
		t.Fatalf("Raw 应与响应体一致（长度 %d vs %d）", len(res.Raw), len(body))
	}
	// `Detail` 仍是给人一眼扫的那份（带截断），两者职责不同。
	if len(res.Detail) >= len(body) {
		t.Fatalf("Detail 不该比 Raw 还长: %d", len(res.Detail))
	}
}

// 401/403 **不带回原文**：provider 的鉴权错误体常常回显密钥的一部分「帮忙排查」，
// 而 `Raw` 要进浏览器状态（再被截图 / 导出 / 复制）。前端解析层同样会清空认证类的
// `raw`，两道一起挡。
func TestVerifyModelAuthFailureDropsRaw(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-SECRET"}}`)
	}))
	defer srv.Close()

	p := Provider{ID: "gw", BaseURL: srv.URL, APIKey: "sk-test", Auth: AuthXAPIKey}
	res := VerifyModel(context.Background(), p, "v-model")
	if res.OK {
		t.Fatalf("401 不该判成可用: %+v", res)
	}
	if res.Status != http.StatusUnauthorized {
		t.Fatalf("status = %d", res.Status)
	}
	if res.Raw != "" {
		t.Fatalf("认证类失败不该带回原文: %q", res.Raw)
	}
}

// 成功时不带原文：没有要看的东西，白白把一次正常响应塞进界面状态。
func TestVerifyModelSuccessOmitsRaw(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		_, _ = io.WriteString(w, `{"id":"msg_1","content":[{"type":"text","text":"ok"}]}`)
	}))
	defer srv.Close()

	p := Provider{ID: "gw", BaseURL: srv.URL, APIKey: "sk-test", Auth: AuthXAPIKey}
	res := VerifyModel(context.Background(), p, "v-model")
	if !res.OK {
		t.Fatalf("200 应判成可用: %+v", res)
	}
	if res.Raw != "" {
		t.Fatalf("成功不该带原文: %q", res.Raw)
	}
}
