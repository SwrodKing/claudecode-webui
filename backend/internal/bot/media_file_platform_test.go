package bot

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDingtalkSendMediaFile(t *testing.T) {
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

	var uploadType, uploadName, msgKey string
	var msgBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/accessToken":
			_, _ = w.Write([]byte(`{"accessToken":"v1-token","expireIn":7200}`))
		case "/gettoken":
			_, _ = w.Write([]byte(`{"errcode":0,"access_token":"legacy-token","expires_in":7200}`))
		case "/media/upload":
			uploadType = r.URL.Query().Get("type")
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				t.Errorf("ParseMultipartForm: %v", err)
			}
			f, h, err := r.FormFile("media")
			if err != nil {
				t.Errorf("缺少 media: %v", err)
			} else {
				uploadName = h.Filename
				_, _ = io.Copy(io.Discard, f)
				_ = f.Close()
			}
			_, _ = w.Write([]byte(`{"errcode":0,"media_id":"mid-file"}`))
		case "/robot/groupMessages/send":
			_ = json.NewDecoder(r.Body).Decode(&msgBody)
			_, _ = w.Write([]byte(`{"processQueryKey":"pqk-file"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	dingtalkOAuth = srv.URL + "/oauth2/accessToken"
	dingtalkLegacyToken = srv.URL + "/gettoken"
	dingtalkMediaUpload = srv.URL + "/media/upload"
	dingtalkGroupSend = srv.URL + "/robot/groupMessages/send"

	id, err := (dingtalkAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformDingtalk, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "cidGroup", Kind: "group"},
		OutboundMedia{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF-1.4"), Kind: OutboundMediaKindFile}, "")
	if err != nil || id != "pqk-file" {
		t.Fatalf("SendMedia = %q %v", id, err)
	}
	if uploadType != "file" || uploadName != "报告.pdf" {
		t.Fatalf("上传 = type %q name %q", uploadType, uploadName)
	}
	msgKey, _ = msgBody["msgKey"].(string)
	if msgKey != "sampleFile" {
		t.Fatalf("msgKey = %q", msgKey)
	}
	param, _ := msgBody["msgParam"].(string)
	for _, want := range []string{`"mediaId":"mid-file"`, `"fileName":"报告.pdf"`, `"fileType":"pdf"`} {
		if !strings.Contains(param, want) {
			t.Fatalf("msgParam 缺 %s: %s", want, param)
		}
	}
}

func TestLarkSendMediaFile(t *testing.T) {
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
		formType, formName, fileName string
		fileData                     []byte
		msgType, msgContent          string
	)
	respond := func(body string) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	}
	larkHTTP = &http.Client{Transport: rtFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal"):
			return respond(`{"code":0,"tenant_access_token":"t-1","expire":7200}`)
		case strings.HasSuffix(r.URL.Path, "/open-apis/im/v1/files"):
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				t.Errorf("ParseMultipartForm: %v", err)
				return respond(`{"code":400,"msg":"bad form"}`)
			}
			formType = r.FormValue("file_type")
			formName = r.FormValue("file_name")
			f, h, err := r.FormFile("file")
			if err != nil {
				t.Errorf("缺少 file: %v", err)
			} else {
				fileName = h.Filename
				fileData, _ = io.ReadAll(f)
				_ = f.Close()
			}
			return respond(`{"code":0,"msg":"ok","data":{"file_key":"fk-1"}}`)
		case strings.Contains(r.URL.Path, "/open-apis/im/v1/messages"):
			var body struct {
				MsgType string `json:"msg_type"`
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			msgType, msgContent = body.MsgType, body.Content
			return respond(`{"code":0,"msg":"ok","data":{"message_id":"om-file"}}`)
		default:
			return &http.Response{StatusCode: 404, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("not found"))}, nil
		}
	})}

	id, err := (larkAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformLark, AppID: "cli_app", Secret: "sec"},
		SendTarget{ChatID: "oc_chat", Kind: "group"},
		OutboundMedia{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF-1.4"), Kind: OutboundMediaKindFile}, "om-1")
	if err != nil || id != "om-file" {
		t.Fatalf("SendMedia = %q %v", id, err)
	}
	if formType != "stream" || formName != "报告.pdf" || fileName != "报告.pdf" || string(fileData) != "%PDF-1.4" {
		t.Fatalf("上传表单 = type=%q name=%q filename=%q data=%q", formType, formName, fileName, fileData)
	}
	if msgType != "file" || !strings.Contains(msgContent, `"file_key":"fk-1"`) {
		t.Fatalf("消息 = type=%q content=%q", msgType, msgContent)
	}
}

func TestQQSendMediaSmallFileIncludesFileName(t *testing.T) {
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
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/app/getAppAccessToken"):
			_, _ = w.Write([]byte(`{"access_token":"tok","expires_in":"7200"}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/files"):
			_ = json.NewDecoder(r.Body).Decode(&uploadBody)
			_, _ = w.Write([]byte(`{"file_info":"fi-file","ttl":3600}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/messages"):
			_ = json.NewDecoder(r.Body).Decode(&msgBody)
			_, _ = w.Write([]byte(`{"id":"msg-file"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	qqTokenURL = srv.URL + "/app/getAppAccessToken"
	qqAPIBase = srv.URL

	id, err := (qqAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformQQ, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "g1", Kind: "group"},
		OutboundMedia{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF"), Kind: OutboundMediaKindFile}, "in")
	if err != nil || id != "msg-file" {
		t.Fatalf("SendMedia = %q %v", id, err)
	}
	if uploadBody["file_type"].(float64) != 4 || uploadBody["file_name"] != "报告.pdf" || uploadBody["file_data"] == nil {
		t.Fatalf("直传请求 = %v", uploadBody)
	}
	if msgBody["msg_type"].(float64) != 7 {
		t.Fatalf("消息 = %v", msgBody)
	}
}

func TestQQSendMediaChunkedUpload(t *testing.T) {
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

	data := bytes.Repeat([]byte("A"), qqDirectUploadMaxBytes+123)
	const block = 3 << 20
	partSizes := []int{block, len(data) - block}
	var (
		srvURL           string
		prepareCalled    bool
		putSizes         []int
		finishIndices    []float64
		mergedUploadID   string
		mergedName       string
		messageSent      bool
		prepareFileType  float64
		prepareMD5       string
		prepareMD5Prefix string
		prepareSize      string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/app/getAppAccessToken"):
			_, _ = w.Write([]byte(`{"access_token":"tok","expires_in":"7200"}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/upload_prepare"):
			prepareCalled = true
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			prepareFileType, _ = body["file_type"].(float64)
			prepareMD5, _ = body["md5"].(string)
			prepareMD5Prefix, _ = body["md5_10m"].(string)
			prepareSize, _ = body["file_size"].(string)
			resp := map[string]any{
				"upload_id":  "up-1",
				"block_size": fmt.Sprintf("%d", block),
				"parts": []map[string]any{
					{"index": 0, "presigned_url": srvURL + "/put/0", "block_size": fmt.Sprintf("%d", partSizes[0])},
					{"index": 1, "presigned_url": srvURL + "/put/1", "block_size": fmt.Sprintf("%d", partSizes[1])},
				},
			}
			_ = json.NewEncoder(w).Encode(resp)
		case strings.HasPrefix(r.URL.Path, "/put/"):
			raw, _ := io.ReadAll(r.Body)
			putSizes = append(putSizes, len(raw))
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/upload_part_finish"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			finishIndices = append(finishIndices, body["part_index"].(float64))
			_, _ = w.Write([]byte(`{}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/files"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mergedUploadID, _ = body["upload_id"].(string)
			mergedName, _ = body["file_name"].(string)
			_, _ = w.Write([]byte(`{"file_info":"fi-chunked","ttl":3600}`))
		case strings.HasSuffix(r.URL.Path, "/v2/groups/g1/messages"):
			messageSent = true
			_, _ = w.Write([]byte(`{"id":"msg-chunked"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	srvURL = srv.URL
	defer srv.Close()
	qqTokenURL = srv.URL + "/app/getAppAccessToken"
	qqAPIBase = srv.URL

	id, err := (qqAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformQQ, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "g1", Kind: "group"},
		OutboundMedia{Name: "大文件.zip", MediaType: "application/zip", Data: data, Kind: OutboundMediaKindFile}, "in")
	if err != nil || id != "msg-chunked" {
		t.Fatalf("SendMedia = %q %v", id, err)
	}
	if !prepareCalled || prepareFileType != 4 || prepareSize != fmt.Sprintf("%d", len(data)) ||
		len(prepareMD5) != 32 || len(prepareMD5Prefix) != 32 {
		t.Fatalf("prepare = called=%v type=%v size=%q md5=%q md5_10m=%q", prepareCalled, prepareFileType, prepareSize, prepareMD5, prepareMD5Prefix)
	}
	if len(putSizes) != 2 || putSizes[0] != partSizes[0] || putSizes[1] != partSizes[1] {
		t.Fatalf("分片 PUT 大小 = %v", putSizes)
	}
	if len(finishIndices) != 2 || finishIndices[0] != 0 || finishIndices[1] != 1 {
		t.Fatalf("upload_part_finish = %v", finishIndices)
	}
	if mergedUploadID != "up-1" || mergedName != "大文件.zip" || !messageSent {
		t.Fatalf("合并/发送 = uploadID=%q name=%q message=%v", mergedUploadID, mergedName, messageSent)
	}
}

func TestWeixinSendMediaFile(t *testing.T) {
	origBase, origCDN := ilinkBaseURL, ilinkCDNURL
	defer func() { ilinkBaseURL, ilinkCDNURL = origBase, origCDN }()
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("x-encrypted-param", "dl-file")
		w.WriteHeader(http.StatusOK)
	}))
	defer cdn.Close()
	ilinkCDNURL = cdn.URL

	var uploadReq, sendReq map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/getuploadurl"):
			_ = json.Unmarshal(raw, &uploadReq)
			_, _ = w.Write([]byte(`{"ret":0,"upload_param":"up-file"}`))
		case strings.HasSuffix(r.URL.Path, "/sendmessage"):
			_ = json.Unmarshal(raw, &sendReq)
			_, _ = w.Write([]byte(`{"ret":0,"message_id":"m-file"}`))
		}
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	if _, err := (ilinkAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformWeixin, Secret: "tok"},
		SendTarget{ChatID: "u@im.wechat", Kind: "single"},
		OutboundMedia{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF"), Kind: OutboundMediaKindFile}, "ctx-1"); err != nil {
		t.Fatalf("SendMedia: %v", err)
	}
	if uploadReq["media_type"].(float64) != 3 {
		t.Fatalf("文件 media_type 应为 3: %v", uploadReq["media_type"])
	}
	item := sendReq["msg"].(map[string]any)["item_list"].([]any)[0].(map[string]any)
	if item["type"].(float64) != 4 {
		t.Fatalf("文件 item type 应为 4: %v", item["type"])
	}
	fileItem := item["file_item"].(map[string]any)
	if fileItem["file_name"] != "报告.pdf" || fileItem["len"] != "4" {
		t.Fatalf("file_item = %v", fileItem)
	}
}

func TestTelegramSendMediaDocumentFile(t *testing.T) {
	var gotPath, gotName, gotCT string
	var gotData []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
		} else {
			f, h, err := r.FormFile("document")
			if err != nil {
				t.Errorf("缺少 document: %v", err)
			} else {
				gotName = h.Filename
				gotCT = h.Header.Get("Content-Type")
				gotData, _ = io.ReadAll(f)
				_ = f.Close()
			}
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":77}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	id, err := (telegramAdapter{}).SendMedia(context.Background(),
		Bot{Platform: PlatformTelegram, AppID: "123", Secret: "tok"},
		SendTarget{ChatID: "42", Kind: "single"},
		OutboundMedia{Name: "报告.pdf", MediaType: "application/pdf", Data: []byte("%PDF-1.4"), Kind: OutboundMediaKindFile}, "")
	if err != nil || id != "77" {
		t.Fatalf("SendMedia = %q %v", id, err)
	}
	if !strings.HasSuffix(gotPath, "/sendDocument") || gotName != "报告.pdf" ||
		gotCT != "application/pdf" || string(gotData) != "%PDF-1.4" {
		t.Fatalf("sendDocument = path=%q name=%q ct=%q data=%q", gotPath, gotName, gotCT, gotData)
	}
}
