// IM 机器人的出站图片：从轮末回答里解析「内嵌的工作区图片」，交给 supervisor 推回聊天。
//
// 为什么以最终回答里的 Markdown 图片为触发源：它同时是 Web 端正文的内嵌语法
// （`frontend/src/components/common/Markdown.tsx`），生图工具的结果也会明确给出
// 工作区相对路径与 `![描述](相对路径)` 写法。两端共用同一个约定，不需要再维护
// 一份「这一轮交付了什么」的独立状态。
//
// 边界与生图 MCP 的输出围栏同一条：只认工作区内、解析符号链接后仍在工作区内的
// 普通图片文件（PNG / JPEG / WebP / GIF），按魔数嗅探而不是信扩展名；远程 URL、
// data URI、工作区外路径一律不动（留给文本原样发出去）。
package gateway

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"ccweb/backend/internal/bot"
)

// botOutboundImageMaxBytes 是单张随回复推送的图片上限。
// 生成图通常 1–3MB；留 20MB 兜住大模型的高分辨率输出，同时避免把内存吃穿。
const botOutboundImageMaxBytes = 20 << 20

// 与前端 Markdown 的行内图片正则同一条口径：`![alt](src)`，src 不含空白与 `)`。
var botMarkdownImageRE = regexp.MustCompile(`!\[([^\]\n]*)\]\(([^)\s]+)\)`)

// MediaProvider 返回 supervisor 解析出站媒体的回调（装配层接上）。
func (s *Server) MediaProvider() bot.MediaProvider {
	return bot.MediaProvider{Resolve: s.resolveBotMedia, Deliveries: s.resolveBotDeliveries}
}

func (s *Server) resolveBotMedia(conversationID, answer string) (string, []bot.OutboundMedia) {
	cwd := s.botConversationCwd(conversationID)
	if cwd == "" {
		return answer, nil
	}
	return resolveBotAnswerImages(answer, cwd)
}

// botConversationCwd 取这条对话的工作区。
//
// 先查 conversations.json，查不到再看活着的会话：轮末回调（notifyBotTurnEnd）
// 发生在 finishPendingTurn 之前，**新建对话那一刻对话记录可能还没落盘**，而
// manager 里的会话对象一定带着 Cwd。
func (s *Server) botConversationCwd(conversationID string) string {
	if conversationID == "" {
		return ""
	}
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(conversationID); ok && strings.TrimSpace(rec.Cwd) != "" {
			return rec.Cwd
		}
	}
	if s.d.Manager != nil {
		if sess, ok := s.d.Manager.Get(conversationID); ok && strings.TrimSpace(sess.Cwd) != "" {
			return sess.Cwd
		}
	}
	return ""
}

// resolveBotAnswerImages 把回答里指向工作区图片的 Markdown 摘掉，并返回读到的图片。
// 认不出的图片语法与代码围栏里的内容一律不动。
func resolveBotAnswerImages(answer, cwd string) (string, []bot.OutboundMedia) {
	cwdAbs, err := filepath.Abs(cwd)
	if err != nil {
		return answer, nil
	}
	cwdReal := cwdAbs
	if r, err := filepath.EvalSymlinks(cwdAbs); err == nil {
		cwdReal = r
	}

	lines := strings.Split(answer, "\n")
	out := make([]string, 0, len(lines))
	seen := map[string]bool{}
	var media []bot.OutboundMedia
	changed := false
	inFence := false

	for _, line := range lines {
		trimmed := strings.TrimLeft(line, " \t")
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			out = append(out, line)
			continue
		}
		if inFence || !strings.Contains(line, "![") {
			out = append(out, line)
			continue
		}
		matches := botMarkdownImageRE.FindAllStringSubmatchIndex(line, -1)
		if len(matches) == 0 {
			out = append(out, line)
			continue
		}
		var sb strings.Builder
		last := 0
		removed := false
		for _, loc := range matches {
			ref := line[loc[4]:loc[5]]
			m, realPath, ok := loadBotOutboundImage(cwdAbs, cwdReal, ref)
			if !ok {
				continue
			}
			sb.WriteString(line[last:loc[0]])
			last = loc[1]
			removed = true
			changed = true
			if !seen[realPath] {
				seen[realPath] = true
				media = append(media, m)
			}
		}
		if !removed {
			out = append(out, line)
			continue
		}
		sb.WriteString(line[last:])
		if cleaned := strings.TrimRight(sb.String(), " \t"); strings.TrimSpace(cleaned) != "" {
			out = append(out, cleaned)
		}
	}
	if !changed || len(media) == 0 {
		return answer, nil
	}
	result := strings.Join(out, "\n")
	for strings.Contains(result, "\n\n\n") {
		result = strings.ReplaceAll(result, "\n\n\n", "\n\n")
	}
	return strings.TrimSpace(result), media
}

func loadBotOutboundImage(cwdAbs, cwdReal, rawRef string) (bot.OutboundMedia, string, bool) {
	ref := strings.TrimSpace(rawRef)
	if ref == "" || strings.ContainsAny(ref, "\x00\r\n") {
		return bot.OutboundMedia{}, "", false
	}
	// 远程 URL / data URI / 其它协议都不推（平台也拉不到内网地址）。
	if i := strings.Index(ref, ":"); i > 0 && isSchemePrefix(ref[:i]) {
		return bot.OutboundMedia{}, "", false
	}
	target := ref
	if !filepath.IsAbs(target) {
		target = filepath.Join(cwdAbs, target)
	}
	target = filepath.Clean(target)
	if !withinBotPath(cwdAbs, target) && !withinBotPath(cwdReal, target) {
		return bot.OutboundMedia{}, "", false
	}
	realPath, err := filepath.EvalSymlinks(target)
	if err != nil || !withinBotPath(cwdReal, realPath) {
		return bot.OutboundMedia{}, "", false
	}
	info, err := os.Stat(realPath)
	if err != nil || !info.Mode().IsRegular() {
		return bot.OutboundMedia{}, "", false
	}
	if info.Size() > botOutboundImageMaxBytes {
		return bot.OutboundMedia{}, "", false
	}
	f, err := os.Open(realPath)
	if err != nil {
		return bot.OutboundMedia{}, "", false
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, botOutboundImageMaxBytes+1))
	if err != nil || len(buf) > botOutboundImageMaxBytes {
		return bot.OutboundMedia{}, "", false
	}
	mediaType, ext, ok := sniffBotImage(buf)
	if !ok {
		return bot.OutboundMedia{}, "", false
	}
	name := filepath.Base(realPath)
	if filepath.Ext(name) == "" {
		name += ext
	}
	return bot.OutboundMedia{Name: name, MediaType: mediaType, Data: buf}, realPath, true
}

func isSchemePrefix(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		if i == 0 {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')) {
				return false
			}
			continue
		}
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '+' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}

func withinBotPath(root, target string) bool {
	root = filepath.Clean(root)
	target = filepath.Clean(target)
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func sniffBotImage(b []byte) (mediaType, ext string, ok bool) {
	switch {
	case len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "image/png", ".png", true
	case len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return "image/jpeg", ".jpg", true
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return "image/webp", ".webp", true
	case len(b) >= 6 && (string(b[:6]) == "GIF87a" || string(b[:6]) == "GIF89a"):
		return "image/gif", ".gif", true
	}
	return "", "", false
}
