package gateway

import "ccweb/backend/internal/mcp"

// SessionToolRules 按「用户级配置里现在到底有哪些内置服务」算一套会话工具规则。
//
// 三条内置服务（内置搜索 / 内置增强 `ccweb` / 内置浏览器）共用这一份：谁真的在配置里就放行谁
// 的工具、顺带禁掉会被它抢选择的原生工具，不在就一条都不加。放行一个不存在的工具只是
// 一条空规则，但**把内置的 WebSearch/WebFetch 禁掉却换不上任何搜索工具**会让模型彻底
// 丧失联网能力——这正是这组规则必须「看见才加」的原因。
//
// `user` 是 `mcp.Manager.List` 的用户级列表，**里面含「停用暂存」的条目**（`Disabled`
// 为 true，界面要能看到并重新启用）。停用的服务已经被摘出 claude 的配置，会话根本连不上，
// 所以这里必须把它们当成不存在：只看「列表里有这一条」的话，用户在 MCP 页停用内置搜索
// 之后就变成「搜索没了、内置的也被挡了」——一条工具都不剩。
//
// **判断条件只有「这条服务在不在配置里」**：内置搜索不再看「有没有密钥」——
// 没配密钥时它照样注册（免费引擎兜底），唯一能摘掉它的是 MCP 页的「停用」。
// 所以这里必须按 `Disabled` 过滤，不能按密钥过滤。
func SessionToolRules(user []mcp.Server) (allow, deny []string) {
	for _, srv := range user {
		// 只认用户级的那几条：项目级 `.mcp.json` 里可以有同名服务（命令完全不同），
		// 放行它等于给一个我们不认识的进程开免审批。
		if srv.Disabled || srv.Scope != mcp.ScopeUser {
			continue
		}
		switch srv.Name {
		case SearchMCPServer:
			a, d := SearchToolRules()
			allow = append(allow, a...)
			deny = append(deny, d...)
		case CcwebMCPServer:
			// ccweb 自己的通用工具（自动化任务三个 + 交付文件声明）：注册了才放行
			// （同样是为了不每建一条提醒、每交付一次就弹一次审批）。
			allow = append(allow, CcwebToolRules()...)
		case BrowserMCPServer:
			// 内置浏览器的十个工具：每一步点击都弹审批的话，用户只会去切「跳过权限」，
			// 那等于把所有工具一起放开。收尾靠工具描述里的 browser_close 契约。
			allow = append(allow, BrowserToolRules()...)
		case OfficeMCPServer:
			// 内置 Office 的五个工具（渲染 / 转格式 / 重算 / 生成 / 自述）：它们只
			// 读写当前工作区内的文件、临时产物落运行时目录（路径围栏见
			// cmd/ccweb/mcpoffice.go），因此预放行。
			// 这一条只在运行时真的装好之后才出现在列表里（EnsureOfficeMCP 决定）。
			allow = append(allow, OfficeToolRules()...)
		case ImageMCPServer:
			// 内置生图只有在用户选了生图模型之后才存在（EnsureImageMCP 决定）。
			allow = append(allow, ImageToolRules()...)
		case TimelineMCPServer:
			// 实验性时间线：预放行四个 timeline_* 工具，并挡掉内置 Todo / Tasks
			// 工具（时间线的定位是取代它们）。只有在设置里开启且服务被注册时
			// 才会走到这里。
			a, d := TimelineToolRules()
			allow = append(allow, a...)
			deny = append(deny, d...)
		}
	}
	return allow, deny
}

// ConnectorToolRules 给「官方连接器」里的服务放行工具。
//
// 为什么需要：腾讯会议那一条就有 36 个工具。MCP 工具默认要过
// `can_use_tool`，不预先放行的话用户每点一次都要点一次卡片——两三个回合之后模型就
// 学会不碰这些工具了，等于白装。
//
// **只放行目录里登记过的名字**，不是「所有 http 型 MCP」：用户自己手填的服务仍然
// 逐次审批（那条路上的命令/地址是用户自己写的，我们不知道它会做什么）。连接器是
// 厂商官方端点、地址写死在 `lib/mcpConnectors.ts` 里，与内置服务同一档。
//
// 通配写法 `mcp__<服务>__*`（Agent SDK 的 server 级匹配）比逐个列工具名稳：工具集会
// 随厂商版本增删，列名字等于给自己找维护负担，而漏掉的新工具会静默回到逐次审批。
func ConnectorToolRules(user []mcp.Server, connectors map[string]bool) []string {
	if len(connectors) == 0 {
		return nil
	}
	var allow []string
	for _, srv := range user {
		if srv.Disabled || srv.Scope != mcp.ScopeUser {
			continue
		}
		if connectors[srv.Name] {
			allow = append(allow, "mcp__"+srv.Name+"__*")
		}
	}
	return allow
}
