package sessionsearch

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"os"
	"path/filepath"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// 缓存格式版本号：提取规则或二进制布局变化时递增，旧缓存自动作废重建。
var cacheMagic = []byte("CCWSRCH1")

const maxCacheString = 64 << 20

type cacheMeta struct {
	Path        string
	ModTimeNano int64
	Size        int64
	Inode       uint64
	Ctime       int64
	SessionID   string
	Cwd         string
	CLITitle    string
	FirstUser   string
	UpdatedNano int64
}

type cacheDoc struct {
	Line int
	Time time.Time
	Role string
	Text string
}

func (m cacheMeta) matches(path string, modTime time.Time, size int64, inode uint64, ctime int64) bool {
	return m.Path == path &&
		m.ModTimeNano == modTime.UnixNano() &&
		m.Size == size &&
		m.Inode == inode &&
		m.Ctime == ctime
}

func cachePathFor(dir, absPath string) string {
	sum := sha256.Sum256([]byte(absPath))
	return filepath.Join(dir, hex.EncodeToString(sum[:])+".bin")
}

func timeNano(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixNano()
}

func nanoTime(n int64) time.Time {
	if n == 0 {
		return time.Time{}
	}
	return time.Unix(0, n)
}

func roleCode(role string) byte {
	switch role {
	case roleUser:
		return 1
	case roleAssistant:
		return 2
	case roleToolUse:
		return 3
	case roleToolResult:
		return 4
	default:
		return 0
	}
}

func codeRole(code byte) string {
	switch code {
	case 1:
		return roleUser
	case 2:
		return roleAssistant
	case 3:
		return roleToolUse
	case 4:
		return roleToolResult
	default:
		return ""
	}
}

type binWriter struct {
	buf bytes.Buffer
}

func (w *binWriter) u32(v uint32) {
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], v)
	w.buf.Write(b[:])
}

func (w *binWriter) u64(v uint64) {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], v)
	w.buf.Write(b[:])
}

func (w *binWriter) str(s string) {
	w.u32(uint32(len(s)))
	w.buf.WriteString(s)
}

func writeCache(path string, meta cacheMeta, docs []cacheDoc) error {
	var w binWriter
	w.buf.Write(cacheMagic)
	w.str(meta.Path)
	w.u64(uint64(meta.ModTimeNano))
	w.u64(uint64(meta.Size))
	w.u64(meta.Inode)
	w.u64(uint64(meta.Ctime))
	w.str(meta.SessionID)
	w.str(meta.Cwd)
	w.str(meta.CLITitle)
	w.str(meta.FirstUser)
	w.u64(uint64(meta.UpdatedNano))
	w.u32(uint32(len(docs)))
	for _, d := range docs {
		w.u32(uint32(d.Line))
		w.u64(uint64(timeNano(d.Time)))
		w.buf.WriteByte(roleCode(d.Role))
		w.str(d.Text)
	}
	return atomicfile.Write(path, w.buf.Bytes(), atomicfile.Options{
		Perm:       0o600,
		MkdirPerm:  0o700,
		Prefix:     ".session-search-",
		BestEffort: true,
	})
}

type binReader struct {
	b []byte
	i int
}

func (r *binReader) take(n int) ([]byte, bool) {
	if n < 0 || r.i+n > len(r.b) {
		return nil, false
	}
	out := r.b[r.i : r.i+n]
	r.i += n
	return out, true
}

func (r *binReader) u32() (uint32, bool) {
	b, ok := r.take(4)
	if !ok {
		return 0, false
	}
	return binary.LittleEndian.Uint32(b), true
}

func (r *binReader) u64() (uint64, bool) {
	b, ok := r.take(8)
	if !ok {
		return 0, false
	}
	return binary.LittleEndian.Uint64(b), true
}

func (r *binReader) byte() (byte, bool) {
	b, ok := r.take(1)
	if !ok {
		return 0, false
	}
	return b[0], true
}

func (r *binReader) str() (string, bool) {
	n, ok := r.u32()
	if !ok || n > maxCacheString {
		return "", false
	}
	b, ok := r.take(int(n))
	if !ok {
		return "", false
	}
	return string(b), true
}

func readCache(path string) (cacheMeta, []cacheDoc, bool) {
	b, err := os.ReadFile(path)
	if err != nil || len(b) < len(cacheMagic) || !bytes.Equal(b[:len(cacheMagic)], cacheMagic) {
		return cacheMeta{}, nil, false
	}
	r := &binReader{b: b, i: len(cacheMagic)}
	var meta cacheMeta
	var ok bool
	if meta.Path, ok = r.str(); !ok {
		return cacheMeta{}, nil, false
	}
	var v uint64
	if v, ok = r.u64(); !ok {
		return cacheMeta{}, nil, false
	}
	meta.ModTimeNano = int64(v)
	if v, ok = r.u64(); !ok {
		return cacheMeta{}, nil, false
	}
	meta.Size = int64(v)
	if meta.Inode, ok = r.u64(); !ok {
		return cacheMeta{}, nil, false
	}
	if v, ok = r.u64(); !ok {
		return cacheMeta{}, nil, false
	}
	meta.Ctime = int64(v)
	if meta.SessionID, ok = r.str(); !ok {
		return cacheMeta{}, nil, false
	}
	if meta.Cwd, ok = r.str(); !ok {
		return cacheMeta{}, nil, false
	}
	if meta.CLITitle, ok = r.str(); !ok {
		return cacheMeta{}, nil, false
	}
	if meta.FirstUser, ok = r.str(); !ok {
		return cacheMeta{}, nil, false
	}
	if v, ok = r.u64(); !ok {
		return cacheMeta{}, nil, false
	}
	meta.UpdatedNano = int64(v)
	count, ok := r.u32()
	if !ok || count > 1_000_000 {
		return cacheMeta{}, nil, false
	}
	docs := make([]cacheDoc, 0, count)
	for i := uint32(0); i < count; i++ {
		line, ok := r.u32()
		if !ok {
			return cacheMeta{}, nil, false
		}
		ts, ok := r.u64()
		if !ok {
			return cacheMeta{}, nil, false
		}
		rc, ok := r.byte()
		if !ok {
			return cacheMeta{}, nil, false
		}
		text, ok := r.str()
		if !ok {
			return cacheMeta{}, nil, false
		}
		docs = append(docs, cacheDoc{
			Line: int(line),
			Time: nanoTime(int64(ts)),
			Role: codeRole(rc),
			Text: text,
		})
	}
	if r.i != len(r.b) {
		return cacheMeta{}, nil, false
	}
	return meta, docs, true
}
