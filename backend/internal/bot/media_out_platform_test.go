package bot

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// ---------- QQ ----------

func TestQQSendMediaUploadThenSend(t *testing.T) {
	origToken, origAPI := qqTokenURL, qqAPIBase
	t.Cleanup(func() { qqTokenURL, qqAPIBase = origToken, origAPI })
	qqTokens.Lock()
	qqTokens.cache = map[string]cachedToken{}
	qqTokens.Unlock()
	t.Cleanup(func() {
		qqTokens.Lock()
		qqTokens.cache = map[string]cachedToken{}
		qqTokens.Unlock()
	})

	var uploadBody, msgBody map[string]any
	var authHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/app/getAppAccessToken"):
			_, _ = w.Write([]byte(`{"access_token":"qq-tok","expires_in":"7200"}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/files"):
			authHeader = r.Header.Get("Authorization")
			_ = json.NewDecoder(r.Body).Decode(&uploadBody)
			_, _ = w.Write([]byte(`{"file_info":"fi-1","ttl":3600}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/messages"):
			_ = json.NewDecoder(r.Body).Decode(&msgBody)
			_, _ = w.Write([]byte(`{"id":"msg-1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	qqTokenURL = srv.URL + "/app/getAppAccessToken"
	qqAPIBase = srv.URL

	ma, ok := MediaAdapterFor(PlatformQQ)
	if !ok {
		t.Fatal("QQ 适配器应实现 MediaAdapter")
	}
	data := []byte("PNGDATA")
	id, err := ma.SendMedia(context.Background(), Bot{Platform: PlatformQQ, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "g1", Kind: "group"},
		OutboundMedia{Name: "cat.png", MediaType: "image/png", Data: data}, "inbound-msg-id")
	if err != nil {
		t.Fatalf("QQ SendMedia: %v", err)
	}
	if id != "msg-1" {
		t.Fatalf("id = %q", id)
	}
	if authHeader != "QQBot qq-tok" {
		t.Fatalf("Authorization = %q", authHeader)
	}
	if uploadBody["file_type"].(float64) != 1 || uploadBody["srv_send_msg"] != false {
		t.Fatalf("上传请求 = %v", uploadBody)
	}
	if uploadBody["file_data"] != base64.StdEncoding.EncodeToString(data) {
		t.Fatalf("file_data 应为 base64 原始字节: %v", uploadBody["file_data"])
	}
	if msgBody["msg_type"].(float64) != 7 {
		t.Fatalf("msg_type = %v", msgBody["msg_type"])
	}
	media := msgBody["media"].(map[string]any)
	if media["file_info"] != "fi-1" {
		t.Fatalf("media = %v", media)
	}
	if msgBody["msg_id"] != "inbound-msg-id" || msgBody["msg_seq"] == nil {
		t.Fatalf("应走被动回复（msg_id + msg_seq）: %v", msgBody)
	}
}

// ---------- DingTalk ----------

func TestDingtalkUploadMediaMultipart(t *testing.T) {
	orig := dingtalkMediaUpload
	t.Cleanup(func() { dingtalkMediaUpload = orig })

	var gotPath, gotToken, gotType, gotFilename, gotContentType string
	var gotData []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotToken = r.URL.Query().Get("access_token")
		gotType = r.URL.Query().Get("type")
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f, h, err := r.FormFile("media")
		if err != nil {
			t.Errorf("缺少 media: %v", err)
		} else {
			gotFilename = h.Filename
			gotContentType = h.Header.Get("Content-Type")
			gotData, _ = io.ReadAll(f)
			_ = f.Close()
		}
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok","type":"image","media_id":"mid-1"}`))
	}))
	defer srv.Close()
	dingtalkMediaUpload = srv.URL + "/media/upload"

	id, err := dingtalkUploadMedia(context.Background(), "legacy-tok",
		OutboundMedia{Name: "cat.png", MediaType: "image/png", Data: []byte("PNGDATA")})
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if id != "mid-1" {
		t.Fatalf("media_id = %q", id)
	}
	if gotPath != "/media/upload" || gotToken != "legacy-tok" || gotType != "image" {
		t.Fatalf("请求 = path=%q token=%q type=%q", gotPath, gotToken, gotType)
	}
	if gotFilename != "cat.png" || gotContentType != "image/png" || string(gotData) != "PNGDATA" {
		t.Fatalf("media part = name=%q type=%q data=%q", gotFilename, gotContentType, gotData)
	}
}

func TestDingtalkSendRequestWithImageKey(t *testing.T) {
	b := Bot{Platform: PlatformDingtalk, AppID: "dingAppKey"}
	url, body, err := dingtalkSendRequestWithKey(b,
		SendTarget{ChatID: "cidGroup", Kind: "group"}, "sampleImageMsg", `{"photoURL":"mid-1"}`)
	if err != nil {
		t.Fatal(err)
	}
	if url != dingtalkGroupSend || body["msgKey"] != "sampleImageMsg" || body["openConversationId"] != "cidGroup" {
		t.Fatalf("群聊请求 = %s %v", url, body)
	}
	if !strings.Contains(body["msgParam"].(string), `"photoURL":"mid-1"`) {
		t.Fatalf("msgParam = %v", body["msgParam"])
	}
	url, body, err = dingtalkSendRequestWithKey(b,
		SendTarget{ChatID: "cidSingle", Kind: "single", UserID: "staff-1"}, "sampleImageMsg", `{"photoURL":"mid-1"}`)
	if err != nil {
		t.Fatal(err)
	}
	if url != dingtalkOTOSend || body["msgKey"] != "sampleImageMsg" || body["userIds"].([]string)[0] != "staff-1" {
		t.Fatalf("单聊请求 = %s %v", url, body)
	}
}

func TestDingtalkSendMediaEndToEnd(t *testing.T) {
	origOAuth, origLegacy, origUpload, origGroup := dingtalkOAuth, dingtalkLegacyToken, dingtalkMediaUpload, dingtalkGroupSend
	t.Cleanup(func() {
		dingtalkOAuth, dingtalkLegacyToken, dingtalkMediaUpload, dingtalkGroupSend = origOAuth, origLegacy, origUpload, origGroup
	})
	dingtalkTokens.Lock()
	dingtalkTokens.cache = map[string]cachedToken{}
	dingtalkTokens.Unlock()
	t.Cleanup(func() {
		dingtalkTokens.Lock()
		dingtalkTokens.cache = map[string]cachedToken{}
		dingtalkTokens.Unlock()
	})

	var uploadToken, sendToken, msgKey string
	var msgBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/accessToken":
			_, _ = w.Write([]byte(`{"accessToken":"v1-token","expireIn":7200}`))
		case "/gettoken":
			if r.URL.Query().Get("appkey") != "app" || r.URL.Query().Get("appsecret") != "sec" {
				t.Errorf("gettoken 查询参数 = %v", r.URL.Query())
			}
			_, _ = w.Write([]byte(`{"errcode":0,"access_token":"legacy-token","expires_in":7200}`))
		case "/media/upload":
			uploadToken = r.URL.Query().Get("access_token")
			_, _ = w.Write([]byte(`{"errcode":0,"media_id":"mid-9"}`))
		case "/robot/groupMessages/send":
			sendToken = r.Header.Get("x-acs-dingtalk-access-token")
			if err := json.NewDecoder(r.Body).Decode(&msgBody); err != nil {
				t.Errorf("decode: %v", err)
			}
			_, _ = w.Write([]byte(`{"processQueryKey":"pqk-1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	dingtalkOAuth = srv.URL + "/oauth2/accessToken"
	dingtalkLegacyToken = srv.URL + "/gettoken"
	dingtalkMediaUpload = srv.URL + "/media/upload"
	dingtalkGroupSend = srv.URL + "/robot/groupMessages/send"

	ma, ok := MediaAdapterFor(PlatformDingtalk)
	if !ok {
		t.Fatal("钉钉适配器应实现 MediaAdapter")
	}
	id, err := ma.SendMedia(context.Background(), Bot{Platform: PlatformDingtalk, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "cidGroup", Kind: "group"},
		OutboundMedia{Name: "cat.png", MediaType: "image/png", Data: []byte("PNGDATA")}, "")
	if err != nil {
		t.Fatalf("DingTalk SendMedia: %v", err)
	}
	if id != "pqk-1" {
		t.Fatalf("id = %q", id)
	}
	if uploadToken != "legacy-token" {
		t.Fatalf("上传应使用旧版 access_token，得到 %q", uploadToken)
	}
	if sendToken != "v1-token" {
		t.Fatalf("发送应使用新版 access_token，得到 %q", sendToken)
	}
	msgKey = msgBody["msgKey"].(string)
	if msgKey != "sampleImageMsg" {
		t.Fatalf("msgKey = %q", msgKey)
	}
	param := msgBody["msgParam"].(string)
	if !strings.Contains(param, `"photoURL":"mid-9"`) {
		t.Fatalf("msgParam = %q", param)
	}
}

// ---------- Feishu / Lark ----------

type rtFunc func(*http.Request) (*http.Response, error)

func (f rtFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestLarkSendMediaUploadThenSend(t *testing.T) {
	origHTTP := larkHTTP
	t.Cleanup(func() { larkHTTP = origHTTP })
	larkTokens.Lock()
	larkTokens.cache = map[string]cachedToken{}
	larkTokens.Unlock()
	t.Cleanup(func() {
		larkTokens.Lock()
		larkTokens.cache = map[string]cachedToken{}
		larkTokens.Unlock()
	})

	var (
		tokenAuth  string
		imageType  string
		fileName   string
		fileCT     string
		fileData   []byte
		msgPath    string
		msgType    string
		msgContent string
	)
	larkHTTP = &http.Client{Transport: rtFunc(func(r *http.Request) (*http.Response, error) {
		respond := func(body string) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal"):
			// 真实接口把 token 放在顶层、没有 data 包裹。
			return respond(`{"code":0,"msg":"ok","tenant_access_token":"t-1","expire":7200}`)
		case strings.HasSuffix(r.URL.Path, "/open-apis/im/v1/images"):
			tokenAuth = r.Header.Get("Authorization")
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				t.Errorf("ParseMultipartForm: %v", err)
				return respond(`{"code":400,"msg":"bad form"}`)
			}
			imageType = r.FormValue("image_type")
			f, h, err := r.FormFile("image")
			if err != nil {
				t.Errorf("缺少 image: %v", err)
			} else {
				fileName = h.Filename
				fileCT = h.Header.Get("Content-Type")
				fileData, _ = io.ReadAll(f)
				_ = f.Close()
			}
			return respond(`{"code":0,"msg":"ok","data":{"image_key":"img_k"}}`)
		case strings.Contains(r.URL.Path, "/open-apis/im/v1/messages"):
			msgPath = r.URL.Path
			var body struct {
				MsgType string `json:"msg_type"`
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			msgType = body.MsgType
			msgContent = body.Content
			return respond(`{"code":0,"msg":"ok","data":{"message_id":"om-2"}}`)
		default:
			return &http.Response{StatusCode: 404, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("not found"))}, nil
		}
	})}

	ma, ok := MediaAdapterFor(PlatformLark)
	if !ok {
		t.Fatal("飞书适配器应实现 MediaAdapter")
	}
	id, err := ma.SendMedia(context.Background(), Bot{Platform: PlatformLark, AppID: "cli_app", Secret: "sec"},
		SendTarget{ChatID: "oc_chat", Kind: "group"},
		OutboundMedia{Name: "cat.png", MediaType: "image/png", Data: []byte("PNGDATA")}, "om-1")
	if err != nil {
		t.Fatalf("Lark SendMedia: %v", err)
	}
	if id != "om-2" {
		t.Fatalf("id = %q", id)
	}
	if tokenAuth != "Bearer t-1" {
		t.Fatalf("上传 Authorization = %q", tokenAuth)
	}
	if imageType != "message" || fileName != "cat.png" || fileCT != "image/png" || string(fileData) != "PNGDATA" {
		t.Fatalf("上传表单 = type=%q name=%q ct=%q data=%q", imageType, fileName, fileCT, fileData)
	}
	if msgPath != "/open-apis/im/v1/messages/om-1/reply" || msgType != "image" {
		t.Fatalf("消息路由 = path=%q msg_type=%q", msgPath, msgType)
	}
	if !strings.Contains(msgContent, `"image_key":"img_k"`) {
		t.Fatalf("消息 content = %q", msgContent)
	}
}
