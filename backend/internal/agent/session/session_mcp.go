// MCP 的 OAuth 授权与状态查询（控制请求转发，凭据由 claude 自己管）。
package session

import (
	"encoding/json"
	"errors"
	"fmt"

	"ccweb/backend/internal/agent/protocol"
)

// MCPAuth 是一次 MCP 授权请求的结果。
type MCPAuth struct {
	// AuthURL 是要交给浏览器打开的授权页；空表示 CLI 没给出可用的 URL。
	AuthURL string `json:"auth_url"`
	// CallbackPort 非零表示 CLI 自己监听了本机这个端口等回调（我们没给 redirectUri）。
	// NAS 上这条基本用不了：localhost 指的是 NAS，浏览器在另一台机器。
	CallbackPort int `json:"callback_port,omitempty"`
	// RedirectScheme 是 CLI 对回调地址的分类：custom / localhost 之类，只用于展示。
	RedirectScheme string `json:"redirect_scheme,omitempty"`
	// State 是 CLI 生成的防伪串，回调时会原样回来。网关按它找回「这次授权属于哪条
	// 会话」，所以回调页不必依赖发起方的浏览器（授权常常在手机上完成）。
	State string `json:"state,omitempty"`
}

// MCPAuthenticate 发起一次远程 MCP 的 OAuth 授权，返回浏览器要打开的地址。
//
// redirectURI 由调用方给（网关按本次请求的通道算出来，见 gateway.mcpCallbackURL）：
// 只有走我们自己的 SPA 回调页，才能既在 unix 通道（baseurl 前缀）又在 TCP 通道
// （根路径）下工作。**不给 redirectURI 时 CLI 会自己监听 localhost**，那条路在
// NAS 部署下收不到回调——浏览器根本不在 NAS 上。
//
// 回包必须等：拿到 authURL 才算这次授权真的开始了；等不到就说明 CLI 连授权服务器
// 都握不上手，界面要立刻看到原因，而不是转半天圈。
func (s *Session) MCPAuthenticate(serverName, redirectURI string) (MCPAuth, error) {
	if serverName == "" {
		return MCPAuth{}, errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcpauth")
	resp, err := s.request(protocol.MCPAuthenticate(id, serverName, redirectURI), id, MCPAuthTimeout)
	if err != nil {
		return MCPAuth{}, err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return MCPAuth{}, fmt.Errorf("session: 发起 MCP 授权失败: %s", mcpErrorText(resp))
	}
	var payload struct {
		AuthURL        string `json:"authUrl"`
		CallbackPort   int    `json:"callbackPort"`
		RedirectScheme string `json:"redirectScheme"`
		State          string `json:"state"`
	}
	if len(resp.payload) > 0 {
		_ = json.Unmarshal(resp.payload, &payload)
	}
	if payload.AuthURL == "" {
		return MCPAuth{}, errors.New("session: claude 没有返回授权地址")
	}
	return MCPAuth{
		AuthURL:        payload.AuthURL,
		CallbackPort:   payload.CallbackPort,
		RedirectScheme: payload.RedirectScheme,
		State:          payload.State,
	}, nil
}

// MCPSubmitOAuthCallback 把浏览器回调地址（含 code 与 state）交给 CLI 换 token。
//
// state 由 CLI 自己校验（实测传错 state 时它回 "belongs to a different sign-in
// attempt"），所以这里原样转发，不解读、也不缓存。
func (s *Session) MCPSubmitOAuthCallback(serverName, callbackURL string) error {
	if serverName == "" || callbackURL == "" {
		return errors.New("session: serverName / callbackUrl 为空")
	}
	id := s.nextControlID("mcpcb")
	resp, err := s.request(protocol.MCPCallbackURL(id, serverName, callbackURL), id, MCPAuthTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 提交 MCP 回调失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPClearAuth 清除某个服务的授权（登出）。
func (s *Session) MCPClearAuth(serverName string) error {
	if serverName == "" {
		return errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcplogout")
	resp, err := s.request(protocol.MCPClearAuth(id, serverName), id, ModeTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 清除 MCP 授权失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPReconnect 让 CLI 重新连接一个 MCP 服务。
//
// 授权成功之后必须调它，否则状态仍是 needs-auth（状态是连接时算的，不会因为
// 拿到了新 token 就自己重连）。
func (s *Session) MCPReconnect(serverName string) error {
	if serverName == "" {
		return errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcpreconnect")
	resp, err := s.request(protocol.MCPReconnect(id, serverName), id, MCPReconnectTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 重连 MCP 服务失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPStatus 查这个会话里各 MCP 服务的连接状态。
//
// 返回的是 CLI 视角的权威答案（status 字段：connected / needs-auth / failed /
// pending），比设置页自己 POST 一帧 initialize 的探测准得多——那只能回答「地址
// 通不通」，回答不了「授权过没有」。
func (s *Session) MCPStatus() ([]MCPStatusEntry, error) {
	id := s.nextControlID("mcpstatus")
	resp, err := s.request(protocol.MCPStatus(id), id, MCPAuthTimeout)
	if err != nil {
		return nil, err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return nil, fmt.Errorf("session: 查询 MCP 状态失败: %s", mcpErrorText(resp))
	}
	var payload struct {
		MCPServers []MCPStatusEntry `json:"mcpServers"`
	}
	if len(resp.payload) > 0 {
		if err := json.Unmarshal(resp.payload, &payload); err != nil {
			return nil, fmt.Errorf("session: 解析 MCP 状态失败: %w", err)
		}
	}
	return payload.MCPServers, nil
}

// MCPStatusEntry 是 mcp_status 返回的一条。
//
// 只保留界面上要用的字段：name / status / error / serverInfo / tools。
// status 的取值见 MCPStatusConnected 那几个常量。
type MCPStatusEntry struct {
	Name       string            `json:"name"`
	Status     string            `json:"status"`
	Error      string            `json:"error,omitempty"`
	Scope      string            `json:"scope,omitempty"`
	Source     string            `json:"source,omitempty"`
	ServerInfo map[string]string `json:"serverInfo,omitempty"`
	Tools      []struct {
		Name string `json:"name"`
	} `json:"tools,omitempty"`
}

// status 取值（CLI 侧的原话，2.1.333 实测）。
const (
	MCPStatusConnected = "connected"
	MCPStatusNeedsAuth = "needs-auth"
	MCPStatusFailed    = "failed"
	MCPStatusPending   = "pending"
)

// mcpErrorText 取回包里的原因，兜底给一句人话（空原因是排查时最没用的东西）。
func mcpErrorText(resp controlResponse) string {
	if resp.errText != "" {
		return resp.errText
	}
	return "claude 没有说明原因"
}
