package session

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// PromptID / PromptWithAttachmentsID 返回的 uuid 必须就是写进 stdin 帧里的那个：
// 网关把它塞进 prompt.echo 的 `id`，前端靠它与转录里那条 user 行（uuid）去重。
func TestPromptIDMatchesWrittenFrame(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	id, err := sess.PromptWithAttachmentsID("你好", nil)
	if err != nil {
		t.Fatalf("PromptWithAttachmentsID: %v", err)
	}
	if id == "" {
		t.Fatal("返回的 uuid 为空")
	}
	msg := fc.next()
	if got, _ := msg["uuid"].(string); got != id {
		t.Fatalf("帧 uuid = %q，want %q", got, id)
	}

	id2, err := sess.PromptID("继续")
	if err != nil {
		t.Fatalf("PromptID: %v", err)
	}
	msg2 := fc.next()
	if got, _ := msg2["uuid"].(string); got != id2 || id2 == id {
		t.Fatalf("第二条 uuid = %q（帧 %v），want 新值且不同于 %q", id2, msg2["uuid"], id)
	}
}

// 快照缓存有界：条数与字节数都封顶，但最新一条永远保留（它是竞态里的那条）。
func TestPromptEchoesBoundedKeepsNewest(t *testing.T) {
	sess := New("s-bounds", "/tmp", nil, nil)
	for i := 0; i < promptEchoMaxItems+3; i++ {
		payload, _ := json.Marshal(map[string]any{"id": string(rune('a' + i)), "text": "x"})
		sess.RecordPromptEcho(payload)
	}
	got := sess.PromptEchoes()
	if len(got) != promptEchoMaxItems {
		t.Fatalf("条数 = %d，want %d", len(got), promptEchoMaxItems)
	}
	last := string(got[len(got)-1])
	if !strings.Contains(last, `"id":"`+string(rune('a'+promptEchoMaxItems+2))+`"`) {
		t.Fatalf("最后一条不是最新记录: %s", last)
	}

	// 超大 echo 只留最新一条，不因为单个超过上限就整条丢掉。
	big := bytes.Repeat([]byte("x"), promptEchoMaxBytes+16)
	sess.RecordPromptEcho(big)
	got = sess.PromptEchoes()
	if len(got) != 1 || len(got[0]) != len(big) {
		t.Fatalf("超大 echo 后 = %d 条（首条 %d 字节），want 只留最新那条", len(got), len(got[0]))
	}

	sess.clearPromptEchoes()
	if len(sess.PromptEchoes()) != 0 {
		t.Fatal("clearPromptEchoes 后仍有残留")
	}
}
