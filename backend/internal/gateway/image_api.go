// 内置生图：用户级 MCP 服务的按需注册。
//
// 真正的工具在子命令 `ccweb mcp-image` 里（generate_image），复用「模型」页已添加
// 提供商里的地址、密钥、认证方式与代理——不另填一套凭据。这里只负责一件事：
// 设置里选了生图模型就把它注册成 claude 的用户级 MCP 服务，没选就摘掉。
//
// **默认停用**：与内置搜索 / 内置浏览器那种「启动即无条件注册」不同，这一条是
// 「选了生图模型才存在」（同内置 Office 的「装好才注册」）。没选模型时每条会话都
// 多一个用不了的生成工具，只会干扰模型；用户选了之后保存设置立刻注册，不用重启。
// 注册后仍可在 MCP 页的用户级列表里临时「停用」（进停用暂存，重启后保持）。
package gateway

import (
	"errors"
	"fmt"

	"ccweb/backend/internal/mcp"
)

// ImageMCPServer 是写进 claude 的 mcpServers 的键名（也是工具名前缀）。
const ImageMCPServer = "ccweb-image"

// imageTools 是内置生图暴露给模型的工具（`ccweb mcp-image`）。
//
// 与另几条内置服务同一处理：不预放行的话每生成一张图都要弹一次审批，用户很快就
// 会切到「跳过权限」——那等于把所有工具一起放开，比只放开这一个更糟。
var imageTools = []string{
	"mcp__" + ImageMCPServer + "__generate_image",
	"mcp__" + ImageMCPServer + "__edit_image",
}

// ImageToolRules 返回内置生图注册后该预先放行的工具名。
func ImageToolRules() []string { return imageTools }

// EnsureImageMCP 按当前设置同步内置生图 MCP 服务（幂等）。
//
// 规则：
//   - 没选生图模型（或引用的提供商/模型已被删）→ 从用户级配置与停用暂存里摘掉；
//   - 选了 → 写入 `ccweb mcp-image`（true 的 AlwaysLoad：否则模型只看到裸工具名）；
//   - 用户已在 MCP 页「停用」时，Find 会看到暂存副本，Save 只改暂存内容、
//     不会顺手启用（与 EnsureSearchMCP 同一语义）。
func (s *Server) EnsureImageMCP() error {
	if s.d.Mcp == nil || s.d.Settings == nil {
		return nil
	}
	_, _, configured := s.d.Settings.Get().ImageGenModel()
	if !configured {
		if _, err := s.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer); err == nil {
			if err := s.d.Mcp.Delete("", mcp.ScopeUser, ImageMCPServer); err != nil && !errors.Is(err, mcp.ErrNotFound) {
				return fmt.Errorf("清理内置生图服务: %w", err)
			}
		}
		return nil
	}
	exe := selfPath()
	if exe == "" {
		return errors.New("无法确定 ccweb 可执行文件路径")
	}
	env := map[string]string{"CCWEB_DATA_DIR": s.d.Cfg.DataDir}
	if s.d.Cfg.SettingsFile != "" {
		env["CCWEB_SETTINGS_FILE"] = s.d.Cfg.SettingsFile
	}
	want := mcp.Server{
		Name:    ImageMCPServer,
		Scope:   mcp.ScopeUser,
		Type:    mcp.TypeStdio,
		Command: exe,
		Args:    []string{"mcp-image"},
		Env:     env,
		// 与另四条内置服务同一理由：延迟加载只把裸名字发给模型，
		// 它认不出 `mcp__ccweb-image__generate_image` 是「生成图片」。
		AlwaysLoad: true,
	}
	if cur, err := s.d.Mcp.Find("", mcp.ScopeUser, ImageMCPServer); err == nil {
		if cur.Type == want.Type && cur.Command == want.Command &&
			sameStrings(cur.Args, want.Args) && sameEnv(cur.Env, want.Env) && cur.AlwaysLoad {
			return nil
		}
	}
	_, err := s.d.Mcp.Save("", want)
	return err
}
