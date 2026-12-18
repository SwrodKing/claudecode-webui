// 群聊记录采集：把机器人实际收到的群消息（含未 @ 的消息）归档到本地，
// 供对话里的模型通过 MCP 工具按需查询；不把整份历史塞进提示词。
package bot

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/grouphistory"
)

// groupHistoryScope 区分同一聊天 id 在不同应用下的归属：QQ 的群 openid 按应用隔离，
// 飞书 / Telegram 的 chat id 是平台级唯一。
func groupHistoryScope(b Bot) string {
	if b.Platform == PlatformQQ {
		return b.AppID
	}
	return ""
}

// SetGroupHistory 接上群记录存储（装配层调用一次）。
func (s *Supervisor) SetGroupHistory(st *grouphistory.Store) {
	s.mu.Lock()
	s.groupHistory = st
	s.mu.Unlock()
}

// GroupHistoryKey 返回某条对话绑定群聊对应的归档键；单聊或没有归档时返回空串。
// manager 在拉起 claude 子进程前用它注入 CCWEB_GROUP_HISTORY_KEY 环境变量。
func (s *Supervisor) GroupHistoryKey(conversationID string) string {
	if conversationID == "" || s.store == nil {
		return ""
	}
	s.mu.Lock()
	enabled := s.groupHistory != nil
	s.mu.Unlock()
	if !enabled {
		return ""
	}
	owner, bind, ok := s.store.FindByConversation(conversationID)
	if !ok || bind.Kind != "group" || bind.ChatID == "" {
		return ""
	}
	return GroupHistoryKeyFor(owner, bind.ChatID)
}

// GroupHistoryKeyFor 按机器人配置与聊天 id 拼出群记录键（与归档写入端同一个公式）。
// 网关在新建群聊对话、绑定还没写入前就要把 key 注入子进程环境，因此导出给网关用。
func GroupHistoryKeyFor(b Bot, chatID string) string {
	chatID = strings.TrimSpace(chatID)
	if chatID == "" {
		return ""
	}
	return grouphistory.Key(b.Platform, groupHistoryScope(b), chatID)
}

// maxGroupArchiveWorkers 是同时跑「取附件 + 写归档」的任务上限；满了只同步写元数据，
// 避免群里刷屏时无限起 goroutine / 同时下载几十个附件。
const maxGroupArchiveWorkers = 4

// archiveGroupMessage 异步归档一条群消息（含附件字节，取不到就只留元数据）。
//
// 调用方在去重之后、访问控制 / 是否 @ 机器人的判定之前调用：普通群成员没 @ 机器人的
// 消息只入归档，不产生回复；归档失败也不影响消息处理。
func (s *Supervisor) archiveGroupMessage(b Bot, in Inbound) {
	s.mu.Lock()
	st := s.groupHistory
	sem := s.archiveSem
	s.mu.Unlock()
	if st == nil || in.Kind != "group" || in.ChatID == "" {
		return
	}
	if in.Text == "" && len(in.Media) == 0 {
		return
	}
	media := append([]Media(nil), in.Media...)
	botSnap := b
	key := grouphistory.Key(botSnap.Platform, groupHistoryScope(botSnap), in.ChatID)
	msgID := firstNonEmpty(in.EventID, in.MsgID)
	if msgID == "" {
		msgID = strconv.FormatInt(time.Now().UnixNano(), 10)
	}
	at := in.At
	if at.IsZero() {
		at = time.Now()
	}
	base := grouphistory.Message{
		ID:       msgID,
		Channel:  botSnap.Platform,
		GroupID:  in.ChatID,
		SenderID: in.SenderID,
		Text:     in.Text,
		At:       at,
	}
	for i, m := range media {
		name := m.Name
		if name == "" {
			name = fmt.Sprintf("attachment-%d", i+1)
		}
		base.Attachments = append(base.Attachments, grouphistory.Attachment{
			ID:        msgID + ":" + strconv.Itoa(i),
			Kind:      m.Kind,
			Name:      name,
			MediaType: m.MediaType,
		})
	}
	// 拿不到并发槽位：只落文字与附件元数据（以后仍可在 group_history 看到这条消息），
	// 不再起 goroutine 下载附件。
	if sem != nil {
		select {
		case sem <- struct{}{}:
			go func() {
				defer func() { <-sem }()
				s.archiveGroupPayload(st, key, botSnap, base, media)
			}()
			return
		default:
		}
	}
	_ = st.Append(key, grouphistory.Incoming{Message: base})
}

// archiveGroupPayload 取附件字节并写入归档（已持有 archiveSem 槽位时调用）。
func (s *Supervisor) archiveGroupPayload(st *grouphistory.Store, key string, b Bot, msg grouphistory.Message, media []Media) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	msg.Attachments = append([]grouphistory.Attachment(nil), msg.Attachments...)
	blobs := make([][]byte, len(media))
	if len(media) > 0 {
		limits := NormalizeInboundLimits(b.Defaults.Media)
		fetcher, canFetch := FetcherFor(b.Platform)
		for i, m := range media {
			if !canFetch || ctx.Err() != nil {
				continue
			}
			data, mt, err := fetcher.FetchMedia(ctx, b, m, limits.MaxBytes)
			if err != nil || len(data) == 0 {
				continue
			}
			blobs[i] = data
			if mt != "" && i < len(msg.Attachments) {
				msg.Attachments[i].MediaType = mt
			}
		}
	}
	_ = st.Append(key, grouphistory.Incoming{Message: msg, Blobs: blobs})
}
