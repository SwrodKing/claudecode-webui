package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/settings"
)

// handleGetSettings 返回脱敏后的配置（密钥不回传）。
func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	pub := s.d.Settings.Public()
	pub.TimelineActive = s.timelineActive()
	pub.TerminalActive = s.terminalActive()
	writeJSON(w, pub)
}

// applySettings 是所有设置写路径的共用入口：`Settings.Apply` + 按需广播。
//
// **内容没变就不推**：前端有些地方会保存一份与当前完全相同的配置（重复点「保存」、
// 切回原档位）。这时推出去等于让所有在线设备白拉一遍 `/api/settings`。比较的是
// `Public()`（脱敏后的那份），密钥换了掩码跟着变，照样能认出来。
//
// **但它挡不住「连着改好几次」**：字号 16→17→18 是三次不同内容、三次推送。
// 这是可接受的——推送只带信号，前端收到就是一次轻量 GET，而步进按钮本来就是
// 用户手动点的低频动作（`App.tsx` 的快捷键连按也一样）。
//
// 广播本身由 `BroadcastSettingsChanged` 发，载荷只有信号——设置里含密钥掩码，
// 推送里再抄一份就是两份会漂移的掩码规则。
func (s *Server) applySettings(p settings.Patch) (settings.Public, error) {
	before := s.d.Settings.Public()
	before.TimelineActive = s.timelineActive()
	before.TerminalActive = s.terminalActive()
	pub, err := s.d.Settings.Apply(p)
	if err != nil {
		return pub, err
	}
	// 转录保留期还要同步进 claude 的用户级 settings.json：`--settings` 只作用于我们
	// 起的进程，用户自己开终端跑 `claude` 的那个看不到它、会退回 CLI 默认的 30 天，
	// 而 sweep 是**全局**的——它会把 ccweb 的转录一起按 30 天删掉。
	// 写失败只影响「终端裸跑的那条路」，不能让面板上的保存失败（见 applyUserRetention）。
	if p.CleanupPeriodDays != nil {
		if err := applyUserRetention(s.d.Cfg.ClaudeHome, *p.CleanupPeriodDays); err != nil {
			// 只记一条：面板上的值已经落进我们自己的 settings.json，会话照常按
			// `--settings` 跑。写不进去的后果仅是「终端里裸跑 claude 仍按 30 天」。
			s.log.Printf("同步 claude 用户级 settings.json 失败（终端里直接跑 claude 仍按 CLI 默认保留期）: %v", err)
		}
	}
	// 提交 / PR 署名同理：`--settings` 只作用于我们起的进程，终端里裸跑的 claude
	// 看不到它、会照旧带 `Co-Authored-By`。写失败同样只记一条。
	if p.CommitAttribution != nil {
		if err := applyUserAttribution(s.d.Cfg.ClaudeHome, *p.CommitAttribution); err != nil {
			s.log.Printf("同步 claude 用户级 settings.json 失败（终端里直接跑 claude 仍按 CLI 默认署名）: %v", err)
		}
	}
	// 用量统计的开关同时活在两处：settings.json（持久化、跨重启）与
	// usagestat.Store（运行期要不要扫描）。只写前者的话，用户打开开关之后
	// 后台循环仍然按关闭状态空转，界面会一直停在「还没统计」。
	if p.UsageStatsEnabled != nil && s.d.Usage != nil && *p.UsageStatsEnabled != before.UsageStatsEnabled {
		if err := s.d.Usage.SetEnabled(*p.UsageStatsEnabled); err != nil {
			return pub, err
		}
		// 刚打开就扫一轮，别让用户等到下一个周期。
		if *p.UsageStatsEnabled {
			s.ScanUsageAsync()
		}
	}
	// 生图模型（或提供商/模型列表）变了就同步内置生图 MCP 的注册状态：
	// 选了模型才写进 claude 的配置，清掉就摘除。失败只记日志，不影响设置保存。
	if (p.ImageGen != nil || p.Providers != nil) && s.d.Mcp != nil {
		if err := s.EnsureImageMCP(); err != nil {
			s.log.Printf("同步内置生图 MCP 失败: %v", err)
		}
	}
	// 时间线开关变了就同步 MCP 注册状态：开启才写进 claude 配置，关闭就摘掉。
	if p.TimelineEnabled != nil && s.d.Mcp != nil {
		if err := s.EnsureTimelineMCP(); err != nil {
			s.log.Printf("同步内置时间线 MCP 失败: %v", err)
		}
	}
	// 持久终端开关变了就同步 MCP 注册状态：开启才写进 claude 配置，关闭就摘掉。
	if p.TerminalEnabled != nil && s.d.Mcp != nil {
		if err := s.EnsureTerminalMCP(); err != nil {
			s.log.Printf("同步内置持久终端 MCP 失败: %v", err)
		}
	}
	pub.TimelineActive = s.timelineActive()
	pub.TerminalActive = s.terminalActive()
	if !reflect.DeepEqual(before, pub) {
		s.BroadcastSettingsChanged()
	}
	return pub, nil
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

	pub, err := s.applySettings(patch)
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
// 默认权限**不再跟着开关收敛**：两份默认现在各存各的（沙箱开一份、关一份，见
// settings.DefaultPermissionMode*），切开关只挑用哪一份，不改任何一份。
//
// 以前是合一并且在这里收敛的（`manager.ResolveDefaultPermissionMode`），代价是
// 用户的选择会被吃掉：关一次沙箱再打开，落在另一套里的档位全变成回落值；而且
// 「没设过」与「设成了回落值」分不开，全新部署的默认值也就不由设置说了算。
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
	pub, err := s.applySettings(settings.Patch{SandboxEnabled: &req.Enabled})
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
	pub, err := s.applySettings(settings.Patch{ProxyURL: &req.ProxyURL, NpmMirror: req.NpmMirror})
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
