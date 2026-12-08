// 托管语言运行时（Node.js + Python）：HTTP 接口。
//
// 真正的安装在 internal/runtimebin 里（下载官方 tarball、校验摘要、解包、
// 用 uv 装 CPython、建 venv 装库）。这一层只做三件事：REST、错误映射、
// 以及「运行时变了之后把依赖它的东西同步一遍」（MCP 注册）。
//
// 为什么单独一页/一组接口而不是塞进「部署」：部署页管的是 claude 自己的二进制，
// 这里管的是本应用的依赖（内置浏览器、Office 引擎、模型生成文档用的 Python 库）。
// 两者的版本与镜像不同，混在一起会让人以为装 claude 顺带把这些也装了。
package gateway

import (
	"errors"
	"net/http"

	"ccweb/backend/internal/runtimebin"
)

// writeRuntimesError 把 runtimebin 的哨兵错误映射成状态码。
func writeRuntimesError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, runtimebin.ErrBusy):
		writeErr(w, "已有安装任务在进行，请等它结束或先取消", http.StatusConflict)
	case errors.Is(err, runtimebin.ErrUnsupported):
		writeErr(w, "当前平台没有预编译的运行时（目前只提供 Linux x64 / arm64 的构建）", http.StatusBadRequest)
	case errors.Is(err, runtimebin.ErrBadSource):
		writeErr(w, "未知的下载源", http.StatusBadRequest)
	case errors.Is(err, runtimebin.ErrChecksum):
		writeErr(w, "下载内容与官方摘要不一致，已丢弃；可能是镜像被换包或网络截断，换一个源重试", http.StatusBadGateway)
	default:
		writeErr(w, err.Error(), http.StatusInternalServerError)
	}
}

// requireRuntimes 在未装配时直接 503。
func (s *Server) requireRuntimes(w http.ResponseWriter) bool {
	if s.d.Runtimes == nil {
		writeErr(w, "托管运行时未启用", http.StatusServiceUnavailable)
		return false
	}
	return true
}

// handleRuntimesStatus 返回两个运行时的完整快照。
func (s *Server) handleRuntimesStatus(w http.ResponseWriter, r *http.Request) {
	if !s.requireRuntimes(w) {
		return
	}
	writeJSON(w, s.d.Runtimes.Status())
}

// handleRuntimesInstall 触发一次全装（后台任务，进度靠轮询 status）。
//
// **不收下载源**：源固定为阿里。少一个参数就少一类「选错了源、装到 30% 卡住」
// 的问题，而那不是用户能自己诊断的事。
func (s *Server) handleRuntimesInstall(w http.ResponseWriter, r *http.Request) {
	if !s.requireRuntimes(w) {
		return
	}
	if err := s.d.Runtimes.StartInstall(); err != nil {
		writeRuntimesError(w, err)
		return
	}
	writeJSON(w, s.d.Runtimes.Status())
}

// handleRuntimesCancel 取消进行中的安装（幂等）。
func (s *Server) handleRuntimesCancel(w http.ResponseWriter, r *http.Request) {
	if !s.requireRuntimes(w) {
		return
	}
	if err := s.d.Runtimes.Cancel(); err != nil {
		writeRuntimesError(w, err)
		return
	}
	writeJSON(w, s.d.Runtimes.Status())
}

// handleRuntimesRemove 删掉两个运行时，并把依赖它们的 MCP 注册同步一遍。
//
// 同步是必须的：Node.js 没了，Office 引擎也跑不起来（它靠 node 执行），
// 那条 MCP 服务就成了「每次新开会话都要握手超时」的僵尸。
func (s *Server) handleRuntimesRemove(w http.ResponseWriter, r *http.Request) {
	if !s.requireRuntimes(w) {
		return
	}
	if err := s.d.Runtimes.RemoveAll(); err != nil {
		writeRuntimesError(w, err)
		return
	}
	if err := s.EnsureOfficeMCP(); err != nil {
		writeErr(w, "运行时已删除，但同步 MCP 配置失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, s.d.Runtimes.Status())
}
