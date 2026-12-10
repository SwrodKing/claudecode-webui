package history

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"ccweb/backend/internal/atomicfile"
)

// 转录里内联图片的外置。
//
// ## 为什么要做
//
// claude 把用户发的截图、以及工具 Read 进来的图片**整份 base64 写进 jsonl**
// （`{"type":"image","source":{"type":"base64","media_type":"image/png","data":"…"}}`）。
// 实测这台机器上 583 份转录里有 **453 处内联图片、共 103 MB**；单条对话里图片能占
// 一半以上（6.3 MB 的转录里 1.6 MB 是 base64，最大的那条 4.8 MB）。
//
// 而 **base64 几乎压不动**：同一份转录 gzip 之后 1.98 MB，把图片换成引用后只剩
// 0.67 MB。也就是说打开一条对话时要传的那几 MB 里，大头是**本该由浏览器自己缓存**
// 的图片字节。外置之后 `<img>` 直接指向 `/api/history/image`（内容寻址、可长期缓存、
// 懒加载），转录本身回到「只有文字」的量级。
//
// ## 存在哪
//
// `<project>/<session>/images/<sha256>`，与 claude 自己的旁路目录（`tool-results/`、
// `subagents/`、`interjections.jsonl`）并列。这个位置有两条白拿的好处：
//   - `DeleteTranscript` 会 `RemoveAll` 整个会话目录，图片跟着走，不用另写清理；
//   - `cloneSidecar` 会把会话目录整棵树复制给分叉出来的对话，图片自动带过去。
//
// 内容寻址（文件名就是字节的 sha256）意味着同一张图在一条对话里出现两次只存一份，
// 而 `Cache-Control: immutable` 也就成立了——同一个 URL 的字节永远不会变。
//
// ## 不改行的语义
//
// 改写只动 `source.data` 一个字段：把它清空，并在同一个对象里补 `ccweb_sha256`。
// `type` / `media_type` 原样保留，所以**老前端**（不认识 `ccweb_sha256`）拿到的是一个
// `data` 为空的 image 块——它会当成「没有图片」跳过，而不是崩掉。

// imageRefKey 是外置图片在 image 块 source 上的标记字段。
//
// 前端 `normalize` 认它：有它就把 `data` 丢掉、改用 `/api/history/image` 的地址。
// 名字带项目前缀（`ccweb_`）而不是 `sha256`：这是**我们加的字段**，不是 CLI 的，
// 将来 CLI 若自己也加一个同名字段就不会互相顶掉。
const imageRefKey = "ccweb_sha256"

// maxInlineImageBytes 是单张图外置的上限。
//
// 超过它的**不做外置**（原样内联下发）：一张 50 MB 的图本来就不该出现在对话里，
// 而「解码失败 / 写盘失败」时把整条行弄坏，比多传几 MB 严重得多。与前端
// `MAX_TOOL_IMAGE_BYTES`（4 MB）同一量级，这里放宽到 16 MB——前端那个是「一条工具
// 结果里最多塞几张」，这里是「这一张值不值得落盘」。
const maxInlineImageBytes = 16 << 20

// imageStore 把内联图片的字节落到会话旁路目录，返回内容地址。
//
// 目录按需创建（第一次遇到图片才建）：绝大多数对话一张图都没有，不该为它们
// 预先造一个空目录。
type imageStore struct {
	dir string
	// written 记录本次扫描里已经落过的 sha，避免同一张图重复写盘（同一条对话里
	// 同一张截图被引用两次很常见：用户发一次、模型 Read 一次）。
	written map[string]bool
}

func newImageStore(sessionDir string) *imageStore {
	return &imageStore{dir: filepath.Join(sessionDir, "images"), written: map[string]bool{}}
}

// path 返回内容地址对应的磁盘路径（调用方保证 sha 合法）。
func (s *imageStore) path(sha string) string { return filepath.Join(s.dir, sha) }

// put 保存一份字节并返回内容地址；已经落过（或磁盘上已有）就跳过写盘。
func (s *imageStore) put(data []byte) (string, error) {
	if len(data) == 0 || len(data) > maxInlineImageBytes {
		return "", errors.New("history: 图片字节为空或超限")
	}
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	if s.written[sha] {
		return sha, nil
	}
	target := s.path(sha)
	if _, err := os.Stat(target); err == nil {
		// 内容寻址：文件名相同就意味着字节相同，不用再校验。
		s.written[sha] = true
		return sha, nil
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return "", fmt.Errorf("history: 建图片目录: %w", err)
	}
	// 0600：这些是用户截图与模型读进来的文件，同机其他用户不该读到
	// （与 attachstore 的 blob 同一条规矩）。
	if err := atomicfile.Write(target, data, atomicfile.Options{Perm: 0o600}); err != nil {
		return "", fmt.Errorf("history: 写图片: %w", err)
	}
	s.written[sha] = true
	return sha, nil
}

// ImagePath 返回某条对话里一张外置图片的磁盘路径。
//
// `ref` 必须是 64 位十六进制的 sha256（见 `validImageRef`）：它来自 URL，
// 拼路径前必须挡住 `../`。
func ImagePath(projectsDir, id, ref string) (string, error) {
	if !validSessionID(id) || !validImageRef(ref) {
		return "", ErrTranscriptNotFound
	}
	path, err := findTranscript(projectsDir, id)
	if err != nil {
		return "", err
	}
	target := filepath.Join(filepath.Dir(path), id, "images", ref)
	st, err := os.Stat(target)
	if err != nil || !st.Mode().IsRegular() {
		return "", ErrTranscriptNotFound
	}
	return target, nil
}

// validImageRef 只接受 64 位小写十六进制：内容地址由本包生成，不接受任何别的形状。
func validImageRef(ref string) bool {
	if len(ref) != 64 {
		return false
	}
	for _, c := range ref {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// externalizeLine 把一行里所有 image 块的 `source.data` 换成内容地址引用。
//
// 返回改写后的行；没有图片、或所有图片都没能落盘时返回原行（**绝不因为一张图
// 失败就把整行弄坏**：宁可多传几 MB，也不能让这条消息在界面上消失）。
//
// `changed` 表示真的改了——调用方据此决定要不要换掉那一行（没改时复用原字节，
// 省一次分配）。
func externalizeLine(line []byte, store *imageStore) (out []byte, changed bool) {
	// 便宜的预筛：绝大多数行里没有图片，不该为它们解一遍 JSON。
	if !bytes.Contains(line, []byte(`"type":"image"`)) {
		return line, false
	}
	var row map[string]json.RawMessage
	if err := json.Unmarshal(line, &row); err != nil {
		return line, false
	}
	msgRaw, ok := row["message"]
	if !ok {
		return line, false
	}
	var msg map[string]json.RawMessage
	if err := json.Unmarshal(msgRaw, &msg); err != nil {
		return line, false
	}
	newContent, any := externalizeBlocks(msg["content"], store)
	if !any {
		return line, false
	}
	msg["content"] = newContent
	newMsg, err := json.Marshal(msg)
	if err != nil {
		return line, false
	}
	row["message"] = newMsg
	newRow, err := json.Marshal(row)
	if err != nil {
		return line, false
	}
	return newRow, true
}

// externalizeBlocks 递归处理一段 content（数组）里的图片块。
//
// **必须递归**：工具结果里的图片不在顶层，而是嵌在
// `user → message.content[i] (tool_result) → content[j] (image)` 里。实测这台机器
// 上 52 张图走的就是这条路（Read 读图、Bash 输出图片），只处理顶层会漏掉一半。
func externalizeBlocks(raw json.RawMessage, store *imageStore) (json.RawMessage, bool) {
	if len(raw) == 0 {
		return raw, false
	}
	var blocks []json.RawMessage
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return raw, false
	}
	any := false
	for i, blockRaw := range blocks {
		var block map[string]json.RawMessage
		if err := json.Unmarshal(blockRaw, &block); err != nil {
			continue
		}
		var kind string
		_ = json.Unmarshal(block["type"], &kind)
		switch kind {
		case "image":
			if externalizeImageBlock(block, store) {
				if newBlock, err := json.Marshal(block); err == nil {
					blocks[i] = newBlock
					any = true
				}
			}
		case "tool_result":
			// 工具结果的 content 可能是一段数组（里面才是图片），也可能是一串文本
			// （`json.Unmarshal` 到 `[]json.RawMessage` 会失败，那就原样留着）。
			if nested, ok := block["content"]; ok {
				if newNested, nestedAny := externalizeBlocks(nested, store); nestedAny {
					block["content"] = newNested
					if newBlock, err := json.Marshal(block); err == nil {
						blocks[i] = newBlock
						any = true
					}
				}
			}
		}
	}
	if !any {
		return raw, false
	}
	out, err := json.Marshal(blocks)
	if err != nil {
		return raw, false
	}
	return out, true
}

// externalizeImageBlock 处理单个 image 块；改了就返回 true。
func externalizeImageBlock(block map[string]json.RawMessage, store *imageStore) bool {
	srcRaw, ok := block["source"]
	if !ok {
		return false
	}
	var src map[string]json.RawMessage
	if err := json.Unmarshal(srcRaw, &src); err != nil {
		return false
	}
	// 已经外置过的（同一行被处理两次）就跳过。
	if _, done := src[imageRefKey]; done {
		return false
	}
	var data string
	if err := json.Unmarshal(src["data"], &data); err != nil || data == "" {
		return false
	}
	raw, err := decodeBase64Lenient(data)
	if err != nil || len(raw) == 0 {
		return false
	}
	sha, err := store.put(raw)
	if err != nil {
		// 落盘失败：这一张保持内联，其余继续。
		return false
	}
	// `data` 清空而不是删掉：前端 `imagesOfContent` / `userImagesOf` 都要求
	// `data` 是字符串才会继续，删掉字段会让它们走「没有图片」那条路——而图片
	// 明明在。留着空串 + `ccweb_sha256`，新旧前端都能给出正确结论。
	src["data"] = json.RawMessage(`""`)
	refJSON, _ := json.Marshal(sha)
	src[imageRefKey] = refJSON
	newSrc, err := json.Marshal(src)
	if err != nil {
		return false
	}
	block["source"] = newSrc
	return true
}

// decodeBase64Lenient 解 base64，容忍换行与空白。
//
// claude 写进转录的 base64 是**不折行**的，但别的来源（手改、导入）可能带 `\n`。
// 直接 `StdEncoding.DecodeString` 遇到空白会报错，然后这张图就被当成「读不出来」
// 原样内联下发——那正是外置最该覆盖的大图。
func decodeBase64Lenient(s string) ([]byte, error) {
	if !strings.ContainsAny(s, "\r\n \t") {
		return base64.StdEncoding.DecodeString(s)
	}
	clean := strings.Map(func(r rune) rune {
		switch r {
		case '\r', '\n', ' ', '\t':
			return -1
		}
		return r
	}, s)
	return base64.StdEncoding.DecodeString(clean)
}
