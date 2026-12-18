// IM 机器人的结果文件回传：把一轮里 `present_files` 声明并成功落地的文件读出来，
// 交给 supervisor 作为平台原生附件发回聊天。
//
// 数据源与 Web 端交付卡同一条：转录里的 `mcp__ccweb__present_files` 调用（成功返回
// 才计数）。不按扩展名猜交付，也不扫 Write/Edit——那会把调试截图和中间产物一起带上。
//
// 边界：
//   - **只允许会话工作区内的文件**（相对路径按 cwd 解析，绝对路径同样要落在
//     cwd 内、解析符号链接后仍在内）：present_files 工具本身允许声明任意绝对路径，
//     若 IM 侧不设围栏，群成员就能借模型/提示注入把 /etc/passwd、bots.json 这类
//     工作区外文件发进聊天；Web 端的交付卡是已登录用户自己点开，边界不同；
//   - 只发真实存在的普通文件；空文件 / 不可读 / 超大 / 超过本轮数量或总量预算的
//     折成一句说明追加在正文后，**不静默吞掉**；
//   - 单文件 30MB（对齐飞书上限；钉钉等平台自己还有更小上限，适配器会报错并转成
//     失败提示）、每条最多 8 个、总计 60MB。
package gateway

import (
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/history"
)

const (
	botOutboundFileMaxBytes       = 30 << 20
	botOutboundFilesMaxCount      = 8
	botOutboundFilesTotalMaxBytes = 60 << 20
)

func (s *Server) resolveBotDeliveries(conversationID, sessionID string, since int) ([]bot.OutboundMedia, []string) {
	if s.d.HistoryDir == "" || sessionID == "" {
		return nil, nil
	}
	presented, err := history.LoadPresentedFilesAfter(s.d.HistoryDir, sessionID, since)
	if err != nil {
		// 没有转录 / 读不出来：不是这一轮的错，安静地不发文件（正文仍会照发）。
		if !errors.Is(err, history.ErrTranscriptNotFound) {
			// 保留给排障：只写日志更合适，但 gateway 这一层没有 logger 依赖；
			// 文件读不出来时正文照发，不会让用户停在「机器人不回」。
			_ = err
		}
		return nil, nil
	}
	if len(presented) == 0 {
		return nil, nil
	}
	cwd := s.botConversationCwd(conversationID)
	cwdAbs, cwdReal := "", ""
	if strings.TrimSpace(cwd) != "" {
		if abs, err := filepath.Abs(cwd); err == nil {
			cwdAbs = filepath.Clean(abs)
			cwdReal = cwdAbs
			if r, err := filepath.EvalSymlinks(cwdAbs); err == nil {
				cwdReal = r
			}
		}
	}
	seen := map[string]bool{}
	var (
		media      []bot.OutboundMedia
		notes      []string
		totalBytes int64
	)
	outsideNote := func(name string) string {
		return fmt.Sprintf("[%s]（不在当前工作区内，未随消息发送，请到 Web 端下载）", name)
	}
	for i, pf := range presented {
		path := strings.TrimSpace(pf.Path)
		if path == "" || strings.ContainsAny(path, "\x00\r\n") {
			continue
		}
		label := filepath.Base(path)
		if cwdAbs == "" {
			notes = append(notes, fmt.Sprintf("[%s]（这条对话没有工作区，未随消息发送，请到 Web 端下载）", label))
			continue
		}
		target := path
		if !filepath.IsAbs(target) {
			target = filepath.Join(cwdAbs, target)
		}
		target = filepath.Clean(target)
		if !withinBotPath(cwdAbs, target) && !withinBotPath(cwdReal, target) {
			notes = append(notes, outsideNote(label))
			continue
		}
		realPath, err := filepath.EvalSymlinks(target)
		if err != nil {
			notes = append(notes, fmt.Sprintf("[%s]（文件不存在或无法读取，未随消息发送）", label))
			continue
		}
		if !withinBotPath(cwdReal, realPath) {
			// 符号链接指向工作区外：同样不放行。
			notes = append(notes, outsideNote(label))
			continue
		}
		info, err := os.Stat(realPath)
		if err != nil || !info.Mode().IsRegular() {
			notes = append(notes, fmt.Sprintf("[%s]（不是可发送的普通文件，未随消息发送）", label))
			continue
		}
		if seen[realPath] {
			continue
		}
		seen[realPath] = true
		if len(media) >= botOutboundFilesMaxCount {
			notes = append(notes, fmt.Sprintf("（还有 %d 个交付文件没有随消息发送：一条最多发送 %d 个）", len(presented)-i, botOutboundFilesMaxCount))
			break
		}
		name := filepath.Base(realPath)
		if info.Size() == 0 {
			notes = append(notes, fmt.Sprintf("[%s]（空文件，未随消息发送）", name))
			continue
		}
		if info.Size() > botOutboundFileMaxBytes {
			notes = append(notes, fmt.Sprintf("[%s]（超过 %d MB，未随消息发送，请到 Web 端下载）", name, botOutboundFileMaxBytes>>20))
			continue
		}
		if totalBytes+info.Size() > botOutboundFilesTotalMaxBytes {
			notes = append(notes, fmt.Sprintf("[%s]（本轮发送文件总大小超过 %d MB，未随消息发送，请到 Web 端下载）", name, botOutboundFilesTotalMaxBytes>>20))
			continue
		}
		f, err := os.Open(realPath)
		if err != nil {
			notes = append(notes, fmt.Sprintf("[%s]（打开失败，未随消息发送）", name))
			continue
		}
		data, rerr := io.ReadAll(io.LimitReader(f, botOutboundFileMaxBytes+1))
		_ = f.Close()
		if rerr != nil || len(data) == 0 || len(data) > botOutboundFileMaxBytes {
			notes = append(notes, fmt.Sprintf("[%s]（读取失败或文件过大，未随消息发送）", name))
			continue
		}
		totalBytes += int64(len(data))
		mediaType := botDeliveryMediaType(name, data)
		kind := bot.OutboundMediaKindFile
		if strings.HasPrefix(mediaType, "image/") {
			kind = bot.OutboundMediaKindImage
		}
		media = append(media, bot.OutboundMedia{
			Name:      name,
			MediaType: mediaType,
			Data:      data,
			Kind:      kind,
		})
	}
	return media, notes
}

// botDeliveryMediaType 猜交付文件的 MIME：先看光栅图片魔数，再看扩展名，最后按字节嗅探。
// 不看模型声明的类型（没有这个字段），也不信扩展名能当唯一依据（图片按真实字节）。
func botDeliveryMediaType(name string, data []byte) string {
	if mt, _, ok := sniffBotImage(data); ok {
		return mt
	}
	if ext := filepath.Ext(name); ext != "" {
		if mt := mime.TypeByExtension(strings.ToLower(ext)); mt != "" {
			if base, _, err := mime.ParseMediaType(mt); err == nil && base != "" {
				return base
			}
			return mt
		}
	}
	mt := http.DetectContentType(data)
	if base, _, err := mime.ParseMediaType(mt); err == nil && base != "" {
		return base
	}
	return mt
}
