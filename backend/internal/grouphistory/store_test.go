package grouphistory

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestAppendQueryAndCopyAttachment(t *testing.T) {
	s := New(t.TempDir())
	key := Key("telegram", "", "-1001:42")
	now := time.Now()
	s.now = func() time.Time { return now }
	old := Message{ID: "old", Channel: "telegram", GroupID: "-1001:42", Text: "过期消息", At: now.Add(-20 * 24 * time.Hour)}
	if err := s.Append(key, Incoming{Message: old}); err != nil {
		t.Fatal(err)
	}
	m1 := Message{
		ID: "m1", Channel: "telegram", GroupID: "-1001:42", SenderID: "u1", Text: "代号松林-8426",
		At:          now.Add(-time.Hour),
		Attachments: []Attachment{{ID: "att1", Kind: "file", Name: "report.txt", MediaType: "text/plain"}},
	}
	if err := s.Append(key, Incoming{Message: m1, Blobs: [][]byte{[]byte("hello group file")}}); err != nil {
		t.Fatal(err)
	}
	m2 := Message{ID: "m2", Channel: "telegram", GroupID: "-1001:42", SenderID: "u2", Text: "今天的会议改到下午", At: now}
	if err := s.Append(key, Incoming{Message: m2}); err != nil {
		t.Fatal(err)
	}

	res, err := s.Query(key, QueryOptions{Keyword: "松林"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Total != 1 || len(res.Messages) != 1 || res.Messages[0].ID != "m1" {
		t.Fatalf("关键词查询 = %+v", res)
	}
	// 过期记录不返回。
	all, err := s.Query(key, QueryOptions{})
	if err != nil || all.Total != 2 {
		t.Fatalf("全部查询 total=%d err=%v", all.Total, err)
	}
	files, err := s.Query(key, QueryOptions{FilesOnly: true})
	if err != nil || files.Total != 1 || files.Messages[0].Attachments[0].ID != "att1" {
		t.Fatalf("文件查询 = %+v %v", files, err)
	}
	if !files.Messages[0].Attachments[0].Stored {
		t.Fatal("附件应标记已保存")
	}
	// 分页。
	page, err := s.Query(key, QueryOptions{Limit: 1, Offset: 1})
	if err != nil || len(page.Messages) != 1 || page.Messages[0].ID != "m2" || page.NextOffset != 2 || page.Truncated {
		t.Fatalf("分页 = %+v %v", page, err)
	}

	dest := t.TempDir()
	path, err := s.CopyAttachment(key, "att1", dest)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "hello group file" {
		t.Fatalf("副本 = %q err=%v path=%s", data, err, path)
	}
	if !strings.Contains(path, ".ccweb-group-files") {
		t.Fatalf("副本路径 = %s", path)
	}
	if _, err := s.CopyAttachment(key, "nope", dest); err == nil {
		t.Fatal("不存在的附件应报错")
	}
}
