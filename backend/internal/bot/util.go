// 小工具：JSON、随机 id、截断。
package bot

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// ErrAuth 表示平台明确拒绝了这份凭据（AppID / Secret 不对、应用没开对应权限、
// 会话被平台判无效）。它和「网络抖了一下」是两回事：重试一万次也不会好，
// supervisor 见到它就不再重连，让用户去改配置。
//
// 适配器必须**显式**用它包住这类错误（`fmt.Errorf("...: %w", ErrAuth)`），
// 不要指望上层去认错误文本——那条路上踩过坑（见 supervisor.isFatalAuth）。
var ErrAuth = errors.New("bot: 平台拒绝了这份凭据")

// errNoCredentials 是「这条机器人还没有凭据」（还没扫码绑定 / 没填）。
//
// **Unwrap 到 ErrAuth**：supervisor 见到就不重连（等用户去扫码或填写），
// 但 Error() 只有一句给用户看的话——不叠「平台拒绝了这份凭据」那层前缀：
// 那句话说的是「平台拒了」，而这里根本不是平台拒的，是我们还没拿到凭据。
// 卡片上原样显示 Error()，所以文案要直接是「怎么办」。
type errNoCredentials struct{ msg string }

func (e errNoCredentials) Error() string { return e.msg }
func (e errNoCredentials) Unwrap() error { return ErrAuth }

// noCredentials 返回「这条机器人还没有凭据」的错误（按平台给不同的下一步）。
func noCredentials(platform string) error {
	switch platform {
	case PlatformWeixin:
		return errNoCredentials{msg: "还没有扫码登录，点「扫码登录」即可"}
	case PlatformTelegram:
		return errNoCredentials{msg: "还没有填 Bot Token"}
	}
	return errNoCredentials{msg: "还没有凭据，点「扫码绑定」或手工填写即可"}
}

// withAuth 在「平台明确拒绝」时把 ErrAuth 挂到错误链上，其它状态码原样返回。
//
// 401/403 是凭据不对；400 不能一概算——钉钉注册连接对参数错也回 400，
// 那种是配置写错了（同样重试无用），所以按调用点决定要不要单独包。
func withAuth(err error, status int) error {
	if status == 401 || status == 403 {
		return fmt.Errorf("%w: %w", ErrAuth, err)
	}
	return err
}

func marshalJSON(v any) ([]byte, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

// decodeJSON 解析一份文件；空文件当作空对象，不是错误。
func decodeJSON(b []byte, v any) error {
	if len(b) == 0 {
		return nil
	}
	if err := json.Unmarshal(b, v); err != nil {
		return err
	}
	return nil
}

func randomID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// truncate 按 rune 截断，并标出省略号（进对话气泡的文本）。
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// parseTime 解析平台上以毫秒时间戳下发的字段（字符串或数字两种都见过）。
func parseTime(raw string) time.Time {
	if raw == "" {
		return time.Time{}
	}
	var ms int64
	if _, err := fmt.Sscanf(raw, "%d", &ms); err != nil || ms <= 0 {
		return time.Time{}
	}
	return time.UnixMilli(ms)
}
