package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/settings"
)

// handleGetSettings 返回脱敏后的配置（密钥不回传）。
func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.d.Settings.Public())
}

// handlePutSettings 局部更新配置。
//
// 提供商数组是「整体替换」语义；其中某个提供商的密钥留空表示沿用已保存的值，
// 清除必须显式 clear_key——否则「只改模型列表」的保存会把密钥抹掉。
//
// TCP 端口/开关不一样：它们是监听状态，必须**先 bind 成功再落盘**。否则开关
// 写进 settings.json 却监听失败，下次启动还是坏的，用户也不知道该改哪里。
func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var patch settings.Patch
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&patch); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}

	// 只有请求真的碰了 TCP 设置才动监听：其它页面的保存不该因为
	// 「上次端口没绑上」被连带报错。Access 页每次都会带上这两个字段，
	// 所以它按保存键本身就能重试失败的监听。
	//
	// 串行化整段「监听调整 + 落盘」：两个标签页同时保存时，监听和
	// settings.json 不能各自保留不同请求的结果。
	touchingTCP := patch.TCPEnabled != nil || patch.TCPPort != nil
	if touchingTCP {
		s.tcpOpMu.Lock()
		defer s.tcpOpMu.Unlock()
	}

	prevPort, prevListening, _ := s.TCPStatus()
	listened := false
	disabling := false

	if touchingTCP {
		cur := s.d.Settings.Get()
		enabled := cur.TCPEnabled
		if patch.TCPEnabled != nil {
			enabled = *patch.TCPEnabled
		}
		port := cur.TCPPort
		if patch.TCPPort != nil {
			port = *patch.TCPPort
		}
		if !settings.ValidTCPPort(port) {
			writeErr(w, fmt.Sprintf("TCP 端口必须在 %d–%d 之间", settings.MinTCPPort, settings.MaxTCPPort), http.StatusBadRequest)
			return
		}
		// 密码与开关在同一个补丁里时以补丁为准（Apply 里还会真正哈希）。
		hasPassword := cur.TCPPasswordHash != ""
		if patch.TCPPassword != nil && *patch.TCPPassword != "" {
			if err := authz.ValidatePassword(*patch.TCPPassword); err != nil {
				writeErr(w, "访问密码不符合要求："+err.Error(), http.StatusBadRequest)
				return
			}
			hasPassword = true
		}
		if enabled && !hasPassword {
			writeErr(w, "开启端口访问前请先设置访问密码", http.StatusBadRequest)
			return
		}
		if enabled {
			if !prevListening || prevPort != port {
				if err := s.ListenTCP(port); err != nil {
					// 保存前真的 bind 一次：端口被别的程序占用时直接 400，
					// 设置不落盘、旧监听也不受影响。
					writeErr(w, "TCP 端口无法监听（可能已被其它程序占用）："+err.Error(), http.StatusBadRequest)
					return
				}
				listened = true
			}
		} else {
			// 关闭端口访问：落盘成功后才真正断开（见下面）。
			disabling = true
		}
	}

	pub, err := s.d.Settings.Apply(patch)
	if err != nil {
		if listened {
			if prevListening && prevPort > 0 {
				_ = s.ListenTCP(prevPort)
			} else {
				s.CloseTCP()
			}
		}
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}

	if disabling {
		// 只关监听与已有连接，**不清登录会话**：关闭期间一个请求都进不来
		// （listener 已经 detach），会话留着没有任何暴露面；而清掉的话，
		// 用户「关一下再开」（换端口、排查问题）就得在每台设备上重新输密码。
		// 真要踢人请改访问密码——令牌指纹就是密码摘要，改了立刻全部失效。
		// 已有连接再活 500ms——足够让「保存成功」的响应送出去。
		// 先摘状态再延迟关旧 server，能避免「关掉后立刻重开」被误杀。
		if prevListening {
			s.StopTCPGracefully(500 * time.Millisecond)
		}
	}
	writeJSON(w, pub)
}

// providerRef 是「用存储里的 provider」或「用一组临时参数」的联合入参。
type providerRef struct {
	ProviderID string `json:"provider_id"`
	BaseURL    string `json:"base_url"`
	APIKey     string `json:"api_key"`
	// Auth 是密钥的发送方式（x-api-key / bearer）；空值按 x-api-key 处理。
	Auth       string `json:"auth"`
	ModelsPath string `json:"models_path"`
}

// resolve 返回要操作的 provider：优先用存储中的 id，否则用请求里的临时参数。
func (s *Server) resolve(ref providerRef) (settings.Provider, bool) {
	if ref.ProviderID != "" {
		if p, ok := s.d.Settings.Get().Provider(ref.ProviderID); ok {
			// 允许用未保存的地址/密钥/路径覆盖（表单还没保存时也能测）
			if ref.BaseURL != "" {
				p.BaseURL = ref.BaseURL
			}
			if ref.APIKey != "" {
				p.APIKey = ref.APIKey
			}
			if ref.Auth != "" {
				p.Auth = settings.NormalizeAuth(ref.Auth)
			}
			if ref.ModelsPath != "" {
				p.ModelsPath = ref.ModelsPath
			}
			return p, true
		}
		return settings.Provider{}, false
	}
	return settings.Provider{
		ID:         "draft",
		Name:       "draft",
		BaseURL:    ref.BaseURL,
		APIKey:     ref.APIKey,
		Auth:       settings.NormalizeAuth(ref.Auth),
		ModelsPath: ref.ModelsPath,
	}, true
}

// handleFetchModels 拉取某个提供商的可用模型列表。
func (s *Server) handleFetchModels(w http.ResponseWriter, r *http.Request) {
	var ref providerRef
	if r.ContentLength > 0 {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&ref); err != nil {
			writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
			return
		}
	}
	p, ok := s.resolve(ref)
	if !ok {
		writeErr(w, "提供商不存在", http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), settings.ProbeTimeout)
	defer cancel()
	writeJSON(w, settings.FetchModels(ctx, p))
}

type verifyModelReq struct {
	providerRef
	Model string `json:"model"`
}

// handleVerifyModel 验证单个模型名（用于手动录入时确认可用性）。
func (s *Server) handleVerifyModel(w http.ResponseWriter, r *http.Request) {
	var req verifyModelReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	p, ok := s.resolve(req.providerRef)
	if !ok {
		writeErr(w, "提供商不存在", http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), settings.ProbeTimeout)
	defer cancel()
	writeJSON(w, settings.VerifyModel(ctx, p, req.Model))
}

// handleTestProvider 测试一个提供商的连通性。
func (s *Server) handleTestProvider(w http.ResponseWriter, r *http.Request) {
	var ref providerRef
	if r.ContentLength > 0 {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&ref); err != nil {
			writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
			return
		}
	}
	p, ok := s.resolve(ref)
	if !ok {
		writeErr(w, "提供商不存在", http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), settings.ProbeTimeout)
	defer cancel()
	writeJSON(w, settings.Probe(ctx, p))
}

type proxyReq struct {
	ProxyURL string `json:"proxy_url"`
	// NpmMirror 与代理同一条命（都是子进程环境变量），所以走同一个接口、同一次重启。
	// 缺省（nil）= 不改：老前端只带 proxy_url 时不该把镜像源重置成默认值。
	NpmMirror *string `json:"npm_mirror"`
}

// sandboxReq 是命令沙箱开关的保存请求。
//
// **只带这一个字段**，不走 PUT /api/settings：那条路是所有设置页共用的，它绝不能
// 顺手重启会话（改个字号、改个语言都重启一遍是灾难）。沙箱开关是特例——它是
// claude 的进程启动参数，改完不换进程的话，界面上写着「关闭」而正在跑的那几条
// 照样免审批执行命令，比少一个功能更糟。
type sandboxReq struct {
	Enabled bool `json:"enabled"`
	// Restart 缺省（nil）= 重开会话，显式 false 才是「只保存、不动会话」。
	//
	// 用指针是刻意的反向默认：这条接口存在的理由就是「开关必须落到进程上」，
	// 忘了带这个字段的调用方应该得到正确行为（重开），而不是一个屏幕与进程
	// 各说各话的状态。零值 false 当默认的话，任何漏传都会静默退化成错误的那一种。
	Restart *bool `json:"restart"`
}

// handleApplySandbox 保存命令沙箱开关，并按新配置重启全部 claude 会话。
//
// 与改代理同一条路（`restartAllSessions`）：沙箱配置是 claude 的**进程启动参数**
// （`--settings` 里的 sandbox 段），没有控制请求能改它。
//
// 默认权限跟着收敛**只在必要时**：两套档位集合不一样（见 manager.sandboxFor 与
// lib/permissionModes），关掉沙箱后留着 `workspaceEdit` 的话，它不在「原生那套」
// 里，权限菜单只能显示一个回落值，而下次新建会话仍按它起——成了「工作区内修改
// 却没有沙箱」的怪档。但**两套都有的档位不许动**：用户显式选了「计划」，切一下
// 沙箱就被改成「工作区内修改」，那是把他的选择吃掉了。
func (s *Server) handleApplySandbox(w http.ResponseWriter, r *http.Request) {
	var req sandboxReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	// 打开前必须真的能用：缺 bubblewrap 时 CLI 会拒绝启动（Sandbox required but
	// unavailable），此时把开关落成 true 等于让下一次新建会话直接失败。
	if req.Enabled && s.d.Sandbox != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		st := s.d.Sandbox.Probe(ctx)
		cancel()
		if !st.Available {
			writeErr(w, "命令沙箱依赖不可用，请先在「设置 → 部署」里安装", http.StatusBadRequest)
			return
		}
	}
	perm := manager.ResolveDefaultPermissionMode(s.d.Settings.Get().PermissionMode, req.Enabled)
	pub, err := s.d.Settings.Apply(settings.Patch{
		SandboxEnabled: &req.Enabled,
		PermissionMode: &perm,
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	var warnings []string
	if req.Restart == nil || *req.Restart {
		warnings = s.restartAllSessions()
	}
	writeJSON(w, map[string]any{
		"settings": pub,
		"sessions": s.d.Manager.List(),
		"warning":  strings.Join(warnings, "; "),
	})
}

// handleApplyProxy 保存「加速」页的设置（HTTP 代理 + npm 镜像源）并重启全部 claude 会话。
//
// 两者都是**进程启动时的环境变量**（`HTTPS_PROXY` / `npm_config_registry`），改完
// 必须换进程才能实时生效；这里先关掉所有会话，再按**原对话 id** 逐个恢复
// （有转录 `--resume`、没转录 `StartFresh`）。
// 前端拿到响应里的 sessions 后直接切换，不必等 WS 重连兜底。
func (s *Server) handleApplyProxy(w http.ResponseWriter, r *http.Request) {
	var req proxyReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	pub, err := s.d.Settings.Apply(settings.Patch{ProxyURL: &req.ProxyURL, NpmMirror: req.NpmMirror})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}

	warnings := s.restartAllSessions()
	writeJSON(w, map[string]any{
		"settings": pub,
		"sessions": s.d.Manager.List(),
		"warning":  strings.Join(warnings, "; "),
	})
}

// restartAllSessions 把所有存活会话按**原对话 id** 重起一遍，返回失败原因。
//
// 触发它的都是「进程启动参数改了」这一类：代理、命令沙箱、claude 版本。
// 三条口径必须一起守住（与 4.4 的三段防线同源）：
//   - **不能换掉对话 id**（约定 16）：前端 activeId、草稿、待发送队列、
//     conversations.json 都按它匹配；
//   - 有转录 → 只能 `--resume`；失败就如实报 warning，不能换个新 uuid 顶上去
//     （那等于把用户的上下文整段丢掉）；
//   - 没转录的空对话 → `--resume` 必然失败（CLI 回 No conversation found），
//     用 `StartFresh` 按**同一个 id** 起全新会话。以前这里兜底用的是 `Ensure`：
//     它按 cwd 走、内部 newUUID() 造新 id，等于把空对话换了一条。
//
// 模式与权限档位都跟着对话走：两者都是启动参数，重开时不按各自记录的那一份起，
// 「改了个代理」就会把用户选好的极简静默换成标准、把「仅查看」换成能写文件的。
func (s *Server) restartAllSessions() []string {
	infos := s.d.Manager.List()
	for _, info := range infos {
		_ = s.d.Manager.Close(info.ID)
	}
	warnings := make([]string, 0, 1)
	for _, info := range infos {
		mode := s.conversationMode(info.ID, info.Mode)
		// 权限档位比模式更要紧：沙箱配置是它推导出来的（见 conversationPermissionMode）。
		permMode := s.conversationPermissionMode(info.ID, info.PermissionMode)
		// 模型也按这条对话自己的那份重开：全局 Selected 只决定新建会话，
		// 按它重开会把用户为每条对话选好的模型一起换掉。
		ref := s.conversationModelRef(info.ID, manager.ModelRef{
			Provider: info.Provider,
			Model:    info.Model,
			Effort:   info.Effort,
			Set:      info.Model != "",
		})
		if s.hasTranscript(info.ID) {
			if _, err := s.d.Manager.ResumeWithModel(info.ID, info.Cwd, ref, permMode, mode); err != nil {
				warnings = append(warnings, info.Cwd+": "+err.Error())
			}
			continue
		}
		if _, err := s.d.Manager.StartFreshWithModel(info.ID, info.Cwd, ref, permMode, mode); err != nil {
			warnings = append(warnings, info.Cwd+": "+err.Error())
		}
	}
	// 每条对话在侧栏里那一行的 live/state 都翻过一次（先关再起），别的设备不推就
	// 一直停在旧值上。只在真的动过会话时才推：没有存活会话时这里什么都没变。
	if len(infos) > 0 {
		s.BroadcastConversationsChanged()
	}
	return warnings
}
