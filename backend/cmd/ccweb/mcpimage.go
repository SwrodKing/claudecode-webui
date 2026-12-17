// 内置生图 MCP 服务：`ccweb mcp-image`。
//
// 为什么是 MCP：claude CLI 只会发 Anthropic Messages 对话请求，没有任何开关能把
// 请求换成 OpenAI 兼容的 `POST /v1/images/generations`；而 MCP 是本项目已经管起来
// 的东西（设置 → MCP），一条子命令就能让模型多出 generate_image 工具。
//
// 凭据与端点全部复用「模型」页已添加的提供商（地址 / 密钥 / 认证方式 / 代理）：
// 用户在 MCP 页的「内置生图」卡片里从已添加模型中选择一个生图模型，主进程的
// EnsureImageMCP 才把这条服务注册进 claude；没选时服务默认停用。
//
// 协议与 `ccweb mcp-web` 完全一致：stdio 上换行分隔的 JSON-RPC 2.0，
// **stdout 只能放协议帧**，日志一律走 stderr。
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ccweb/backend/internal/netproxy"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/usagestat"
)

const (
	toolGenerateImage = "generate_image"
	toolEditImage     = "edit_image"
	envSessionCWD     = "CCWEB_SESSION_CWD"
)

// 生图通常比对话慢，给足时间；单次响应/图片下载各自有上限，避免把内存吃穿。
const (
	imageCallTimeout     = 180 * time.Second
	imageDownloadTimeout = 60 * time.Second
	imageMaxBytes        = 32 << 20
)

const imageInstructions = "内置生图（generate_image 文生图 / edit_image 改图）：用户要求画图、生成图片时调用 generate_image；" +
	"要求修改已有图片（重绘、加/去掉某物、局部修改）时调用 edit_image（原图与蒙版须是当前工作区内的图片文件）。" +
	"结果保存到当前工作区，并在工具卡片里直接显示图片与路径。**每次生成或编辑图片后，都必须在最终回答里用 Markdown 图片语法 " +
	"![描述](工作区相对路径) 内嵌这张图**（工具结果会给出工作区相对路径）——这既让用户在 Web 回答正文里直接看到图，" +
	"也是 IM 机器人（微信 / Telegram / 钉钉 / QQ / 飞书）把图片推送给用户的唯一触发方式；只有用户明确表示不需要展示图片时才省略。" +
	"作为成品交付时再调 present_files 声明该文件。只支持 OpenAI 兼容的 images/generations 与 images/edits，不支持生视频；" +
	"未配置或已停用时提醒用户到「设置 → MCP → 内置生图」选择生图模型。"

// runMCPImage 是子命令入口。
func runMCPImage() int {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	defer func() { _ = out.Flush() }()

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeRPC(out, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析失败: " + err.Error()}})
			continue
		}
		if resp, ok := handleImageRPC(req); ok {
			writeRPC(out, resp)
		}
	}
	if err := in.Err(); err != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-image: 读取 stdin: %v\n", err)
		return 1
	}
	return 0
}

func handleImageRPC(req rpcRequest) (rpcResponse, bool) {
	id := req.ID
	isNotification := len(req.ID) == 0

	switch req.Method {
	case "initialize":
		return rpcResponse{ID: id, Result: map[string]any{
			"protocolVersion": "2025-06-18",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "ccweb-image", "version": version},
			"instructions":    imageInstructions,
		}}, true
	case "notifications/initialized", "initialized", "notifications/cancelled":
		return rpcResponse{}, false
	case "ping":
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Result: map[string]any{}}, true
	case "tools/list":
		return rpcResponse{ID: id, Result: map[string]any{"tools": imageToolDefs()}}, true
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(req.Params, &params)
		return rpcResponse{ID: id, Result: callImageTool(params.Name, params.Arguments)}, true
	default:
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}}, true
	}
}

func imageToolDefs() []map[string]any {
	outputPathProp := map[string]any{
		"type":        "string",
		"description": "可选保存路径（相对当前工作区，或工作区内的绝对路径）；默认 generated-images/image-<时间>.png",
	}
	sizeProp := map[string]any{
		"type":        "string",
		"description": "可选尺寸，例如 1024x1024 / 1536x1024 / 1024x1536；不传由上游默认",
	}
	return []map[string]any{
		{
			"name": toolGenerateImage,
			"description": "按文字描述生成一张图片，保存到当前工作区，并把图片与文件路径一起返回。" +
				"用户要求画图、生成插画 / 海报 / 头像 / 配图等任何图片时调用；改图用 edit_image，生视频不支持。" +
				"只需传 prompt；用户明确指定尺寸或保存路径时才传 size / output_path。" +
				"**调用后必须在最终回答里用 Markdown 图片语法 ![描述](工作区相对路径) 内嵌结果**（结果文本会给出相对路径），" +
				"否则 Web 回答不显示图，IM 机器人也无法把图片推给用户。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"prompt": map[string]any{
						"type":        "string",
						"description": "提示词：图片描述（主体、风格、构图、文字等）",
					},
					"size":        sizeProp,
					"output_path": outputPathProp,
				},
				"required":             []string{"prompt"},
				"additionalProperties": false,
			},
		},
		{
			"name": toolEditImage,
			"description": "按文字指令修改一张已有图片（改图 / 局部重绘 / 按参考图生成新图），原图（与可选蒙版）须是当前工作区内的图片文件；" +
				"结果保存到当前工作区并返回图片与路径。用户说「把这张图改一下 / 给图加个… / 去掉… / 重绘」时调用。" +
				"**调用后必须在最终回答里用 Markdown 图片语法 ![描述](工作区相对路径) 内嵌结果**（结果文本会给出相对路径），" +
				"否则 Web 回答不显示图，IM 机器人也无法把图片推给用户。" +
				"prompt 写清楚要改什么、保留什么；image_path 是原图，mask_path 可选（PNG，透明区域为要修改的部分）。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"prompt": map[string]any{
						"type":        "string",
						"description": "修改指令：改哪里、改成什么、哪些保持不变",
					},
					"image_path": map[string]any{
						"type":        "string",
						"description": "原图路径（相对当前工作区，或工作区内的绝对路径）",
					},
					"mask_path": map[string]any{
						"type":        "string",
						"description": "可选蒙版路径（PNG，透明区域为需要修改的部分）；不传由上游按整图编辑",
					},
					"size":        sizeProp,
					"output_path": outputPathProp,
				},
				"required":             []string{"prompt", "image_path"},
				"additionalProperties": false,
			},
		},
	}
}

func callImageTool(name string, rawArgs json.RawMessage) toolContent {
	if name != toolGenerateImage && name != toolEditImage {
		return errResult("未知工具: " + name)
	}
	var args struct {
		Prompt     string `json:"prompt"`
		ImagePath  string `json:"image_path"`
		MaskPath   string `json:"mask_path"`
		Size       string `json:"size"`
		OutputPath string `json:"output_path"`
	}
	if len(rawArgs) > 0 {
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
	}
	args.Prompt = strings.TrimSpace(args.Prompt)
	args.ImagePath = strings.TrimSpace(args.ImagePath)
	args.MaskPath = strings.TrimSpace(args.MaskPath)
	args.Size = strings.TrimSpace(args.Size)
	args.OutputPath = strings.TrimSpace(args.OutputPath)
	if args.Prompt == "" {
		return errResult("prompt 不能为空：请先用一句话描述要生成或修改的内容")
	}
	if name == toolEditImage && args.ImagePath == "" {
		return errResult("image_path 不能为空：改图需要指定工作区里的原图路径")
	}

	cur, err := loadCurrentSettings()
	if err != nil {
		return errResult("读取设置失败: " + err.Error())
	}
	provider, model, ok := cur.ImageGenModel()
	if !ok {
		return errResult("内置生图未配置或已停用：请到「设置 → MCP → 内置生图」选择一个生图模型。")
	}

	cwd := currentSessionCWD()
	if cwd == "" {
		return errResult("无法确定当前工作区路径（缺少 CCWEB_SESSION_CWD）")
	}

	var data []byte
	var mediaType string
	var usage *imageUsage
	var verb string
	if name == toolEditImage {
		src, err := loadWorkspaceImage(cwd, args.ImagePath, false)
		if err != nil {
			return errResult("读取原图失败: " + err.Error())
		}
		var mask *localImage
		if args.MaskPath != "" {
			m, err := loadWorkspaceImage(cwd, args.MaskPath, true)
			if err != nil {
				return errResult("读取蒙版失败: " + err.Error())
			}
			mask = &m
		}
		data, mediaType, usage, err = requestImageEdit(cur.ProxyURL, provider, model, args.Prompt, args.Size, src, mask)
		if err != nil {
			return errResult(err.Error())
		}
		verb = "编辑"
	} else {
		data, mediaType, usage, err = requestImage(cur.ProxyURL, provider, model, args.Prompt, args.Size)
		if err != nil {
			return errResult(err.Error())
		}
		verb = "生成"
	}
	ext, ok := imageExtFor(mediaType)
	if !ok {
		return errResult("上游返回的不是支持的图片格式（仅支持 PNG / JPEG / WebP / GIF）")
	}
	saved, err := saveGeneratedImage(cwd, args.OutputPath, data, ext)
	if err != nil {
		return errResult("保存图片失败: " + err.Error())
	}
	// 上游成功且图片落盘后才记账：失败的调用没有产出，不计入「工具用量」。
	ev := usagestat.ToolEvent{
		Tool: name, Source: "provider", Provider: imageProviderLabel(provider), Model: model,
		Calls: 1, Images: 1,
	}
	applyImageUsage(usage, &ev)
	recordToolUsage(cur, ev)

	sizeNote := ""
	if args.Size != "" {
		sizeNote = "，尺寸 " + args.Size
	}
	rel := workspaceRelativePath(cwd, saved)
	text := fmt.Sprintf(
		"已%s图片并保存到：%s（模型：%s%s）。工作区相对路径：%s。**必须在最终回答里用 Markdown 图片语法内嵌这张图：![图片描述](%s)**（Web 回答靠它直接显示，IM 机器人靠它把图片推给用户）；作为成品交付时再调用 present_files 声明这个文件。",
		verb, saved, model, sizeNote, rel, rel,
	)
	return toolContent{Content: []map[string]any{
		{
			"type":     "image",
			"data":     base64.StdEncoding.EncodeToString(data),
			"mimeType": mediaType,
		},
		{"type": "text", "text": text},
	}}
}

func loadCurrentSettings() (settings.Settings, error) {
	store, err := settings.Open(settingsFile())
	if err != nil {
		return settings.Settings{}, err
	}
	return store.Get(), nil
}

func currentSessionCWD() string {
	if v := strings.TrimSpace(os.Getenv(envSessionCWD)); v != "" {
		return v
	}
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return ""
}

// requestImage 调 OpenAI 兼容的 `POST .../images/generations`，返回图片字节与媒体类型。
func requestImage(proxyURL string, p settings.Provider, model, prompt, size string) ([]byte, string, *imageUsage, error) {
	payload, err := json.Marshal(struct {
		Model  string `json:"model"`
		Prompt string `json:"prompt"`
		Size   string `json:"size,omitempty"`
	}{Model: model, Prompt: prompt, Size: size})
	if err != nil {
		return nil, "", nil, fmt.Errorf("构造请求失败: %w", err)
	}
	return callImagesEndpoint(proxyURL, p, "生图", p.ImageGenerationURLs(), "application/json", payload)
}

// requestImageEdit 调 OpenAI 兼容的 `POST .../images/edits`（multipart：image / mask /
// prompt / model），返回编辑后的图片字节与媒体类型。
func requestImageEdit(proxyURL string, p settings.Provider, model, prompt, size string, src localImage, mask *localImage) ([]byte, string, *imageUsage, error) {
	payload, contentType, err := buildEditForm(model, prompt, size, src, mask)
	if err != nil {
		return nil, "", nil, fmt.Errorf("构造改图请求失败: %w", err)
	}
	return callImagesEndpoint(proxyURL, p, "改图", p.ImageEditURLs(), contentType, payload)
}

// callImagesEndpoint 按候选地址依次 POST；只在 404/405（路径不存在）时换下一条。
func callImagesEndpoint(proxyURL string, p settings.Provider, action string, urls []string, contentType string, payload []byte) ([]byte, string, *imageUsage, error) {
	client := imageHTTPClient(proxyURL, imageCallTimeout)
	var lastMissing string
	for _, endpoint := range urls {
		status, body, err := postImage(client, endpoint, p, contentType, payload)
		if err != nil {
			return nil, "", nil, errors.New(action + "请求失败（" + endpoint + "）：" + err.Error())
		}
		// 只有「路径不存在」才换下一条候选：其它状态码都是这个端点给出的结论，
		// 重试既不会变好，还可能让一次成功的生成被重复提交。
		if status == http.StatusNotFound || status == http.StatusMethodNotAllowed {
			lastMissing = endpoint
			continue
		}
		if status < 200 || status >= 300 {
			return nil, "", nil, fmt.Errorf("%s接口返回 HTTP %d：%s", action, status, apiErrorDetail(body))
		}
		return decodeImageResponse(client, proxyURL, body)
	}
	if lastMissing != "" {
		path := "generations"
		if action == "改图" {
			path = "edits"
		}
		return nil, "", nil, errors.New("没有找到" + action + "接口（尝试过 " + strings.Join(urls, "、") +
			"，最后一条 " + lastMissing + " 返回 404/405）；请确认该提供商的网关支持 OpenAI 兼容的 /v1/images/" + path + "。")
	}
	return nil, "", nil, errors.New("没有可用的" + action + "接口地址")
}

// buildEditForm 把改图请求拼成 multipart/form-data（OpenAI images/edits 的标准形状）。
func buildEditForm(model, prompt, size string, src localImage, mask *localImage) ([]byte, string, error) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	writeField := func(k, v string) error {
		if v == "" {
			return nil
		}
		return w.WriteField(k, v)
	}
	if err := writeField("model", model); err != nil {
		return nil, "", err
	}
	if err := writeField("prompt", prompt); err != nil {
		return nil, "", err
	}
	if err := writeField("size", size); err != nil {
		return nil, "", err
	}
	if err := writeImagePart(w, "image", src); err != nil {
		return nil, "", err
	}
	if mask != nil {
		if err := writeImagePart(w, "mask", *mask); err != nil {
			return nil, "", err
		}
	}
	if err := w.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), w.FormDataContentType(), nil
}

func writeImagePart(w *multipart.Writer, field string, img localImage) error {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, field, escapeFormName(img.Name)))
	h.Set("Content-Type", img.MediaType)
	part, err := w.CreatePart(h)
	if err != nil {
		return err
	}
	_, err = part.Write(img.Data)
	return err
}

func escapeFormName(s string) string {
	s = strings.ReplaceAll(s, "\\", "\\\\")
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", "")
	return s
}

// localImage 是从工作区读进内存、准备上传的原图 / 蒙版。
type localImage struct {
	Data      []byte
	MediaType string
	Name      string
}

// loadWorkspaceImage 读取工作区内的图片文件（原图 / 蒙版）。
//
// **必须是工作区内的普通图片文件**：MCP 子进程不受命令沙箱约束，如果这里放行任意
// 路径，模型就能把本机任意文件当「原图」上传给上游。符号链接解析后仍要留在工作区内；
// 内容按魔数嗅探，不认可的格式（HTML / SVG 等）直接拒绝。蒙版按 OpenAI 约定要求 PNG。
func loadWorkspaceImage(cwd, rawPath string, isMask bool) (localImage, error) {
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return localImage{}, err
	}
	cwdReal := cwdAbs
	if r, err := filepath.EvalSymlinks(cwdAbs); err == nil {
		cwdReal = r
	}
	target := strings.TrimSpace(rawPath)
	if target == "" {
		return localImage{}, errors.New("路径为空")
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(cwdAbs, target)
	}
	target = filepath.Clean(target)
	if !withinPath(cwdAbs, target) && !withinPath(cwdReal, target) {
		return localImage{}, fmt.Errorf("路径必须位于当前工作区内（%s）", cwdAbs)
	}
	realPath, err := filepath.EvalSymlinks(target)
	if err != nil {
		return localImage{}, fmt.Errorf("找不到文件 %s: %w", rawPath, err)
	}
	if !withinPath(cwdReal, realPath) {
		return localImage{}, fmt.Errorf("路径必须位于当前工作区内（%s）", cwdAbs)
	}
	info, err := os.Stat(realPath)
	if err != nil {
		return localImage{}, err
	}
	if !info.Mode().IsRegular() {
		return localImage{}, fmt.Errorf("不是普通文件: %s", rawPath)
	}
	f, err := os.Open(realPath)
	if err != nil {
		return localImage{}, err
	}
	defer f.Close()
	data, err := readLimited(f, imageMaxBytes)
	if err != nil {
		return localImage{}, err
	}
	mediaType, ok := sniffImage(data)
	if !ok {
		return localImage{}, errors.New("不是支持的图片格式（仅支持 PNG / JPEG / WebP / GIF）")
	}
	if isMask && mediaType != "image/png" {
		return localImage{}, errors.New("蒙版必须是 PNG（透明区域表示要修改的部分）")
	}
	name := filepath.Base(realPath)
	if _, ok := imageExtFor(mediaType); ok && filepath.Ext(name) == "" {
		ext, _ := imageExtFor(mediaType)
		name += ext
	}
	return localImage{Data: data, MediaType: mediaType, Name: name}, nil
}

func imageHTTPClient(proxyURL string, timeout time.Duration) *http.Client {
	tr, ok := http.DefaultTransport.(*http.Transport)
	clone := &http.Transport{}
	if ok {
		clone = tr.Clone()
	}
	clone.Proxy = netproxy.Func(proxyURL)
	return &http.Client{Timeout: timeout, Transport: clone}
}

// postImage 按提供商的认证方式发一次请求；401/403 时换另一种头重试一次
// （与模型列表 / 探测同一条规矩：同一把密钥只是放进了不同的头，对话没有重试机会，
// 这里的工具调用有）。
func postImage(client *http.Client, endpoint string, p settings.Provider, contentType string, payload []byte) (int, []byte, error) {
	send := func(prov settings.Provider) (int, []byte, error) {
		req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return 0, nil, err
		}
		if contentType == "" {
			contentType = "application/json"
		}
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Accept", "application/json")
		if key := strings.TrimSpace(prov.APIKey); key != "" {
			if settings.NormalizeAuth(prov.Auth) == settings.AuthBearer {
				req.Header.Set("Authorization", "Bearer "+key)
			} else {
				req.Header.Set("x-api-key", key)
			}
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0, nil, err
		}
		defer resp.Body.Close()
		b, err := readLimited(resp.Body, imageMaxBytes)
		if err != nil {
			return 0, nil, err
		}
		return resp.StatusCode, b, nil
	}

	status, body, err := send(p)
	if err != nil {
		return 0, nil, err
	}
	if (status == http.StatusUnauthorized || status == http.StatusForbidden) && strings.TrimSpace(p.APIKey) != "" {
		alt := p
		if settings.NormalizeAuth(p.Auth) == settings.AuthBearer {
			alt.Auth = settings.AuthXAPIKey
		} else {
			alt.Auth = settings.AuthBearer
		}
		if s2, b2, err2 := send(alt); err2 == nil && s2 >= 200 && s2 < 300 {
			return s2, b2, nil
		}
	}
	return status, body, nil
}

func decodeImageResponse(client *http.Client, proxyURL string, body []byte) ([]byte, string, *imageUsage, error) {
	var resp struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
			URL     string `json:"url"`
		} `json:"data"`
		// 上游可选的 token 用量：部分模型（如 gpt-image-1）会返回，很多兼容网关
		// 不返回；没有就为 nil，统计里只记调用次数。
		Usage *imageUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, "", nil, errors.New("生图接口响应不是合法 JSON：" + truncate(strings.TrimSpace(string(body)), 300, "…"))
	}
	if len(resp.Data) == 0 {
		return nil, "", nil, errors.New("生图接口响应里没有图片数据：" + apiErrorDetail(body))
	}
	item := resp.Data[0]
	if item.B64JSON != "" {
		raw := item.B64JSON
		if i := strings.Index(raw, ","); strings.HasPrefix(raw, "data:") && i >= 0 {
			raw = raw[i+1:]
		}
		data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
		if err != nil {
			return nil, "", nil, errors.New("图片 base64 解码失败: " + err.Error())
		}
		mediaType, ok := sniffImage(data)
		if !ok {
			return nil, "", nil, errors.New("上游返回的内容不是可识别的图片（PNG / JPEG / WebP / GIF）")
		}
		return data, mediaType, resp.Usage, nil
	}
	if item.URL != "" {
		data, mediaType, err := downloadImage(proxyURL, item.URL)
		if err != nil {
			return nil, "", nil, err
		}
		return data, mediaType, resp.Usage, nil
	}
	return nil, "", nil, errors.New("生图接口响应里没有 b64_json 或 url")
}

// imageUsage 是生图响应里的可选 token 用量。
type imageUsage struct {
	InputTokens  int64 `json:"input_tokens"`
	OutputTokens int64 `json:"output_tokens"`
	TotalTokens  int64 `json:"total_tokens"`
}

// applyImageUsage 把上游返回的 usage 填进工具用量事件；缺 total 时用输入 + 输出补。
func applyImageUsage(u *imageUsage, ev *usagestat.ToolEvent) {
	if u == nil {
		return
	}
	in, out, total := u.InputTokens, u.OutputTokens, u.TotalTokens
	if total == 0 && (in > 0 || out > 0) {
		total = in + out
	}
	if in == 0 && out == 0 && total == 0 {
		return
	}
	ev.InputTokens, ev.OutputTokens, ev.TotalTokens = in, out, total
	ev.UsageReported = true
}

func imageProviderLabel(p settings.Provider) string {
	if n := strings.TrimSpace(p.Name); n != "" {
		return n
	}
	return strings.TrimSpace(p.ID)
}

func downloadImage(proxyURL, rawURL string) ([]byte, string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, "", errors.New("生图接口返回的图片地址不是 http(s): " + truncate(rawURL, 120, "…"))
	}
	client := imageHTTPClient(proxyURL, imageDownloadTimeout)
	resp, err := client.Get(rawURL)
	if err != nil {
		return nil, "", errors.New("下载生成图片失败: " + err.Error())
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", fmt.Errorf("下载生成图片失败: HTTP %d", resp.StatusCode)
	}
	data, err := readLimited(resp.Body, imageMaxBytes)
	if err != nil {
		return nil, "", errors.New("下载生成图片失败: " + err.Error())
	}
	mediaType, ok := sniffImage(data)
	if !ok {
		return nil, "", errors.New("下载到的内容不是可识别的图片（PNG / JPEG / WebP / GIF）")
	}
	return data, mediaType, nil
}

func readLimited(r io.Reader, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("内容超过上限（%d MB）", limit>>20)
	}
	return b, nil
}

func apiErrorDetail(body []byte) string {
	var v map[string]any
	if err := json.Unmarshal(body, &v); err == nil {
		if e, ok := v["error"]; ok {
			switch t := e.(type) {
			case map[string]any:
				if msg, ok := t["message"].(string); ok && strings.TrimSpace(msg) != "" {
					return strings.TrimSpace(msg)
				}
			case string:
				if strings.TrimSpace(t) != "" {
					return strings.TrimSpace(t)
				}
			}
		}
		if msg, ok := v["message"].(string); ok && strings.TrimSpace(msg) != "" {
			return strings.TrimSpace(msg)
		}
	}
	text := strings.TrimSpace(string(body))
	if text == "" {
		return "（空响应）"
	}
	return truncate(text, 400, "…")
}

func sniffImage(b []byte) (string, bool) {
	switch {
	case len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "image/png", true
	case len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return "image/jpeg", true
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return "image/webp", true
	case len(b) >= 6 && (string(b[:6]) == "GIF87a" || string(b[:6]) == "GIF89a"):
		return "image/gif", true
	}
	return "", false
}

func imageExtFor(mediaType string) (string, bool) {
	switch mediaType {
	case "image/png":
		return ".png", true
	case "image/jpeg":
		return ".jpg", true
	case "image/webp":
		return ".webp", true
	case "image/gif":
		return ".gif", true
	}
	return "", false
}

// saveGeneratedImage 把图片写到当前工作区；output_path 必须落在工作区内。
func saveGeneratedImage(cwd, outputPath string, data []byte, ext string) (string, error) {
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return "", err
	}
	cwdReal := cwdAbs
	if r, err := filepath.EvalSymlinks(cwdAbs); err == nil {
		cwdReal = r
	}

	var target string
	if outputPath != "" {
		if filepath.IsAbs(outputPath) {
			target = filepath.Clean(outputPath)
		} else {
			target = filepath.Clean(filepath.Join(cwdAbs, outputPath))
		}
		if filepath.Ext(target) == "" {
			target += ext
		}
		if !withinPath(cwdAbs, target) && !withinPath(cwdReal, target) {
			return "", fmt.Errorf("output_path 必须位于当前工作区内（%s）", cwdAbs)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return "", err
		}
	} else {
		dir := filepath.Join(cwdAbs, "generated-images")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return "", err
		}
		target = filepath.Join(dir, timestampedImageName(ext))
	}

	// 解析父目录的真实路径再校验一次：工作区里指向外部的符号链接不能成为写出口。
	parentReal, err := filepath.EvalSymlinks(filepath.Dir(target))
	if err != nil {
		return "", err
	}
	final := filepath.Join(parentReal, filepath.Base(target))
	if !withinPath(cwdReal, final) {
		return "", fmt.Errorf("output_path 必须位于当前工作区内（%s）", cwdAbs)
	}
	if fi, err := os.Lstat(final); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("output_path 不能是符号链接: %s", final)
		}
		if !fi.Mode().IsRegular() {
			return "", fmt.Errorf("output_path 不是普通文件: %s", final)
		}
	}
	if err := os.WriteFile(final, data, 0o644); err != nil {
		return "", err
	}
	return final, nil
}

func withinPath(root, target string) bool {
	root = filepath.Clean(root)
	target = filepath.Clean(target)
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// workspaceRelativePath 把保存后的绝对路径折成相对工作区的写法。
//
// 用 realpath 算：saveGeneratedImage 写的是解析过符号链接的真实路径，而会话 cwd
// 可能是软链，直接对逻辑 cwd 做 Rel 会得到 ../.. 这类错路径。Markdown 内嵌与
// 机器人推图都按这个相对路径解析。
func workspaceRelativePath(cwd, target string) string {
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return filepath.ToSlash(target)
	}
	root := cwdAbs
	if r, err := filepath.EvalSymlinks(cwdAbs); err == nil {
		root = r
	}
	for _, base := range []string{root, cwdAbs} {
		rel, err := filepath.Rel(base, target)
		if err != nil {
			continue
		}
		if rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return filepath.ToSlash(rel)
		}
	}
	return filepath.ToSlash(target)
}

func timestampedImageName(ext string) string {
	var b [2]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("image-%s%s", time.Now().Format("20060102-150405"), ext)
	}
	return fmt.Sprintf("image-%s-%x%s", time.Now().Format("20060102-150405"), b[:], ext)
}
