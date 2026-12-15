// 入站媒体：把聊天里发来的图片 / 文件 / 语音 / 视频取成对话附件。
//
// 三个平台的取法**完全不同**，所以「怎么取」留在各自适配器里（它们知道自己的
// 凭据与字段），这里只负责三件共用的事：把字节归一成 `protocol.Attachment`、
// 按**可配上限**卡体积（对齐 dsh 的 `media.maxBytes` / `media.maxItems`）、以及
// **在取不到时说清楚**。
//
// 为什么必须有「说清楚」这一步：以前非文本消息在解析层就被丢掉了，用户看到的是
// 「发了图，机器人一声不吭」——比报错难查得多（见坑库 bots.md 同一条教训）。
// 现在取不到的媒体会在正文后面追加一句「[图片 foo.png]（超过 10MB，未随消息发送）」，
// 用户至少知道发生了什么。
//
// 与 dsh 的分工一致（`packages/experimental/im/src/media.ts`）：
//   - **光栅图片**（png/jpeg/gif/webp）走原生 image block，模型直接看到；
//   - **其余一切**（文本、PDF、压缩包、音频、视频、二进制…）原样落盘成只读副本，
//     消息里只给路径，模型自己 Read / 用 bash 处理。
//
// **不再有类型白名单**（这是与 dsh 对齐的那一步：dsh 的 `storeFile` 对 `file` /
// `audio` / `video` 一视同仁地 `saveFile`）。图片按字节嗅探（`sniffImageMediaType`
// 同款），嗅不出光栅格式就按 file 落盘——不再因为 MIME 是 `image/svg+xml` 就拒。
package bot

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/agent/protocol"
)

// 入站媒体的默认上限（与 dsh 的 `media.maxBytes` / `media.maxItems` 同一组数字）。
//
// 与前端上传通道（`attachstore` 无上限）不同：IM 的消息是**群成员**发来的外部输入，
// 不设闸等于任何人发一个 2GB 文件就能把会话的磁盘与上下文塞满。上限可配
// （`InboundLimits`，来自机器人配置 / 设置），默认值就是 dsh 那两个。
const (
	// DefaultMaxInboundBytes 是单个媒体的默认上限（dsh `media.maxBytes` 默认 10 MiB）。
	DefaultMaxInboundBytes = 10 << 20
	// DefaultMaxInboundItems 是一条消息里默认最多取几个媒体（dsh `media.maxItems` 默认 9）。
	DefaultMaxInboundItems = 9
	// MaxMaxInboundItems 是「一条消息取几个」的可配上限（与 dsh 同一条：max 50）。
	MaxMaxInboundItems = 50
)

// InboundLimits 是一条消息的入站媒体预算。
//
// 零值表示「用默认」（`MaxBytes` 0 → `DefaultMaxInboundBytes`；`MaxItems` 0 →
// `DefaultMaxInboundItems`）。**不做「按类型分别设」**：dsh 只有一个 `maxBytes`，
// 按类型分档只会让「图片能发、PDF 不能发」这种莫名其妙的边界回来。
type InboundLimits struct {
	// MaxBytes 是单个媒体的上限（字节）。
	MaxBytes int
	// MaxItems 是一条消息里最多取几个媒体。
	MaxItems int
}

// NormalizeInboundLimits 把零值补成默认值（上限不合法的按默认算）。
func NormalizeInboundLimits(l InboundLimits) InboundLimits {
	if l.MaxBytes <= 0 {
		l.MaxBytes = DefaultMaxInboundBytes
	}
	if l.MaxItems <= 0 {
		l.MaxItems = DefaultMaxInboundItems
	}
	if l.MaxItems > MaxMaxInboundItems {
		l.MaxItems = MaxMaxInboundItems
	}
	return l
}

// inboundHTTP 是下载媒体用的客户端。
//
// 超时给 30 秒（与 dsh 的 `media.timeoutMs` 默认 30s 同一条）：这些是平台给的临时
// 链接，正常几 MB 的图几秒就下来了；超过 30 秒基本是链接失效或网络问题，继续等只
// 会把整条消息卡住（supervisor 那边投递的上下文是 90 秒，取媒体的时间要从里面扣）。
var inboundHTTP = &http.Client{Timeout: 30 * time.Second}

// 媒体种类。
//
// **只有「图片 vs 其余」这一条分界**（对齐 dsh 的 `ImMediaKind`）：
//   - MediaImage：光栅图片，走原生 image block（按字节嗅探认定）；
//   - MediaFile：其余一切，原样落盘给路径。
const (
	MediaImage = "image"
	MediaFile  = "file"
)

// Media 是一条待取的入站媒体。
//
// **适配器只填描述，不填字节**：取字节要等拿到凭据、有时还要先换临时链接
// （钉钉的 downloadCode），那些都在适配器自己的 FetchMedia 里做。这样 supervisor
// 那条路只认「有媒体要取」，不认平台的差异。
type Media struct {
	// Kind 是 image / file。**只影响「怎么取」与界面标签**（图片取法的凭据路径与
	// 文件不同）；是不是真图片以字节嗅探为准（见 `toAttachment`）。
	Kind string
	// Name 是显示名（平台给的，或按类型推的）。
	Name string
	// MediaType 是平台声明的 MIME 类型；空表示由字节嗅探。
	//
	// **仅作嗅探失败时的兜底**（与索引元数据）：不再用来判「收不收」。
	MediaType string
	// URL 是可直接下载的地址（QQ 的 `attachments[].url`）。
	URL string
	// DownloadCode 是钉钉的临时下载码（要先换 downloadURL）。
	DownloadCode string
	// MessageID / FileKey 是飞书取资源文件的两个路径参数。
	MessageID string
	FileKey   string
	// FileID 是 Telegram 的文件标识：要先 getFile 换 file_path，再下载（见 telegram.go）。
	FileID string
	// RobotCode 是钉钉的机器人编码（`messageFiles/download` 的必填参数）。
	//
	// 取消息体里的 `robotCode` 而不是一律用 AppID：平台按它核对
	// 「这个 downloadCode 是不是这个机器人收到的」，对不上会报
	// `invalidParameter.robotCode.auth`，而那个码看不出是哪一层错了。
	RobotCode string
}

// Fetcher 是「这个平台怎么把一条媒体取成字节」。
//
// 做成可选接口而不是往 Adapter 里加方法：三家平台都要实现它，但 fakeAdapter
// （测试）不该被迫跟着实现——没有这个接口的适配器就是「取不了」，supervisor 会在
// 正文后面说一句原因，而不是整条消息失败。
type Fetcher interface {
	// FetchMedia 取回一条媒体的字节。返回的 mediaType 是**实际类型**（平台声明的
	// 或按字节嗅探的），调用方据此决定它是图片还是文件。
	//
	// `limit` 是这次下载的字节上限（来自机器人配置的 `media.maxBytes`）：实现方
	// 按它截断并报错，**不要再自己另设阈值**——上限只有一个来源（与 dsh 的
	// `media.maxBytes` 同一条：先按它卡住读取，超了就是 `too-large`）。
	// 类型的判定仍然只在 `toAttachment` 一处。
	FetchMedia(ctx context.Context, b Bot, m Media, limit int) (data []byte, mediaType string, err error)
}

// FetcherFor 返回支持取入站媒体的适配器。
func FetcherFor(platform string) (Fetcher, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	f, ok := a.(Fetcher)
	return f, ok
}

// toAttachment 把一份下载好的字节折成对话附件。
//
// 失败时第二个返回值是一句**给人看的原因**（会被拼进正文，所以措辞是用户视角
// 而不是开发者视角）；此时附件为零值，调用方只把那句话追加上去。
//
// **与 dsh 的 `storeImage` / `storeFile` 同一个判定**：
//  1. 光栅图片（按**字节**嗅探 png / jpeg / gif / webp，不信平台 MIME）→ 原生
//     image block；其余一切（文本、PDF、压缩包、音频、视频、二进制…）→ 原样文件、
//     消息里给只读路径。**没有任何类型拒收分支**。
//  2. 体积：**单个媒体** ≤ limits.MaxBytes（默认 10 MiB，可配）。条数由
//     `limits.MaxItems` 管（在 `fetchAttachments` 里截断）——**没有「整条消息的总
//     字节」上限**：dsh 的 `media.maxBytes` 是单个资源的额度，再加一个总闸会让
//     合法的小媒体被前一条挤掉。
func toAttachment(m Media, data []byte, mediaType string, limits InboundLimits) (protocol.Attachment, string) {
	name := strings.TrimSpace(m.Name)
	if name == "" {
		name = "attachment"
	}
	if len(name) > 200 {
		name = name[:200]
	}
	if len(data) == 0 {
		return protocol.Attachment{}, fmt.Sprintf("[%s]（空文件，未随消息发送）", name)
	}
	limits = NormalizeInboundLimits(limits)
	if len(data) > limits.MaxBytes {
		return protocol.Attachment{}, fmt.Sprintf("[%s]（%s，超过 %s 未随消息发送）", name, humanBytes(len(data)), humanBytes(limits.MaxBytes))
	}
	// **图片按字节嗅探**（dsh 的 `sniffImageMediaType` 同款）：平台 MIME 常常是
	// `image/*` 而字节是 svg / bmp / 甚至是改名文件——只有魔数对上的四种才进原生
	// image block，其余按 file 落盘（给路径，模型自己按需处理）。
	if kind := sniffImageMediaType(data); kind != "" {
		return protocol.Attachment{Name: name, MediaType: kind, Data: data}, ""
	}
	return protocol.Attachment{Name: name, MediaType: normalizeMediaType(mediaType, data, name), Data: data}, ""
}

// sniffImageMediaType 按魔数认出 CLI 原生 image block 接受的那四种光栅格式。
//
// **只认这四种**（`dsh-attachment` 的 `ImageMediaType`）：png / jpeg / gif / webp。
// 其余（svg、bmp、tiff、heic…）返回空串，按普通文件落盘。
func sniffImageMediaType(data []byte) string {
	has := func(offset int, sig ...byte) bool {
		if len(data) < offset+len(sig) {
			return false
		}
		for i, b := range sig {
			if data[offset+i] != b {
				return false
			}
		}
		return true
	}
	ascii := func(offset int, s string) bool {
		if len(data) < offset+len(s) {
			return false
		}
		for i := 0; i < len(s); i++ {
			if data[offset+i] != s[i] {
				return false
			}
		}
		return true
	}
	switch {
	case has(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a):
		return "image/png"
	case has(0, 0xff, 0xd8, 0xff):
		return "image/jpeg"
	case ascii(0, "GIF87a") || ascii(0, "GIF89a"):
		return "image/gif"
	case ascii(0, "RIFF") && ascii(8, "WEBP"):
		return "image/webp"
	}
	return ""
}

// normalizeMediaType 定出这份字节的类型（**仅作索引元数据**，不用于放行）。
//
// 平台声明的类型**优先**，但只在它不是空串、也不是 `application/octet-stream`
// 时采信：钉钉与 QQ 有时给这两个值，那时按字节嗅探。
//
// 反过来「平台说是 png、实际是 HTML」不值得防——这些字节只进模型的 image block
// 或落到只读路径，不会以同源页面执行（与 `files_api` 那条 raw 白名单是两回事）。
func normalizeMediaType(declared string, data []byte, name string) string {
	declared = strings.ToLower(strings.TrimSpace(strings.SplitN(declared, ";", 2)[0]))
	if declared != "" && declared != "application/octet-stream" {
		return declared
	}
	head := data
	if len(head) > 512 {
		head = head[:512]
	}
	sniffed := strings.ToLower(strings.TrimSpace(strings.SplitN(http.DetectContentType(head), ";", 2)[0]))
	if sniffed != "" && sniffed != "application/octet-stream" {
		return sniffed
	}
	return guessMediaTypeByName(name)
}

// guessMediaTypeByName 按文件名猜类型（嗅探失败时的兜底）。
func guessMediaTypeByName(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".png"):
		return "image/png"
	case strings.HasSuffix(lower, ".jpg"), strings.HasSuffix(lower, ".jpeg"):
		return "image/jpeg"
	case strings.HasSuffix(lower, ".gif"):
		return "image/gif"
	case strings.HasSuffix(lower, ".webp"):
		return "image/webp"
	case strings.HasSuffix(lower, ".pdf"):
		return "application/pdf"
	case strings.HasSuffix(lower, ".zip"):
		return "application/zip"
	case strings.HasSuffix(lower, ".mp4"):
		return "video/mp4"
	case strings.HasSuffix(lower, ".mp3"):
		return "audio/mpeg"
	}
	return "application/octet-stream"
}

// humanBytes 把字节数写成「3.2MB」这种给人看的形式。
func humanBytes(n int) string {
	if n >= 1<<20 {
		return fmt.Sprintf("%.1fMB", float64(n)/float64(1<<20))
	}
	if n >= 1<<10 {
		return fmt.Sprintf("%.0fKB", float64(n)/float64(1<<10))
	}
	return fmt.Sprintf("%dB", n)
}

// downloadMedia 取一个 HTTP 地址的字节（带上限，读满就停）。
//
// **用 LimitReader 而不是先看 Content-Length**：后者可能没有、也可能撒谎，而多读
// 一个字节就能判定「超了」。超限时返回错误，由调用方折成一句提示。
func downloadMedia(ctx context.Context, rawURL string, headers map[string]string, limit int) ([]byte, string, error) {
	return downloadMediaWith(ctx, inboundHTTP, rawURL, headers, limit)
}

// downloadMediaWith 与 downloadMedia 相同，但允许指定客户端。
//
// Telegram 的媒体链接是 `api.telegram.org/file/bot<token>/...`：与发消息同一个
// 域名，必须走设置里的代理（见 telegramHTTP）。其它平台沿用 inboundHTTP。
func downloadMediaWith(ctx context.Context, client *http.Client, rawURL string, headers map[string]string, limit int) ([]byte, string, error) {
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	resp, err := doRetry(ctx, client, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return nil, err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		return req, nil
	})
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, "", fmt.Errorf("下载失败（%s）", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return nil, "", err
	}
	if len(body) > limit {
		return nil, "", fmt.Errorf("超过 %s", humanBytes(limit))
	}
	return body, resp.Header.Get("Content-Type"), nil
}
