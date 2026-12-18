// 微信个人号机器人适配器（官方「微信 ClawBot」通道，底层是 iLink Bot 协议）。
//
// 与钉钉 / 飞书 / QQ 的 WebSocket 长连接不同，iLink 与 Telegram 同属**长轮询**：
// 纯 HTTP/JSON，接入域 `https://ilinkai.weixin.qq.com`，没有 WebSocket、没有 SDK 依赖。
// 协议参考腾讯官方 MIT 包 `@tencent-weixin/openclaw-weixin` 与 wechat-clawbot 的
// 协议层移植（src/ilink/），这里用 Go 标准库重写，不引入任何 Node 运行时。
//
// 四个核心端点：
//   - GET  /ilink/bot/get_bot_qrcode?bot_type=3   取登录二维码（qrcode + qrcode_img_content）
//   - GET  /ilink/bot/get_qrcode_status?qrcode=…  轮询扫码（confirmed 时拿到 bot_token）
//   - POST /ilink/bot/getupdates                  长轮询收消息（35s hold + 游标回传）
//   - POST /ilink/bot/sendmessage                 回复（**必须带原消息的 context_token**）
//
// 几个与其它平台不同的硬约束（见坑库 bots.md 的「微信」节）：
//   - **凭据只有 bot_token**：没有 AppID/Secret 对。界面上「扫码登录」拿 token 存进
//     Secret，AppID 存 ilink_bot_id（展示与唯一性检查用）。
//   - **context_token 是回复的门票**：它跟着每条入站消息走，必须原样带回去；过期的
//     context_token 服务端会拒（ret=-2）。我们把它记在 Binding.LastMsgID 里——与 QQ
//     的被动回复同一个语义（「回上一条消息要用的凭据」）。
//   - **不能主动推送**：没有入站消息就没有可用的 context_token。定时任务 / Web 端
//     推送这类主动消息在本平台基本发不出去，Send 会如实报错。
//   - **媒体走 CDN + AES-128-ECB**：上传/下载都要加解密，key 编码有两种（见 parseILinkAESKey）。
//   - **无卡片按钮**：不实现 ActionAdapter，审批只发文本提醒（与钉钉同一档）。
package bot

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/md5"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// iLink 接入域（测试可覆盖成 httptest 地址）。
var (
	ilinkBaseURL = "https://ilinkai.weixin.qq.com"
	ilinkCDNURL  = "https://novac2c.cdn.weixin.qq.com/c2c"
)

// ilinkChannelVersion 是 base_info.channel_version，协议要求每个请求都带。
const ilinkChannelVersion = "1.0.2"

// ilinkPollTimeout 是长轮询挂起的秒数（服务端最长 hold 35s）。
// 与 Telegram 同一条：客户端超时要比服务端宽，否则每次都在回包前被自己掐断。
const ilinkPollTimeout = 35 * time.Second

// ilinkSendTimeout 是普通请求（发消息 / 取上传地址）的超时。
const ilinkSendTimeout = 15 * time.Second

// ilinkPollClient 专用于长轮询；ilinkHTTP 用于其余请求。
var (
	ilinkHTTP = &http.Client{Timeout: 30 * time.Second}
	ilinkPoll = &http.Client{Timeout: 45 * time.Second}
)

// ilinkBotType 是 get_bot_qrcode 的 bot_type（微信 ClawBot 通道固定为 3）。
const ilinkBotType = "3"

// ilinkLoginTTL 是一个登录会话的有效期（与官方实现一致：5 分钟）。
const ilinkLoginTTL = 5 * time.Minute

type ilinkAdapter struct{}

func init() { registerAdapter(PlatformWeixin, ilinkAdapter{}) }

// ---------- 凭据 ----------

// ilinkToken 取机器人的 bot_token。
//
// 微信的凭据只有这一串：扫码 confirmed 时服务端下发，存进 Secret；ilink_bot_id
// 存进 AppID（用于展示与唯一性检查，不参与鉴权）。
func ilinkToken(b Bot) string { return strings.TrimSpace(b.Secret) }

// ---------- 协议结构 ----------

// ilinkBaseInfo 是每个请求都要带的公共元信息。
type ilinkBaseInfo struct {
	ChannelVersion string `json:"channel_version"`
}

func ilinkBase() ilinkBaseInfo { return ilinkBaseInfo{ChannelVersion: ilinkChannelVersion} }

// ilinkQRCode 是 get_bot_qrcode 的响应。
type ilinkQRCode struct {
	Qrcode           string `json:"qrcode"`
	QrcodeImgContent string `json:"qrcode_img_content"`
	Ret              int    `json:"ret"`
	Errmsg           string `json:"errmsg"`
}

// ilinkQRStatus 是 get_qrcode_status 的响应。
//
// status 的取值：wait / scaned / confirmed / expired / scaned_but_redirect /
// need_verifycode / verify_code_blocked / binded_redirect。
type ilinkQRStatus struct {
	Status       string `json:"status"`
	BotToken     string `json:"bot_token"`
	IlinkBotID   string `json:"ilink_bot_id"`
	IlinkUserID  string `json:"ilink_user_id"`
	BaseURL      string `json:"baseurl"`
	RedirectHost string `json:"redirect_host"`
	Ret          int    `json:"ret"`
	Errmsg       string `json:"errmsg"`
}

// ilinkCDNMedia 是一条 CDN 媒体引用（JSON 里 aes_key 是 base64 编码的字节）。
//
// 出站图片的字段是**硬的**（见 iLink 协议文档与 dsh-im-wechat ADR-0010）：
// media 只放 encrypt_query_param / aes_key / encrypt_type，空的 full_url 不能带出来。
type ilinkCDNMedia struct {
	EncryptQueryParam string `json:"encrypt_query_param,omitempty"`
	AESKey            string `json:"aes_key,omitempty"`
	EncryptType       int    `json:"encrypt_type,omitempty"`
	FullURL           string `json:"full_url,omitempty"`
}

type ilinkTextItem struct {
	Text string `json:"text"`
}

type ilinkImageItem struct {
	Media      *ilinkCDNMedia `json:"media,omitempty"`
	ThumbMedia *ilinkCDNMedia `json:"thumb_media,omitempty"`
	// AESKey 是 hex 编码的原始 16 字节 key，入站解密优先用它（比 media.aes_key 更可靠）。
	//
	// **出站绝对不能带这个字段**：带了（哪怕是空串）客户端会拿它直接解密，
	// 微信端只显示灰块/什么都不显示，而 sendmessage 照样返回成功（ADR-0010）。
	// 加 omitempty 正是为了出站时不把空串写进 JSON。
	AESKey string `json:"aeskey,omitempty"`
	URL    string `json:"url,omitempty"`
	// MidSize 是密文字节数：出站图片必须给（客户端按它取缩略图与尺寸元数据）。
	MidSize int `json:"mid_size,omitempty"`
}

type ilinkVoiceItem struct {
	Media    *ilinkCDNMedia `json:"media,omitempty"`
	Encode   int            `json:"encode_type,omitempty"`
	Playtime int            `json:"playtime,omitempty"`
	// Text 是微信服务端自带的语音转文字内容。
	Text string `json:"text,omitempty"`
}

type ilinkFileItem struct {
	Media    *ilinkCDNMedia `json:"media,omitempty"`
	FileName string         `json:"file_name,omitempty"`
	MD5      string         `json:"md5,omitempty"`
	Len      string         `json:"len,omitempty"`
}

type ilinkVideoItem struct {
	Media      *ilinkCDNMedia `json:"media,omitempty"`
	ThumbMedia *ilinkCDNMedia `json:"thumb_media,omitempty"`
	VideoSize  int            `json:"video_size,omitempty"`
}

// ilinkRefMsg 是被引用的消息（只读：发送时服务端忽略）。
type ilinkRefMsg struct {
	MessageItem *ilinkMessageItem `json:"message_item"`
	Title       string            `json:"title"`
}

// ilinkMessageItem 是消息里的一项（文本 / 图片 / 语音 / 文件 / 视频…）。
type ilinkMessageItem struct {
	Type      int             `json:"type"`
	TextItem  *ilinkTextItem  `json:"text_item,omitempty"`
	ImageItem *ilinkImageItem `json:"image_item,omitempty"`
	VoiceItem *ilinkVoiceItem `json:"voice_item,omitempty"`
	FileItem  *ilinkFileItem  `json:"file_item,omitempty"`
	VideoItem *ilinkVideoItem `json:"video_item,omitempty"`
	RefMsg    *ilinkRefMsg    `json:"ref_msg,omitempty"`
	MsgID     string          `json:"msg_id,omitempty"`
}

// ilinkID 是「服务端可能给数字、也可能给字符串」的 id 字段。
//
// **必须兼容数字**：微信服务端的 `message_id` 是 JSON 数字（官方类型
// `message_id?: number`，还注明它超过 2^53），解进 Go 的 string 会直接报
// 「cannot unmarshal number into Go struct field … of type string」——整批
// 消息都解析失败、被长轮询循环当成一次普通失败静默重试，界面上写着「已连接」
// 却一条消息都收不到（实测踩过）。`sendmessage` 的响应同样是数字，解不动的话
// 回复明明发出去了也会报「回复失败」。
//
// 存原文不存数值：数字超过 2^53 时 float64 会舍入（官方注释也是这么说的），
// 而这里只需要一个稳定的字符串标识，不参与算术。
type ilinkID string

func (id *ilinkID) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		*id = ""
		return nil
	}
	if s[0] == '"' {
		var v string
		if err := json.Unmarshal(b, &v); err != nil {
			return err
		}
		*id = ilinkID(v)
		return nil
	}
	*id = ilinkID(s)
	return nil
}

func (id ilinkID) String() string { return string(id) }

// ilinkMessage 是一条消息（proto: WeixinMessage）。
type ilinkMessage struct {
	Seq          int     `json:"seq"`
	MessageID    ilinkID `json:"message_id"`
	FromUserID   string  `json:"from_user_id"`
	ToUserID     string  `json:"to_user_id"`
	ClientID     string  `json:"client_id"`
	CreateTimeMs int64   `json:"create_time_ms"`
	SessionID    string  `json:"session_id"`
	GroupID      string  `json:"group_id"`
	// MessageType：1=用户 2=机器人自己（跳过）。
	MessageType  int                `json:"message_type"`
	MessageState int                `json:"message_state"`
	ItemList     []ilinkMessageItem `json:"item_list"`
	// ContextToken 是回复这条消息必须原样带回去的门票。
	ContextToken string `json:"context_token"`
}

// ilinkGetUpdatesResp 是 getupdates 的响应。
type ilinkGetUpdatesResp struct {
	Ret     int            `json:"ret"`
	Errcode int            `json:"errcode"`
	Errmsg  string         `json:"errmsg"`
	Msgs    []ilinkMessage `json:"msgs"`
	// GetUpdatesBuf 是同步游标：原样保存、下次原样回传，**不要解析或修改**。
	GetUpdatesBuf string `json:"get_updates_buf"`
}

// ilinkSendMessageReq 是 sendmessage 的请求体。
type ilinkSendMessageReq struct {
	Msg      ilinkOutboundMsg `json:"msg"`
	BaseInfo ilinkBaseInfo    `json:"base_info"`
}

type ilinkOutboundMsg struct {
	FromUserID   string             `json:"from_user_id"`
	ToUserID     string             `json:"to_user_id"`
	ClientID     string             `json:"client_id"`
	MessageType  int                `json:"message_type"`
	MessageState int                `json:"message_state"`
	ContextToken string             `json:"context_token,omitempty"`
	ItemList     []ilinkMessageItem `json:"item_list,omitempty"`
	RunID        string             `json:"run_id,omitempty"`
}

// ilinkSendMessageResp 是 sendmessage 的响应。
type ilinkSendMessageResp struct {
	Ret       int     `json:"ret"`
	Errmsg    string  `json:"errmsg"`
	MessageID ilinkID `json:"message_id"`
}

// ilinkUploadReq 是 getuploadurl 的请求体。
type ilinkUploadReq struct {
	Filekey     string        `json:"filekey"`
	MediaType   int           `json:"media_type"` // 1=图片 2=视频 3=文件 4=语音
	ToUserID    string        `json:"to_user_id"`
	RawSize     int           `json:"rawsize"`
	RawFileMD5  string        `json:"rawfilemd5"`
	FileSize    int           `json:"filesize"`
	NoNeedThumb bool          `json:"no_need_thumb"`
	AESKeyHex   string        `json:"aeskey"`
	BaseInfo    ilinkBaseInfo `json:"base_info"`
}

// ilinkUploadResp 是 getuploadurl 的响应。
type ilinkUploadResp struct {
	Ret           int    `json:"ret"`
	Errmsg        string `json:"errmsg"`
	UploadParam   string `json:"upload_param"`
	UploadFullURL string `json:"upload_full_url"`
}

// ilinkAPIError 是 iLink 的业务错误（ret 非 0 或 errcode）。
type ilinkAPIError struct {
	Ret    int
	Errmsg string
	// Kind 是「哪种错误」的分类（用于 ErrAuth 包装与提示）。
	Kind string
}

func (e *ilinkAPIError) Error() string {
	msg := e.Errmsg
	if msg == "" {
		msg = "平台返回错误"
	}
	return fmt.Sprintf("bot/weixin: %s（ret=%d）", msg, e.Ret)
}

// ---------- HTTP ----------

// ilinkHeaders 构造公共请求头。
//
// 鉴权三件套：AuthorizationType: ilink_bot_token + Authorization: Bearer <token>
// + 每次请求随机生成的 X-WECHAT-UIN（uint32 → base64，防重放）。
func ilinkHeaders(token string) map[string]string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	uin := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	h := map[string]string{
		"Content-Type":      "application/json",
		"AuthorizationType": "ilink_bot_token",
		"X-WECHAT-UIN":      base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("%d", uin))),
	}
	if token != "" {
		h["Authorization"] = "Bearer " + token
	}
	return h
}

// ilinkCall 发一个 iLink 请求（GET 或 POST JSON）。
//
// 走 `doRetry`：请求还没写出时的传输失败自动重试（与其它适配器同一条，见 retry.go）。
//
// `withAuthOn` 指定哪些 ret 值算「凭据被拒」（-2 token 无效、-14 会话过期）：显式包
// ErrAuth，supervisor 见到就不再重连（需要重新扫码）。
func ilinkCall(ctx context.Context, client *http.Client, method, path, token string, body any, out any) error {
	var raw []byte
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			return err
		}
	}
	u := ilinkBaseURL + "/" + strings.TrimPrefix(path, "/")
	resp, err := doRetry(ctx, client, func(ctx context.Context) (*http.Request, error) {
		var rdr io.Reader
		if raw != nil {
			rdr = bytes.NewReader(raw)
		}
		req, err := http.NewRequestWithContext(ctx, method, u, rdr)
		if err != nil {
			return nil, err
		}
		for k, v := range ilinkHeaders(token) {
			req.Header.Set(k, v)
		}
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/weixin: %s: %w", path, scrubILinkToken(err, token))
	}
	defer resp.Body.Close()
	rawBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		e := fmt.Errorf("bot/weixin: %s 响应无法解析（%s）: %s", path, resp.Status, truncate(scrubToken(string(rawBody), token), 200))
		return withAuth(e, resp.StatusCode)
	}
	if out != nil {
		if err := json.Unmarshal(rawBody, out); err != nil {
			return fmt.Errorf("bot/weixin: 解析 %s 响应: %w", path, err)
		}
	}
	return nil
}

// ilinkRetErr 把「ret 非 0」折成错误。
//
// 两个 ret 值意味着凭据不可用，必须显式包 ErrAuth（见 util.go 的 ErrAuth 注释）：
//   - -2：token 无效（被服务端注销 / 换绑）
//   - -14：会话过期（官方实现会暂停 60 分钟，我们直接让用户重新扫码）
func ilinkRetErr(ret int, errmsg string) error {
	if ret == 0 {
		return nil
	}
	ae := &ilinkAPIError{Ret: ret, Errmsg: errmsg}
	switch ret {
	case -2, -14:
		ae.Kind = "auth"
		return fmt.Errorf("%w: %w", ErrAuth, ae)
	}
	return ae
}

// scrubILinkToken 从错误里抹掉 bot_token（Authorization 头虽然不进 URL，但
// 响应正文或错误文本里仍可能回显）。
func scrubILinkToken(err error, token string) error {
	if err == nil || token == "" {
		return err
	}
	msg := strings.ReplaceAll(err.Error(), token, "***")
	if msg == err.Error() {
		return err
	}
	return scrubError{msg: msg, err: err}
}

// ---------- 扫码登录 ----------

// ilinkLoginSession 是一个进行中的扫码登录。
type ilinkLoginSession struct {
	ID        string
	Qrcode    string
	QrcodeURL string
	// BaseURL 可能被 IDC 重定向改写（scaned_but_redirect 带 redirect_host）。
	BaseURL   string
	StartedAt time.Time
}

// ilinkLogins 是进行中的登录会话表（进程内、有界、重启即失——扫码本来就是一次性的）。
var ilinkLogins = struct {
	sync.Mutex
	m     map[string]*ilinkLoginSession
	order []string
}{m: map[string]*ilinkLoginSession{}}

const ilinkLoginMax = 16

// StartILinkLogin 发起一次扫码登录，返回会话 id 与二维码内容。
//
// 调用方（网关的「扫码登录」接口）把 qrcode_img_content 交给前端渲染成二维码；
// 用户扫码确认后由 PollILinkLogin 拿到 bot_token。会话 5 分钟过期。
func StartILinkLogin(ctx context.Context) (id, qrcodeURL string, err error) {
	var qr ilinkQRCode
	// 官方实现用 POST 并带 local_token_list（已登录账号的 token，服务端据此判断
	// 「这个微信已经绑过」）；空列表即可。
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost,
		"ilink/bot/get_bot_qrcode?bot_type="+url.QueryEscape(ilinkBotType),
		"", map[string]any{"local_token_list": []string{}}, &qr); err != nil {
		return "", "", err
	}
	if err := ilinkRetErr(qr.Ret, qr.Errmsg); err != nil {
		return "", "", err
	}
	if qr.Qrcode == "" || qr.QrcodeImgContent == "" {
		return "", "", errors.New("bot/weixin: 平台没有返回二维码")
	}
	id = randomID()
	now := time.Now()
	ilinkLogins.Lock()
	// 清掉过期的（不主动清会在进程长期运行时攒下来）。
	for k, v := range ilinkLogins.m {
		if now.Sub(v.StartedAt) > ilinkLoginTTL {
			delete(ilinkLogins.m, k)
		}
	}
	ilinkLogins.m[id] = &ilinkLoginSession{
		ID:        id,
		Qrcode:    qr.Qrcode,
		QrcodeURL: qr.QrcodeImgContent,
		BaseURL:   ilinkBaseURL,
		StartedAt: now,
	}
	ilinkLogins.order = append(ilinkLogins.order, id)
	for len(ilinkLogins.order) > ilinkLoginMax {
		old := ilinkLogins.order[0]
		ilinkLogins.order = ilinkLogins.order[1:]
		delete(ilinkLogins.m, old)
	}
	ilinkLogins.Unlock()
	return id, qr.QrcodeImgContent, nil
}

// ILinkLoginStatus 是一次轮询的结果。
type ILinkLoginStatus struct {
	// Status 是原始状态：wait / scaned / confirmed / expired / …
	Status string
	// Done 表示登录流程结束（confirmed 或已过期）。
	Done bool
	// BotToken / BotID / UserID 只在 confirmed 时有值。
	BotToken string
	BotID    string
	UserID   string
	BaseURL  string
	// Message 是给人看的一句话（等待 / 已扫码 / 过期）。
	Message string
}

// PollILinkLogin 轮询一次扫码状态。
//
// 服务端会 hold 35 秒；超时返回 wait（与官方实现同一条：客户端超时不是错误）。
// expired 时自动换一张新二维码，并把新链接返回给调用方重绘。
func PollILinkLogin(ctx context.Context, id string) (ILinkLoginStatus, error) {
	ilinkLogins.Lock()
	s := ilinkLogins.m[id]
	ilinkLogins.Unlock()
	if s == nil {
		return ILinkLoginStatus{}, errors.New("bot/weixin: 登录会话不存在或已过期，请重新发起")
	}
	if time.Since(s.StartedAt) > ilinkLoginTTL {
		ilinkLogins.Lock()
		delete(ilinkLogins.m, id)
		ilinkLogins.Unlock()
		return ILinkLoginStatus{Status: "expired", Done: true, Message: "二维码已过期，请重新发起登录"}, nil
	}

	pollCtx, cancel := context.WithTimeout(ctx, ilinkPollTimeout+10*time.Second)
	defer cancel()
	var st ilinkQRStatus
	u := strings.TrimPrefix(s.BaseURL, "/") + "/ilink/bot/get_qrcode_status?qrcode=" + url.QueryEscape(s.Qrcode)
	// get_qrcode_status 是 GET，不走 ilinkCall 的路径拼接（baseURL 可能被重定向改写）。
	if err := ilinkGetJSON(pollCtx, ilinkPoll, u, "", &st); err != nil {
		if ctx.Err() != nil {
			return ILinkLoginStatus{}, ctx.Err()
		}
		// 超时 / 网关错误都按「还在等」处理，让调用方接着轮询（与官方实现一致）。
		return ILinkLoginStatus{Status: "wait", Message: "等待扫码"}, nil
	}
	if err := ilinkRetErr(st.Ret, st.Errmsg); err != nil {
		return ILinkLoginStatus{}, err
	}

	switch st.Status {
	case "confirmed":
		if st.IlinkBotID == "" || st.BotToken == "" {
			return ILinkLoginStatus{}, errors.New("bot/weixin: 登录已确认但平台没有返回凭据")
		}
		base := st.BaseURL
		if base == "" {
			base = ilinkBaseURL
		}
		ilinkLogins.Lock()
		delete(ilinkLogins.m, id)
		ilinkLogins.Unlock()
		return ILinkLoginStatus{
			Status:   "confirmed",
			Done:     true,
			BotToken: st.BotToken,
			BotID:    st.IlinkBotID,
			UserID:   st.IlinkUserID,
			BaseURL:  base,
			Message:  "登录成功",
		}, nil
	case "expired":
		// 换一张新的二维码（最多 3 次，与官方实现一致；这里简单换一次）。
		var qr ilinkQRCode
		if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost,
			"ilink/bot/get_bot_qrcode?bot_type="+url.QueryEscape(ilinkBotType),
			"", map[string]any{"local_token_list": []string{}}, &qr); err != nil || qr.Qrcode == "" {
			return ILinkLoginStatus{Status: "expired", Done: true, Message: "二维码已过期，请重新发起登录"}, nil
		}
		ilinkLogins.Lock()
		s.Qrcode = qr.Qrcode
		s.QrcodeURL = qr.QrcodeImgContent
		s.StartedAt = time.Now()
		ilinkLogins.Unlock()
		return ILinkLoginStatus{
			Status:  "expired",
			Message: "二维码已过期，已刷新，请重新扫描",
		}, nil
	case "scaned_but_redirect":
		if st.RedirectHost != "" {
			ilinkLogins.Lock()
			s.BaseURL = "https://" + st.RedirectHost
			ilinkLogins.Unlock()
		}
		return ILinkLoginStatus{Status: "scaned", Message: "已扫码，请在手机上确认"}, nil
	case "scaned":
		return ILinkLoginStatus{Status: "scaned", Message: "已扫码，请在手机上确认"}, nil
	case "binded_redirect":
		return ILinkLoginStatus{Status: "confirmed", Done: true, Message: "这个微信已经绑定过本机，无需重复扫码"}, nil
	case "need_verifycode", "verify_code_blocked":
		return ILinkLoginStatus{Status: st.Status, Message: "需要在手机上输入验证码"}, nil
	}
	return ILinkLoginStatus{Status: "wait", Message: "等待扫码"}, nil
}

// ILinkLoginQRCode 返回某个登录会话当前的二维码内容（expired 刷新后要用）。
func ILinkLoginQRCode(id string) string {
	ilinkLogins.Lock()
	defer ilinkLogins.Unlock()
	if s := ilinkLogins.m[id]; s != nil {
		return s.QrcodeURL
	}
	return ""
}

// ilinkGetJSON 发一个 GET 请求并解 JSON（用于可能带完整 URL 的扫码轮询）。
func ilinkGetJSON(ctx context.Context, client *http.Client, pathOrURL, token string, out any) error {
	u := pathOrURL
	if !strings.HasPrefix(u, "http") {
		u = ilinkBaseURL + "/" + strings.TrimPrefix(u, "/")
	}
	resp, err := doRetry(ctx, client, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, err
		}
		for k, v := range ilinkHeaders(token) {
			req.Header.Set(k, v)
		}
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/weixin: %s: %w", u, scrubILinkToken(err, token))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/weixin: %s（%s）: %s", u, resp.Status, truncate(scrubToken(string(body), token), 200)), resp.StatusCode)
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("bot/weixin: 解析 %s 响应: %w", u, err)
		}
	}
	return nil
}

// ---------- 长轮询 ----------

func (a ilinkAdapter) Run(ctx context.Context, b Bot, onMsg func(Inbound), onState func(state, lastErr string)) error {
	token := ilinkToken(b)
	if token == "" {
		return noCredentials(PlatformWeixin)
	}
	onState(StateConnecting, "")
	onState(StateOnline, "")

	cursor := ""
	// 连续失败的退避（与官方 monitor 一致：3 次以内 2 秒，之后 30 秒）。
	failures := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var resp ilinkGetUpdatesResp
		err := ilinkPostLongPoll(ctx, token, cursor, &resp)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// 凭据错误直接交回 supervisor（不再重连，让用户重新扫码）。
			if errors.Is(err, ErrAuth) {
				return err
			}
			// 长轮询超时（客户端到点没等到回包）是正常路径：接着轮询。
			if errors.Is(err, context.DeadlineExceeded) {
				continue
			}
			failures++
			// **失败必须留痕**：解析失败（字段类型对不上、服务端改了形状）以前在这里
			// 被静默重试，界面上写着「已连接」却一条消息都收不到（message_id 是数字
			// 被解成 string 就踩过）。只打前几次，免得长时间断网把日志刷爆。
			if failures <= 3 {
				log.Printf("机器人 getupdates 失败（bot=%s，第 %d 次）: %v", b.ID, failures, err)
			}
			delay := 2 * time.Second
			if failures >= 3 {
				delay = 30 * time.Second
			}
			if !sleepCtx(ctx, delay) {
				return ctx.Err()
			}
			continue
		}
		failures = 0
		if resp.Errcode == -14 {
			return fmt.Errorf("%w: bot/weixin: 会话已过期（errcode -14），请重新扫码登录", ErrAuth)
		}
		if err := ilinkRetErr(resp.Ret, resp.Errmsg); err != nil {
			if errors.Is(err, ErrAuth) {
				return err
			}
			log.Printf("机器人 getupdates 返回错误（bot=%s）: %v", b.ID, err)
		}

		// **游标在消息处理之后才推进**（官方 monitor 的教训）：先存后处理的话，
		// 处理到一半崩掉会从新位置恢复，把这一批剩下的消息静默丢掉。现在最坏是
		// 重放一批——supervisor 的 MarkSeen 按 client_id 去重（见 ilinkMessageKey）。
		for i := range resp.Msgs {
			m := resp.Msgs[i]
			if m.MessageType == 2 {
				continue // 机器人自己发的消息
			}
			in, ok := ilinkInboundOf(b.ID, m)
			if ok {
				// 用户新发了一条消息：用这条的新 context_token 补发之前额度用尽后
				// 排队的片段（异步，不阻塞读循环）。
				if strings.TrimSpace(in.ReplyToken) != "" {
					go func(in Inbound) {
						if err := ilinkFlushPending(ctx, b, in.ChatID, in.ReplyToken); err != nil && ctx.Err() == nil {
							log.Printf("微信待发送队列补发失败（%s）: %v", b.Label, err)
						}
					}(in)
				}
				onMsg(in)
				continue
			}
			log.Printf("机器人收到微信消息但解不出内容（bot=%s seq=%d msg=%s）: %s",
				b.ID, m.Seq, m.MessageID.String(), truncate(ilinkMessageSummary(m), 600))
		}
		if resp.GetUpdatesBuf != "" {
			cursor = resp.GetUpdatesBuf
		}
	}
}

// ilinkPostLongPoll 发一次 getupdates 长轮询。
func ilinkPostLongPoll(ctx context.Context, token, cursor string, out *ilinkGetUpdatesResp) error {
	body := map[string]any{
		"get_updates_buf": cursor,
		"base_info":       ilinkBase(),
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	u := ilinkBaseURL + "/ilink/bot/getupdates"
	resp, err := doRetry(ctx, ilinkPoll, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		for k, v := range ilinkHeaders(token) {
			req.Header.Set(k, v)
		}
		return req, nil
	})
	if err != nil {
		return fmt.Errorf("bot/weixin: getupdates: %w", scrubILinkToken(err, token))
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode/100 != 2 {
		return withAuth(fmt.Errorf("bot/weixin: getupdates（%s）: %s", resp.Status, truncate(scrubToken(string(bodyBytes), token), 200)), resp.StatusCode)
	}
	if len(bytes.TrimSpace(bodyBytes)) == 0 {
		// 服务端超时无新消息时可能回空体。
		return nil
	}
	if err := json.Unmarshal(bodyBytes, out); err != nil {
		return fmt.Errorf("bot/weixin: 解析 getupdates 响应: %w", err)
	}
	return nil
}

// ---------- 入站解析 ----------

// ilinkMessageKey 是去重键。
//
// **不能用数字的 message_id**：它超过 2^53，JSON 解析成 float64 会被舍入，两条不同
// 的消息会看起来一模一样（官方 monitor 的注释里写过）。client_id 是发送方的消息 id，
// seq 只在本账号内唯一，所以要加前缀。
func ilinkMessageKey(m ilinkMessage) string {
	if c := strings.TrimSpace(m.ClientID); c != "" {
		return c
	}
	if m.Seq != 0 {
		return fmt.Sprintf("seq:%d", m.Seq)
	}
	return ""
}

// ilinkInboundOf 把一条微信消息折成 Inbound。
//
// 微信是**纯私聊**（没有群聊概念：GroupID 目前恒空，官方文档也写明无群聊）：
// 所以 Kind 恒为 "single"，ChatID 用对方微信用户 id（from_user_id）。
//
// 正文与媒体都空时返回 false（调用方会打一行留痕日志）。已知的「没有正文」类型
// （视频 / 语音无转写 / 位置…）折成一句人话，让这一轮照常跑起来——静默丢掉是最难
// 查的一类故障（见坑库 bots.md）。
func ilinkInboundOf(botID string, m ilinkMessage) (Inbound, bool) {
	from := strings.TrimSpace(m.FromUserID)
	if from == "" {
		return Inbound{}, false
	}
	var (
		texts   []string
		media   []Media
		placeho string
	)
	for _, it := range m.ItemList {
		switch it.Type {
		case 1: // 文本
			t := ""
			if it.TextItem != nil {
				t = it.TextItem.Text
			}
			// 引用消息：被引用的内容折成 `[引用: …]` 前缀（与 wechat-clawbot 同一口径）。
			if ref := it.RefMsg; ref != nil {
				if q := ilinkQuoteOf(ref); q != "" {
					t = q + "\n" + t
				}
			}
			if strings.TrimSpace(t) != "" {
				texts = append(texts, t)
			}
		case 2: // 图片
			if it.ImageItem != nil {
				if md := ilinkMediaOf(it, MediaImage); md != nil {
					media = append(media, *md)
				} else {
					placeho = "[图片]（这条消息没有给出图片地址，无法读取内容）"
				}
			}
		case 3: // 语音：微信服务端自带转文字
			if it.VoiceItem != nil && strings.TrimSpace(it.VoiceItem.Text) != "" {
				texts = append(texts, "[语音] "+it.VoiceItem.Text)
			} else if md := ilinkMediaOf(it, MediaFile); md != nil {
				media = append(media, *md)
			} else {
				placeho = "[语音]（没有转写文字，也没有可下载的音频）"
			}
		case 4: // 文件
			if md := ilinkMediaOf(it, MediaFile); md != nil {
				media = append(media, *md)
			} else {
				placeho = "[文件]（这条消息没有给出文件地址，无法读取内容）"
			}
		case 5: // 视频
			if md := ilinkMediaOf(it, MediaFile); md != nil {
				media = append(media, *md)
			} else {
				placeho = "[视频]（暂不支持在对话里查看）"
			}
		}
	}
	text := strings.TrimSpace(strings.Join(texts, "\n"))
	if text == "" && len(media) == 0 {
		text = placeho
	}
	if text == "" && len(media) == 0 {
		return Inbound{}, false
	}
	at := time.Now()
	if m.CreateTimeMs > 0 {
		at = time.UnixMilli(m.CreateTimeMs)
	}
	// context_token 是回复的门票，放进 ReplyToken 传给 supervisor（它会把
	// ReplyToken 写进 Binding.LastReplyToken，Send 时再取出来）。**不能直接用
	// message_id 当 MsgID**：去重键需要稳定且不溢出的值（见 ilinkMessageKey）。
	return Inbound{
		BotID:      botID,
		ChatID:     from,
		Kind:       "single",
		SenderID:   from,
		Title:      from,
		MsgID:      ilinkMessageKey(m),
		ReplyToken: strings.TrimSpace(m.ContextToken),
		Text:       text,
		Media:      media,
		At:         at,
	}, true
}

// ilinkQuoteOf 把被引用的消息折成一句（只读：发送时不支持引用）。
func ilinkQuoteOf(ref *ilinkRefMsg) string {
	parts := []string{}
	if ref.Title != "" {
		parts = append(parts, ref.Title)
	}
	if ref.MessageItem != nil {
		if t := ilinkItemText(*ref.MessageItem); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) == 0 {
		return "[引用: 一条之前的消息]"
	}
	return "[引用: " + strings.Join(parts, " | ") + "]"
}

// ilinkItemText 取一个 item 的文字表示（用于引用摘要）。
func ilinkItemText(it ilinkMessageItem) string {
	switch it.Type {
	case 1:
		if it.TextItem != nil {
			return it.TextItem.Text
		}
	case 2:
		return "[图片]"
	case 3:
		if it.VoiceItem != nil && it.VoiceItem.Text != "" {
			return "[语音] " + it.VoiceItem.Text
		}
		return "[语音]"
	case 4:
		if it.FileItem != nil && it.FileItem.FileName != "" {
			return "[文件] " + it.FileItem.FileName
		}
		return "[文件]"
	case 5:
		return "[视频]"
	}
	return ""
}

// ilinkMediaOf 把一条 item 折成待取的媒体描述。
//
// **只记描述，不取字节**：解析在读循环里跑，不能等网络。字节由 FetchMedia 在投递时取
// （见 media.go 的 Fetcher）。
func ilinkMediaOf(it ilinkMessageItem, kind string) *Media {
	var (
		media *ilinkCDNMedia
		name  string
		mt    string
	)
	switch it.Type {
	case 2:
		if it.ImageItem == nil {
			return nil
		}
		media = it.ImageItem.Media
		name = "image.jpg"
		mt = "image/jpeg"
		if it.ImageItem.AESKey != "" && media != nil {
			// 入站解密优先用 image_item.aeskey（hex 编码的 16 字节 key）。
			// 它比 media.aes_key 可靠——后者可能是「base64(hex)」或「base64(raw)」两种。
			// 这里把 hex 转成 base64 塞进同一个字段，FetchMedia 统一按 base64 解。
			if raw, err := hex.DecodeString(it.ImageItem.AESKey); err == nil && len(raw) == 16 {
				media = &ilinkCDNMedia{
					EncryptQueryParam: media.EncryptQueryParam,
					AESKey:            base64.StdEncoding.EncodeToString(raw),
					EncryptType:       media.EncryptType,
					FullURL:           media.FullURL,
				}
			}
		}
	case 3:
		if it.VoiceItem == nil {
			return nil
		}
		media = it.VoiceItem.Media
		name = "voice.amr"
	case 4:
		if it.FileItem == nil {
			return nil
		}
		media = it.FileItem.Media
		name = firstNonEmpty(it.FileItem.FileName, "file")
	case 5:
		if it.VideoItem == nil {
			return nil
		}
		media = it.VideoItem.Media
		name = "video.mp4"
		mt = "video/mp4"
	}
	if media == nil || (media.EncryptQueryParam == "" && media.FullURL == "") {
		return nil
	}
	return &Media{
		Kind:      kind,
		Name:      name,
		MediaType: mt,
		// URL 存 full_url（服务端直接给的完整下载地址）；没有时由 FetchMedia 用
		// CDN 基址 + encrypt_query_param 拼。
		URL:     media.FullURL,
		FileKey: media.AESKey,
		// MessageID 存 encrypt_query_param（同一字段在 media.go 里是飞书的路径参数，
		// 这里复用为「CDN 下载参数」——都是取媒体要的不透明凭据）。
		MessageID: media.EncryptQueryParam,
	}
}

// ilinkMessageSummary 是解不出内容时的留痕摘要（只列有值的字段，别把整条 dump 出去）。
func ilinkMessageSummary(m ilinkMessage) string {
	types := make([]int, 0, len(m.ItemList))
	for _, it := range m.ItemList {
		types = append(types, it.Type)
	}
	b, _ := json.Marshal(map[string]any{
		"seq":   m.Seq,
		"msg":   truncate(m.MessageID.String(), 20),
		"from":  truncate(m.FromUserID, 20),
		"types": types,
		"text":  truncate(ilinkRawText(m), 80),
	})
	return string(b)
}

// ilinkRawText 取消息里的纯文本（留痕用）。
func ilinkRawText(m ilinkMessage) string {
	var out []string
	for _, it := range m.ItemList {
		if it.Type == 1 && it.TextItem != nil {
			out = append(out, it.TextItem.Text)
		}
	}
	return strings.Join(out, " ")
}

// ---------- 入站媒体 ----------

// FetchMedia 取回一条微信媒体（CDN 下载 + AES-128-ECB 解密）。
func (ilinkAdapter) FetchMedia(ctx context.Context, b Bot, m Media, limit int) ([]byte, string, error) {
	if limit <= 0 {
		limit = DefaultMaxInboundBytes
	}
	encParam := m.MessageID
	if encParam == "" && m.URL == "" {
		return nil, "", fmt.Errorf("缺少下载参数")
	}
	// 下载地址：服务端给的 full_url 优先，没有就按 CDN 基址拼（官方实现的 fallback）。
	downloadURL := m.URL
	if downloadURL == "" {
		downloadURL = ilinkCDNURL + "/download?encrypted_query_param=" + url.QueryEscape(encParam)
	}
	data, _, err := downloadMediaWith(ctx, ilinkHTTP, downloadURL, nil, limit)
	if err != nil {
		return nil, "", err
	}
	if m.FileKey == "" {
		// 没有 aes_key 说明服务端给的是明文（少见，但官方实现有这条分支）。
		return data, m.MediaType, nil
	}
	key, err := parseILinkAESKey(m.FileKey)
	if err != nil {
		return nil, "", err
	}
	plain, err := decryptAESECB(data, key)
	if err != nil {
		return nil, "", fmt.Errorf("解密失败: %w", err)
	}
	return plain, m.MediaType, nil
}

// parseILinkAESKey 把 CDNMedia.aes_key 解成原始 16 字节 AES key。
//
// 线上有两种编码（官方实现的注释）：
//   - base64(raw 16 bytes)：图片（media 字段里的 aes_key）
//   - base64(hex string of 16 bytes)：文件 / 语音 / 视频（base64 解码后是 32 个 ASCII 十六进制字符）
func parseILinkAESKey(aesKeyBase64 string) ([]byte, error) {
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(aesKeyBase64))
	if err != nil {
		return nil, fmt.Errorf("aes_key 不是合法 base64: %w", err)
	}
	if len(decoded) == 16 {
		return decoded, nil
	}
	if len(decoded) == 32 {
		if raw, err := hex.DecodeString(string(decoded)); err == nil && len(raw) == 16 {
			return raw, nil
		}
	}
	return nil, fmt.Errorf("aes_key 必须是 16 字节或 32 字符 hex，实际 %d 字节", len(decoded))
}

// decryptAESECB 做 AES-128-ECB + PKCS7 去填充。
func decryptAESECB(ciphertext, key []byte) ([]byte, error) {
	if len(ciphertext) == 0 || len(ciphertext)%aes.BlockSize != 0 {
		return nil, fmt.Errorf("密文长度 %d 不是 16 的倍数", len(ciphertext))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	out := make([]byte, len(ciphertext))
	for i := 0; i < len(ciphertext); i += aes.BlockSize {
		block.Decrypt(out[i:i+aes.BlockSize], ciphertext[i:i+aes.BlockSize])
	}
	// PKCS7 去填充。
	pad := int(out[len(out)-1])
	if pad <= 0 || pad > aes.BlockSize || pad > len(out) {
		return nil, errors.New("填充不合法")
	}
	for _, b := range out[len(out)-pad:] {
		if int(b) != pad {
			return nil, errors.New("填充不合法")
		}
	}
	return out[:len(out)-pad], nil
}

// encryptAESECB 做 AES-128-ECB + PKCS7 填充（发送媒体时用）。
func encryptAESECB(plaintext, key []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	pad := aes.BlockSize - len(plaintext)%aes.BlockSize
	padded := make([]byte, len(plaintext)+pad)
	copy(padded, plaintext)
	for i := len(plaintext); i < len(padded); i++ {
		padded[i] = byte(pad)
	}
	out := make([]byte, len(padded))
	for i := 0; i < len(padded); i += aes.BlockSize {
		block.Encrypt(out[i:i+aes.BlockSize], padded[i:i+aes.BlockSize])
	}
	return out, nil
}

// aesECBPaddedSize 是 PKCS7 填充后的密文长度（getuploadurl 要它）。
func aesECBPaddedSize(n int) int { return ((n / aes.BlockSize) + 1) * aes.BlockSize }

// ---------- 发送 ----------

// Send 往一个微信用户发一条文本消息。
//
// **replyTo 是 context_token**（supervisor 从 Binding.LastMsgID 取出来传进来）：
// 微信不允许主动推送，没有 context_token 就发不出去——这里直接报错，而不是假装成功
// （官方实现同样是 fail-fast：不带 context_token 的 sendMessage 会被服务端静默丢弃）。
func (a ilinkAdapter) Send(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	to := strings.TrimSpace(target.ChatID)
	if to == "" {
		to = strings.TrimSpace(target.UserID)
	}
	if to == "" {
		return "", errors.New("bot/weixin: 缺少接收方")
	}
	ctxToken := strings.TrimSpace(replyTo)
	if ctxToken == "" {
		return "", errors.New("bot/weixin: 没有可用的 context_token（微信只能回复用户发来的消息，不能主动推送）")
	}
	if !ilinkOutboxReserve(ctxToken) {
		return ilinkOutboxQueue(ilinkOutboxKey(b, to), ilinkOutboxItem{Text: text})
	}
	id, err := ilinkSendTextRaw(ctx, b, to, ctxToken, text)
	if err != nil {
		ilinkOutboxRelease(ctxToken)
		return "", err
	}
	return id, nil
}

// ilinkSendTextRaw 发一条文本 sendmessage（不带 10 条/context_token 额度判断）。
func ilinkSendTextRaw(ctx context.Context, b Bot, to, ctxToken, text string) (string, error) {
	token := ilinkToken(b)
	if token == "" {
		return "", fmt.Errorf("bot/weixin: 缺少 bot_token，请先扫码登录")
	}
	clientID := "ccweb-" + randomID()
	req := ilinkSendMessageReq{
		Msg: ilinkOutboundMsg{
			FromUserID:   "",
			ToUserID:     to,
			ClientID:     clientID,
			MessageType:  2, // BOT
			MessageState: 2, // FINISH
			ContextToken: ctxToken,
			ItemList: []ilinkMessageItem{{
				Type:     1,
				TextItem: &ilinkTextItem{Text: text},
			}},
		},
		BaseInfo: ilinkBase(),
	}
	var resp ilinkSendMessageResp
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost, "ilink/bot/sendmessage", token, req, &resp); err != nil {
		return "", err
	}
	if err := ilinkRetErr(resp.Ret, resp.Errmsg); err != nil {
		// 空 errmsg 的 ret=-2 最常见的原因是 context_token 过期（见官方
		// describeSendMessageFailure）：给一句能照做的提示。
		var ae *ilinkAPIError
		if errors.As(err, &ae) && ae.Ret == -2 && ae.Errmsg == "" {
			return "", fmt.Errorf("%w（context_token 可能已过期，让用户先发一条消息即可恢复）", err)
		}
		return "", err
	}
	return clientID, nil
}

// SendMedia 实现 MediaAdapter：把一份图片 / 文件发回给微信用户。
//
// 微信只能回复用户发来的消息（context_token 在 replyTo 里），目标与 Send 同一
// 套寻址；上传与消息组装复用 sendILinkMedia。
func (a ilinkAdapter) SendMedia(ctx context.Context, b Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error) {
	to := strings.TrimSpace(target.ChatID)
	if to == "" {
		to = strings.TrimSpace(target.UserID)
	}
	if to == "" {
		return "", errors.New("bot/weixin: 缺少接收方")
	}
	if len(media.Data) == 0 {
		return "", errors.New("bot/weixin: 媒体内容为空")
	}
	name := strings.TrimSpace(media.Name)
	if name == "" {
		name = "image"
	}
	ctxToken := strings.TrimSpace(replyTo)
	if ctxToken == "" {
		return "", errors.New("bot/weixin: 没有可用的 context_token")
	}
	if !ilinkOutboxReserve(ctxToken) {
		return ilinkOutboxQueue(ilinkOutboxKey(b, to), ilinkOutboxItem{
			Media: &ilinkOutboxMedia{Data: append([]byte(nil), media.Data...), Name: name, MediaType: media.MediaType},
		})
	}
	id, err := sendILinkMedia(ctx, b, to, ctxToken, media.Data, name, media.MediaType)
	if err != nil {
		ilinkOutboxRelease(ctxToken)
		return "", err
	}
	return id, nil
}

// sendILinkMedia 上传一份本地字节到微信 CDN 并作为消息发出。
//
// 图片 / 视频 / 文件三种 media_type；返回 client_id。supervisor 通过
// ilinkAdapter.SendMedia 调用它，把回答里内嵌的工作区图片推回聊天。
func sendILinkMedia(ctx context.Context, b Bot, to, contextToken string, data []byte, name, mediaType string) (string, error) {
	token := ilinkToken(b)
	if token == "" {
		return "", fmt.Errorf("bot/weixin: 缺少 bot_token")
	}
	if strings.TrimSpace(contextToken) == "" {
		return "", errors.New("bot/weixin: 没有可用的 context_token")
	}
	// 媒体类型 → 上传 media_type：1=图片 2=视频 3=文件。
	uploadType := 3
	itemType := 4 // 文件
	switch {
	case strings.HasPrefix(mediaType, "image/"):
		uploadType, itemType = 1, 2
	case strings.HasPrefix(mediaType, "video/"):
		uploadType, itemType = 2, 5
	}
	// 随机 filekey / aeskey。
	fkBytes := make([]byte, 16)
	_, _ = rand.Read(fkBytes)
	filekey := hex.EncodeToString(fkBytes)
	aesKey := make([]byte, 16)
	_, _ = rand.Read(aesKey)
	rawMD5 := md5.Sum(data)
	cipherSize := aesECBPaddedSize(len(data))

	var up ilinkUploadResp
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost, "ilink/bot/getuploadurl", token, ilinkUploadReq{
		Filekey:     filekey,
		MediaType:   uploadType,
		ToUserID:    to,
		RawSize:     len(data),
		RawFileMD5:  hex.EncodeToString(rawMD5[:]),
		FileSize:    cipherSize,
		NoNeedThumb: true,
		AESKeyHex:   hex.EncodeToString(aesKey),
		BaseInfo:    ilinkBase(),
	}, &up); err != nil {
		return "", err
	}
	if err := ilinkRetErr(up.Ret, up.Errmsg); err != nil {
		return "", err
	}
	if up.UploadFullURL == "" && up.UploadParam == "" {
		return "", errors.New("bot/weixin: getuploadurl 没有返回上传地址")
	}
	cipher, err := encryptAESECB(data, aesKey)
	if err != nil {
		return "", err
	}
	uploadURL := up.UploadFullURL
	if uploadURL == "" {
		uploadURL = ilinkCDNURL + "/upload?encrypted_query_param=" + url.QueryEscape(up.UploadParam) + "&filekey=" + url.QueryEscape(filekey)
	}
	downloadParam, err := ilinkUploadToCDN(ctx, uploadURL, cipher)
	if err != nil {
		return "", err
	}
	// **aes_key 必须是 base64(32 个 hex 字符)**，不是 base64(raw 16 字节)：
	// 两种其实入站都能解，但出站官方实现只发前者；发 raw 字节客户端会显示灰块
	// （cc-connect #435 / wong2/weixin-agent-sdk#21 实测）。协议文档写的是
	// 「base64 编码的 AES 密钥」，官方插件实际做的是对 hex 字符串再 base64。
	aesKeyHex := hex.EncodeToString(aesKey)
	media := &ilinkCDNMedia{
		EncryptQueryParam: downloadParam,
		AESKey:            base64.StdEncoding.EncodeToString([]byte(aesKeyHex)),
		EncryptType:       1,
	}
	item := ilinkMessageItem{Type: itemType}
	switch itemType {
	case 2:
		// 图片项只放 media 与 mid_size；顶层 aeskey 若出现（即使是空串）会导致
		// 发送成功但微信端不显示/灰块（omitempty 保证空值不写进去）。
		item.ImageItem = &ilinkImageItem{Media: media, MidSize: len(cipher)}
	case 5:
		item.VideoItem = &ilinkVideoItem{Media: media, VideoSize: len(data)}
	default:
		item.FileItem = &ilinkFileItem{Media: media, FileName: name, Len: fmt.Sprintf("%d", len(data))}
	}
	clientID := "ccweb-" + randomID()
	var resp ilinkSendMessageResp
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost, "ilink/bot/sendmessage", token, ilinkSendMessageReq{
		Msg: ilinkOutboundMsg{
			ToUserID:     to,
			ClientID:     clientID,
			MessageType:  2,
			MessageState: 2,
			ContextToken: contextToken,
			ItemList:     []ilinkMessageItem{item},
		},
		BaseInfo: ilinkBase(),
	}, &resp); err != nil {
		return "", err
	}
	if err := ilinkRetErr(resp.Ret, resp.Errmsg); err != nil {
		return "", err
	}
	return clientID, nil
}

// ---------- 「正在输入」提示 ----------
//
// 微信 iLink 的流程：先 `ilink/bot/getconfig` 拿 typing_ticket（可缓存，但这里每次
// 等待开始取一次，失败不重试），再 `ilink/bot/sendtyping` 发 status=1 并每 5 秒续期，
// 回答发出前发 status=2 收尾。全程 best-effort：任何一步失败只记日志，绝不影响回答。

var (
	ilinkTypingKeepalive = 5 * time.Second
	ilinkTypingTimeout   = 10 * time.Second
)

type ilinkConfigResp struct {
	Ret          int    `json:"ret"`
	Errmsg       string `json:"errmsg"`
	TypingTicket string `json:"typing_ticket"`
}

type ilinkSimpleResp struct {
	Ret    int    `json:"ret"`
	Errmsg string `json:"errmsg"`
}

func ilinkTypingTicket(ctx context.Context, token, userID, contextToken string) (string, error) {
	body := map[string]any{
		"ilink_user_id": userID,
		"base_info":     ilinkBase(),
	}
	if strings.TrimSpace(contextToken) != "" {
		body["context_token"] = contextToken
	}
	var out ilinkConfigResp
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost, "ilink/bot/getconfig", token, body, &out); err != nil {
		return "", err
	}
	if err := ilinkRetErr(out.Ret, out.Errmsg); err != nil {
		return "", err
	}
	return strings.TrimSpace(out.TypingTicket), nil
}

func ilinkSendTyping(ctx context.Context, token, userID, ticket string, status int) error {
	var out ilinkSimpleResp
	if err := ilinkCall(ctx, ilinkHTTP, http.MethodPost, "ilink/bot/sendtyping", token, map[string]any{
		"ilink_user_id": userID,
		"typing_ticket": ticket,
		"status":        status,
		"base_info":     ilinkBase(),
	}, &out); err != nil {
		return err
	}
	return ilinkRetErr(out.Ret, out.Errmsg)
}

// ---------- 发送额度与内存 outbox ----------
//
// iLink 对同一条入站消息（同一个 context_token）大约只接受 10 次 `sendmessage`
// 调用，第 11 次被拒。超出部分放进内存队列，等用户在同一个聊天里发下一条消息
// （新 context_token）时再补发，行为对齐 dsh-im 的 reply-outbox。队列按
// botID+用户隔离；单类目上限 100 条 / 媒体总字节 50MB，超限返回明确错误。
const (
	ilinkReplyQuota     = 10
	ilinkOutboxMaxItems = 100
	ilinkOutboxMaxBytes = 50 << 20
	ilinkSlotTTL        = time.Hour
)

type ilinkOutboxMedia struct {
	Data      []byte
	Name      string
	MediaType string
}

type ilinkOutboxItem struct {
	Text  string
	Media *ilinkOutboxMedia
}

type ilinkSlot struct {
	count int
	at    time.Time
}

var ilinkOutbox = struct {
	mu      sync.Mutex
	sent    map[string]ilinkSlot
	pending map[string][]ilinkOutboxItem
}{
	sent:    map[string]ilinkSlot{},
	pending: map[string][]ilinkOutboxItem{},
}

func ilinkOutboxKey(b Bot, to string) string {
	return b.ID + "\x1f" + strings.TrimSpace(to)
}

func ilinkOutboxPruneLocked(now time.Time) {
	for k, slot := range ilinkOutbox.sent {
		if now.Sub(slot.at) > ilinkSlotTTL {
			delete(ilinkOutbox.sent, k)
		}
	}
}

func ilinkOutboxReserve(ctxToken string) bool {
	if ctxToken == "" {
		return false
	}
	now := time.Now()
	ilinkOutbox.mu.Lock()
	defer ilinkOutbox.mu.Unlock()
	if ilinkOutbox.sent == nil {
		ilinkOutbox.sent = map[string]ilinkSlot{}
	}
	ilinkOutboxPruneLocked(now)
	slot := ilinkOutbox.sent[ctxToken]
	if slot.count >= ilinkReplyQuota {
		return false
	}
	slot.count++
	slot.at = now
	ilinkOutbox.sent[ctxToken] = slot
	return true
}

func ilinkOutboxRelease(ctxToken string) {
	if ctxToken == "" {
		return
	}
	ilinkOutbox.mu.Lock()
	defer ilinkOutbox.mu.Unlock()
	if slot, ok := ilinkOutbox.sent[ctxToken]; ok {
		if slot.count > 0 {
			slot.count--
		}
		if slot.count <= 0 {
			delete(ilinkOutbox.sent, ctxToken)
		} else {
			ilinkOutbox.sent[ctxToken] = slot
		}
	}
}

func ilinkOutboxQueue(key string, item ilinkOutboxItem) (string, error) {
	ilinkOutbox.mu.Lock()
	defer ilinkOutbox.mu.Unlock()
	if ilinkOutbox.pending == nil {
		ilinkOutbox.pending = map[string][]ilinkOutboxItem{}
	}
	list := ilinkOutbox.pending[key]
	if len(list) >= ilinkOutboxMaxItems {
		return "", errors.New("bot/weixin: 待发送消息队列已满（等待用户下一条消息后再发）")
	}
	if item.Media != nil {
		total := len(item.Media.Data)
		for _, it := range list {
			if it.Media != nil {
				total += len(it.Media.Data)
			}
		}
		if total > ilinkOutboxMaxBytes {
			return "", errors.New("bot/weixin: 待发送文件总大小超过上限（等待用户下一条消息后再发）")
		}
	}
	ilinkOutbox.pending[key] = append(list, item)
	return "queued-" + randomID(), nil
}

// ilinkFlushPending 用新的 context_token 补发该用户之前的排队消息；额度再次用满
// 就留着等再下一条入站消息。返回第一个未发成功的原因（若有）。
func ilinkFlushPending(ctx context.Context, b Bot, to, ctxToken string) error {
	key := ilinkOutboxKey(b, to)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		ilinkOutbox.mu.Lock()
		list := ilinkOutbox.pending[key]
		var item ilinkOutboxItem
		if len(list) == 0 {
			delete(ilinkOutbox.pending, key)
			ilinkOutbox.mu.Unlock()
			return nil
		}
		item = list[0]
		ilinkOutbox.mu.Unlock()
		if !ilinkOutboxReserve(ctxToken) {
			return nil // 新 token 的额度也用完了，剩下的等用户再发一条
		}
		var err error
		if item.Media != nil {
			_, err = sendILinkMedia(ctx, b, to, ctxToken, item.Media.Data, item.Media.Name, item.Media.MediaType)
		} else {
			_, err = ilinkSendTextRaw(ctx, b, to, ctxToken, item.Text)
		}
		if err != nil {
			ilinkOutboxRelease(ctxToken)
			return err
		}
		ilinkOutbox.mu.Lock()
		if list := ilinkOutbox.pending[key]; len(list) > 0 {
			ilinkOutbox.pending[key] = list[1:]
		}
		ilinkOutbox.mu.Unlock()
	}
}

// StartTyping 实现 TypingAdapter：等待模型回答期间显示「正在输入」。
func (a ilinkAdapter) StartTyping(b Bot, target SendTarget, replyToken, _ string) func() {
	token := ilinkToken(b)
	user := strings.TrimSpace(target.ChatID)
	if token == "" || user == "" {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		cfgCtx, cfgCancel := context.WithTimeout(ctx, ilinkTypingTimeout)
		ticket, err := ilinkTypingTicket(cfgCtx, token, user, replyToken)
		cfgCancel()
		if err != nil || ticket == "" {
			if err != nil && ctx.Err() == nil {
				log.Printf("微信输入状态取票失败（%s）: %v", b.Label, err)
			}
			return
		}
		sendCtx, sendCancel := context.WithTimeout(ctx, ilinkTypingTimeout)
		err = ilinkSendTyping(sendCtx, token, user, ticket, 1)
		sendCancel()
		if err != nil {
			if ctx.Err() != nil {
				// 启动请求飞在路上时就被 stop 了：服务端可能已经收到 status=1，
				// 补一条 status=2，别让「正在输入」永远挂着。
				stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
				_ = ilinkSendTyping(stopCtx, token, user, ticket, 2)
				stopCancel()
				return
			}
			log.Printf("微信输入状态发送失败（%s）: %v", b.Label, err)
			return
		}
		ticker := time.NewTicker(ilinkTypingKeepalive)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
				_ = ilinkSendTyping(stopCtx, token, user, ticket, 2)
				stopCancel()
				return
			case <-ticker.C:
				tickCtx, tickCancel := context.WithTimeout(ctx, ilinkTypingTimeout)
				if err := ilinkSendTyping(tickCtx, token, user, ticket, 1); err != nil && ctx.Err() == nil {
					log.Printf("微信输入状态续期失败（%s）: %v", b.Label, err)
				}
				tickCancel()
			}
		}
	}()
	var once sync.Once
	return func() { once.Do(cancel) }
}

// ilinkUploadToCDN 把密文 POST 到 CDN，返回响应头里的 x-encrypted-param（下载凭证）。
func ilinkUploadToCDN(ctx context.Context, uploadURL string, cipher []byte) (string, error) {
	resp, err := doRetry(ctx, ilinkHTTP, func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, uploadURL, bytes.NewReader(cipher))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		return req, nil
	})
	if err != nil {
		return "", fmt.Errorf("bot/weixin: CDN 上传失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("bot/weixin: CDN 上传失败（%s）", resp.Status)
	}
	param := resp.Header.Get("x-encrypted-param")
	if param == "" {
		return "", errors.New("bot/weixin: CDN 上传成功但没有返回 x-encrypted-param")
	}
	return param, nil
}
