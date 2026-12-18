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

// archiveGroupMessage 异步归档一条群消息（含附件字节，取不到就只留元数据）。
//
// 调用方在去重之后、访问控制 / 是否 @ 机器人的判定之前调用：普通群成员没 @ 机器人的
// 消息只入归档，不产生回复；归档失败也不影响消息处理。
func (s *Supervisor) archiveGroupMessage(b Bot, in Inbound) {
	s.mu.Lock()
	st := s.groupHistory
	s.mu.Unlock()
	if st == nil || in.Kind != "group" || in.ChatID == "" {
		return
	}
	if in.Text == "" && len(in.Media) == 0 {
		return
	}
	media := append([]Media(nil), in.Media...)
	botSnap := b
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		msgID := firstNonEmpty(in.EventID, in.MsgID)
		if msgID == "" {
			msgID = strconv.FormatInt(time.Now().UnixNano(), 10)
		}
		at := in.At
		if at.IsZero() {
			at = time.Now()
		}
		msg := grouphistory.Message{
			ID:       msgID,
			Channel:  botSnap.Platform,
			GroupID:  in.ChatID,
			SenderID: in.SenderID,
			Text:     in.Text,
			At:       at,
		}
		var blobs [][]byte
		if len(media) > 0 {
			limits := NormalizeInboundLimits(botSnap.Defaults.Media)
			fetcher, canFetch := FetcherFor(botSnap.Platform)
			for i, m := range media {
				name := m.Name
				if name == "" {
					name = fmt.Sprintf("attachment-%d", i+1)
				}
				msg.Attachments = append(msg.Attachments, grouphistory.Attachment{
					ID:        msgID + ":" + strconv.Itoa(i),
					Kind:      m.Kind,
					Name:      name,
					MediaType: m.MediaType,
				})
				blobs = append(blobs, nil)
				if !canFetch || ctx.Err() != nil {
					continue
				}
				data, mt, err := fetcher.FetchMedia(ctx, botSnap, m, limits.MaxBytes)
				if err != nil || len(data) == 0 {
					continue
				}
				blobs[len(blobs)-1] = data
				if mt != "" {
					msg.Attachments[len(msg.Attachments)-1].MediaType = mt
				}
			}
		}
		_ = st.Append(grouphistory.Key(botSnap.Platform, groupHistoryScope(botSnap), in.ChatID), grouphistory.Incoming{
			Message: msg,
			Blobs:   blobs,
		})
	}()
}
