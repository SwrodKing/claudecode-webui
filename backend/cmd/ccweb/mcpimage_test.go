package main

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/usagestat"
)

// 1×1 PNG 的最短字节（只要能被嗅探成 image/png 就够，不需要真解出像素）。
var tinyPNG = []byte{
	0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n',
	0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
}

func TestImageHandshakeAndToolList(t *testing.T) {
	resp, ok := handleImageRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !ok {
		t.Fatal("initialize 必须有回包")
	}
	res, _ := resp.Result.(map[string]any)
	info, _ := res["serverInfo"].(map[string]any)
	if info["name"] != "ccweb-image" {
		t.Fatalf("serverInfo = %v", info)
	}
	if s, _ := res["instructions"].(string); s != imageInstructions {
		t.Fatalf("instructions = %q", s)
	}
	resp, _ = handleImageRPC(rpcRequest{ID: json.RawMessage(`2`), Method: "tools/list"})
	list, _ := resp.Result.(map[string]any)
	tools, _ := list["tools"].([]map[string]any)
	if len(tools) != 2 || tools[0]["name"] != toolGenerateImage || tools[1]["name"] != toolEditImage {
		t.Fatalf("工具列表 = %v", tools)
	}
}

func TestImageToolUnconfigured(t *testing.T) {
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": "http://127.0.0.1:1", "models": []string{"raccoon-image"}}},
	})
	res := callImage(t, toolGenerateImage, map[string]any{"prompt": "一只猫"})
	if !res.IsError || !strings.Contains(imageText(res), "未配置") {
		t.Fatalf("未配置生图模型应给出提示: %+v", res)
	}
}

func TestImageGenerateFromB64JSON(t *testing.T) {
	var gotPath, gotAuth, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/anthropic/v1/images/generations" || r.URL.Path == "/anthropic/images/generations" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path != "/v1/images/generations" {
			t.Errorf("path = %q", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		var body struct {
			Model  string `json:"model"`
			Prompt string `json:"prompt"`
			Size   string `json:"size"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		b, _ := json.Marshal(body)
		gotBody = string(b)
		_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + base64.StdEncoding.EncodeToString(tinyPNG) + `"}]}`))
	}))
	defer srv.Close()

	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{
			"id": "gw", "name": "网关", "base_url": srv.URL + "/anthropic",
			"api_key": "sk-image", "auth": "bearer", "models": []string{"raccoon-image"},
		}},
		"image_gen": map[string]any{"provider": "gw", "model": "raccoon-image"},
	})
	ws := t.TempDir()
	t.Setenv("CCWEB_SESSION_CWD", ws)

	res := callImage(t, toolGenerateImage, map[string]any{
		"prompt": "一只微笑的猫", "size": "1024x1024", "output_path": "out/cat.png",
	})
	if res.IsError {
		t.Fatalf("生成失败: %s", imageText(res))
	}
	if gotPath != "/v1/images/generations" || gotAuth != "Bearer sk-image" {
		t.Fatalf("请求落点不对: path=%q auth=%q", gotPath, gotAuth)
	}
	if !strings.Contains(gotBody, `"model":"raccoon-image"`) || !strings.Contains(gotBody, `"prompt":"一只微笑的猫"`) || !strings.Contains(gotBody, `"size":"1024x1024"`) {
		t.Fatalf("请求体 = %s", gotBody)
	}
	if len(res.Content) < 2 {
		t.Fatalf("应返回图片块 + 文本: %+v", res.Content)
	}
	if res.Content[0]["type"] != "image" || res.Content[0]["mimeType"] != "image/png" {
		t.Fatalf("第一块应是 image/png: %+v", res.Content[0])
	}
	if res.Content[0]["data"] != base64.StdEncoding.EncodeToString(tinyPNG) {
		t.Fatal("图片字节不一致")
	}
	saved := filepath.Join(ws, "out", "cat.png")
	got, err := os.ReadFile(saved)
	if err != nil || string(got) != string(tinyPNG) {
		t.Fatalf("文件未落盘到 %s: %v", saved, err)
	}
	if text := imageText(res); !strings.Contains(text, saved) || !strings.Contains(text, "raccoon-image") {
		t.Fatalf("文本应包含路径与模型: %s", text)
	}
	if text := imageText(res); !strings.Contains(text, "工作区相对路径：out/cat.png") || !strings.Contains(text, "![图片描述](out/cat.png)") {
		t.Fatalf("文本应给出工作区相对路径与 Markdown 内嵌写法: %s", text)
	}
}

func TestImageGenerateFromURLAndAuthSwitch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/images/generations":
			// 配置的是 x-api-key，但上游只认 Bearer：应换头重试一次。
			if r.Header.Get("Authorization") != "Bearer key-ok" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"bad auth"}}`))
				return
			}
			imgURL := "http://" + r.Host + "/files/a.png"
			b, _ := json.Marshal(map[string]any{"data": []map[string]any{{"url": imgURL}}})
			_, _ = w.Write(b)
		case "/files/a.png":
			_, _ = w.Write(tinyPNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{
			"id": "gw", "base_url": srv.URL, "api_key": "key-ok", "auth": "x-api-key",
			"models": []string{"raccoon-image"},
		}},
		"image_gen": map[string]any{"provider": "gw", "model": "raccoon-image"},
	})
	ws := t.TempDir()
	t.Setenv("CCWEB_SESSION_CWD", ws)

	res := callImage(t, toolGenerateImage, map[string]any{"prompt": "图"})
	if res.IsError {
		t.Fatalf("生成失败: %s", imageText(res))
	}
	entries, err := os.ReadDir(filepath.Join(ws, "generated-images"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("默认输出目录应有 1 张图: %v %v", entries, err)
	}
	if !strings.HasSuffix(entries[0].Name(), ".png") {
		t.Fatalf("文件扩展名 = %s", entries[0].Name())
	}
}

func TestImageToolRejectsOutputPathEscape(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/images/generations") {
			_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + base64.StdEncoding.EncodeToString(tinyPNG) + `"}]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": srv.URL, "models": []string{"img"}}},
		"image_gen": map[string]any{"provider": "gw", "model": "img"},
	})
	ws := t.TempDir()
	t.Setenv("CCWEB_SESSION_CWD", ws)
	res := callImage(t, toolGenerateImage, map[string]any{"prompt": "x", "output_path": "../outside.png"})
	if !res.IsError || !strings.Contains(imageText(res), "工作区内") {
		t.Fatalf("越界路径应被拒绝: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(ws), "outside.png")); err == nil {
		t.Fatal("不应写到工作区外")
	}
}

func TestImageToolSurfacesUpstreamError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/images/generations") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"不支持的尺寸"}}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": srv.URL, "models": []string{"img"}}},
		"image_gen": map[string]any{"provider": "gw", "model": "img"},
	})
	t.Setenv("CCWEB_SESSION_CWD", t.TempDir())
	res := callImage(t, toolGenerateImage, map[string]any{"prompt": "x", "size": "999x999"})
	if !res.IsError || !strings.Contains(imageText(res), "HTTP 400") || !strings.Contains(imageText(res), "不支持的尺寸") {
		t.Fatalf("应透出上游错误: %+v", res)
	}
}

func TestImageEditMultipart(t *testing.T) {
	var gotPrompt, gotModel, gotSize string
	var gotImage, gotMask []byte
	var gotImageType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/edits" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gotPrompt = r.FormValue("prompt")
		gotModel = r.FormValue("model")
		gotSize = r.FormValue("size")
		f, h, err := r.FormFile("image")
		if err != nil {
			t.Errorf("缺少 image: %v", err)
		} else {
			gotImageType = h.Header.Get("Content-Type")
			gotImage, _ = io.ReadAll(f)
			_ = f.Close()
		}
		m, _, err := r.FormFile("mask")
		if err != nil {
			t.Errorf("缺少 mask: %v", err)
		} else {
			gotMask, _ = io.ReadAll(m)
			_ = m.Close()
		}
		_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + base64.StdEncoding.EncodeToString(tinyPNG) + `"}]}`))
	}))
	defer srv.Close()

	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": srv.URL, "models": []string{"raccoon-image"}}},
		"image_gen": map[string]any{"provider": "gw", "model": "raccoon-image"},
	})
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "cat.png"), tinyPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "mask.png"), tinyPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CCWEB_SESSION_CWD", ws)

	res := callImage(t, toolEditImage, map[string]any{
		"prompt": "把背景换成蓝色", "image_path": "cat.png", "mask_path": "mask.png",
		"size": "1024x1024", "output_path": "out/edited.png",
	})
	if res.IsError {
		t.Fatalf("改图失败: %s", imageText(res))
	}
	if gotPrompt != "把背景换成蓝色" || gotModel != "raccoon-image" || gotSize != "1024x1024" {
		t.Fatalf("表单字段不对: prompt=%q model=%q size=%q", gotPrompt, gotModel, gotSize)
	}
	if string(gotImage) != string(tinyPNG) || string(gotMask) != string(tinyPNG) {
		t.Fatalf("上传的图片字节不对: image=%d mask=%d", len(gotImage), len(gotMask))
	}
	if gotImageType != "image/png" {
		t.Fatalf("image Content-Type = %q", gotImageType)
	}
	saved := filepath.Join(ws, "out", "edited.png")
	if b, err := os.ReadFile(saved); err != nil || string(b) != string(tinyPNG) {
		t.Fatalf("改图结果未落盘: %v", err)
	}
	if text := imageText(res); !strings.Contains(text, "已编辑图片并保存到") || !strings.Contains(text, saved) {
		t.Fatalf("回包文本不对: %s", text)
	}
}

func TestImageEditRejectsOutsideWorkspace(t *testing.T) {
	ws := t.TempDir()
	other := t.TempDir()
	outside := filepath.Join(other, "secret.png")
	if err := os.WriteFile(outside, tinyPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": "http://127.0.0.1:1", "models": []string{"img"}}},
		"image_gen": map[string]any{"provider": "gw", "model": "img"},
	})
	t.Setenv("CCWEB_SESSION_CWD", ws)
	for _, p := range []string{"../secret.png", outside} {
		res := callImage(t, toolEditImage, map[string]any{"prompt": "x", "image_path": p})
		if !res.IsError || !strings.Contains(imageText(res), "工作区内") {
			t.Fatalf("工作区外原图应被拒绝（%s）: %+v", p, res)
		}
	}
}

func TestImageEditNoEndpoint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{"id": "gw", "base_url": srv.URL, "models": []string{"img"}}},
		"image_gen": map[string]any{"provider": "gw", "model": "img"},
	})
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "a.png"), tinyPNG, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CCWEB_SESSION_CWD", ws)
	res := callImage(t, toolEditImage, map[string]any{"prompt": "x", "image_path": "a.png"})
	if !res.IsError || !strings.Contains(imageText(res), "/v1/images/edits") {
		t.Fatalf("应提示网关不支持 edits: %+v", res)
	}
}

func callImage(t *testing.T, name string, args map[string]any) toolContent {
	t.Helper()
	raw, _ := json.Marshal(args)
	resp, ok := handleImageRPC(rpcRequest{
		JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "tools/call",
		Params: mustJSON(map[string]any{"name": name, "arguments": json.RawMessage(raw)}),
	})
	if !ok {
		t.Fatalf("tools/call 必须有回包")
	}
	content, ok := resp.Result.(toolContent)
	if !ok {
		t.Fatalf("回包类型 = %T", resp.Result)
	}
	return content
}

func imageText(res toolContent) string {
	for _, c := range res.Content {
		if c["type"] == "text" {
			s, _ := c["text"].(string)
			return s
		}
	}
	return ""
}

// 生图成功调用写入工具用量：上游带 usage 时记 token，不带时仍记调用次数与张数
// （usage_calls 只统计带 usage 的调用）；统计关掉时不写。
func TestImageGenerateRecordsToolUsage(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dataDir)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/v1/images/generations") {
			http.NotFound(w, r)
			return
		}
		var body struct {
			Prompt string `json:"prompt"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		b64 := base64.StdEncoding.EncodeToString(tinyPNG)
		if body.Prompt == "no usage" {
			_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + b64 + `"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + b64 + `"}],"usage":{"input_tokens":11,"output_tokens":22,"total_tokens":33}}`))
	}))
	defer srv.Close()
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{
			"id": "gw", "name": "网关", "base_url": srv.URL, "models": []string{"raccoon-image"},
		}},
		"image_gen":           map[string]any{"provider": "gw", "model": "raccoon-image"},
		"usage_stats_enabled": true,
	})
	ws := t.TempDir()
	t.Setenv("CCWEB_SESSION_CWD", ws)

	if res := callImage(t, toolGenerateImage, map[string]any{"prompt": "一只猫"}); res.IsError {
		t.Fatalf("生成失败: %s", imageText(res))
	}
	if res := callImage(t, toolGenerateImage, map[string]any{"prompt": "no usage"}); res.IsError {
		t.Fatalf("生成失败: %s", imageText(res))
	}

	now := time.Now().UTC()
	usageDir := filepath.Join(dataDir, "usage")
	out := usagestat.QueryToolUsage(usageDir, usagestat.RangeOptions{
		From: now.Add(-time.Minute), To: now.Add(time.Minute),
	})
	if out.Calls != 2 || out.Images != 2 || out.TotalTokens != 33 || out.UsageCalls != 1 || len(out.Groups) != 1 {
		t.Fatalf("生图工具用量不对: %+v", out)
	}
	g := out.Groups[0]
	if g.Tool != toolGenerateImage || g.Source != "provider" || g.Provider != "网关" ||
		g.Model != "raccoon-image" || g.Calls != 2 || g.Images != 2 ||
		g.InputTokens != 11 || g.OutputTokens != 22 || g.TotalTokens != 33 || g.UsageCalls != 1 {
		t.Fatalf("生图分组不对: %+v", g)
	}

	// 关掉统计后不再写。
	writeSettingsBody(t, map[string]any{
		"providers": []map[string]any{{
			"id": "gw", "name": "网关", "base_url": srv.URL, "models": []string{"raccoon-image"},
		}},
		"image_gen":           map[string]any{"provider": "gw", "model": "raccoon-image"},
		"usage_stats_enabled": false,
	})
	if res := callImage(t, toolGenerateImage, map[string]any{"prompt": "一只猫"}); res.IsError {
		t.Fatalf("生成失败: %s", imageText(res))
	}
	after := usagestat.QueryToolUsage(usageDir, usagestat.RangeOptions{
		From: now.Add(-time.Minute), To: now.Add(time.Minute),
	})
	if after.Calls != 2 {
		t.Fatalf("统计关闭后不该再写: %+v", after)
	}
}
