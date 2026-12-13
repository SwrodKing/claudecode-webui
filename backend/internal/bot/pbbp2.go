// 飞书长连接的帧编解码（官方 SDK 里的 `pbbp2.Frame`）。
//
// 帧格式：
//
//	message Header { string key = 1; string value = 2; }
//	message Frame  {
//	    uint64   seq_id  = 1;
//	    uint64   log_id  = 2;
//	    int32    service = 3;   // 取自 WSS 地址的 service_id 查询参数
//	    int32    method  = 4;   // 0 = CONTROL（心跳）, 1 = DATA（事件）
//	    repeated Header headers = 5;
//	    bytes    payload = 8;   // 业务载荷（JSON）
//	}
//
// **手写而不是引 protobuf 运行时**：go.mod 至今只有 module 一行，这两个消息的
// 字段少且稳定，编解码不到两百行；引一个 protobuf 运行时 + 代码生成步骤，换来的是
// 每个构建都要多一条工具链依赖。与 wsc.go 手写 WebSocket 是同一个取舍。
//
// 只实现这两个消息需要的子集：varint / 长度前缀（wire type 0 与 2）。
// 未知字段按 wire type 跳过——平台加字段时我们不该整条连接读崩。
package bot

import (
	"errors"
	"fmt"
)

// larkFrame 是一帧。
type larkFrame struct {
	SeqID   uint64
	LogID   uint64
	Service int32
	Method  int32
	Headers []larkHeader
	Payload []byte
}

// larkHeader 是帧头的一个键值对。
type larkHeader struct {
	Key   string
	Value string
}

// 帧的 method 取值。
const (
	larkMethodControl = 0
	larkMethodData    = 1
)

// 帧头的固定键名（`type` 的取值另见 larkType*）。
const (
	larkHeaderType      = "type"
	larkHeaderMessageID = "message_id"
	larkHeaderSum       = "sum"
	larkHeaderSeq       = "seq"
	larkHeaderBizRT     = "biz_rt"
)

// 帧头 `type` 的取值。
const (
	larkTypeEvent = "event"
	larkTypeCard  = "card"
	larkTypePing  = "ping"
	larkTypePong  = "pong"
)

// get 取一个帧头的值（没有就是空串）。
func (f larkFrame) get(key string) string {
	for _, h := range f.Headers {
		if h.Key == key {
			return h.Value
		}
	}
	return ""
}

// withHeader 返回追加了一个帧头的副本（ACK 要带 `biz_rt`）。
func (f larkFrame) withHeader(key, value string) larkFrame {
	out := f
	out.Headers = append(append([]larkHeader(nil), f.Headers...), larkHeader{Key: key, Value: value})
	return out
}

// 帧编码时的字段号。
const (
	larkFieldSeqID   = 1
	larkFieldLogID   = 2
	larkFieldService = 3
	larkFieldMethod  = 4
	larkFieldHeaders = 5
	larkFieldPayload = 8
)

// marshal 把帧编成 protobuf。
//
// 字段按号码顺序写；零值也照写（seq_id / service 为 0 时省略也合法，但平台侧的
// 官方实现总是写全，跟着写省掉一类「对端拿不到这个字段」的怀疑）。
func (f larkFrame) marshal() []byte {
	buf := make([]byte, 0, 64+len(f.Payload))
	buf = appendVarintField(buf, larkFieldSeqID, f.SeqID)
	buf = appendVarintField(buf, larkFieldLogID, f.LogID)
	buf = appendVarintField(buf, larkFieldService, uint64(int64(f.Service)))
	buf = appendVarintField(buf, larkFieldMethod, uint64(int64(f.Method)))
	for _, h := range f.Headers {
		body := make([]byte, 0, len(h.Key)+len(h.Value)+8)
		body = appendStringField(body, 1, h.Key)
		body = appendStringField(body, 2, h.Value)
		buf = appendBytesField(buf, larkFieldHeaders, body)
	}
	if len(f.Payload) > 0 {
		buf = appendBytesField(buf, larkFieldPayload, f.Payload)
	}
	return buf
}

// unmarshalLarkFrame 解一帧。截断或线型不认识时报错（不猜）。
func unmarshalLarkFrame(raw []byte) (larkFrame, error) {
	var f larkFrame
	for len(raw) > 0 {
		tag, n := readUvarint(raw)
		if n <= 0 {
			return larkFrame{}, errors.New("bot/lark: 帧截断（字段号）")
		}
		raw = raw[n:]
		field := tag >> 3
		wire := tag & 0x7
		switch wire {
		case 0: // varint
			v, n := readUvarint(raw)
			if n <= 0 {
				return larkFrame{}, errors.New("bot/lark: 帧截断（varint）")
			}
			raw = raw[n:]
			switch field {
			case larkFieldSeqID:
				f.SeqID = v
			case larkFieldLogID:
				f.LogID = v
			case larkFieldService:
				f.Service = int32(int64(v))
			case larkFieldMethod:
				f.Method = int32(int64(v))
			}
		case 2: // 长度前缀
			ln, n := readUvarint(raw)
			if n <= 0 || ln > uint64(len(raw)-n) {
				return larkFrame{}, errors.New("bot/lark: 帧截断（长度）")
			}
			body := raw[n : n+int(ln)]
			raw = raw[n+int(ln):]
			switch field {
			case larkFieldHeaders:
				h, err := unmarshalLarkHeader(body)
				if err != nil {
					return larkFrame{}, err
				}
				f.Headers = append(f.Headers, h)
			case larkFieldPayload:
				f.Payload = append([]byte(nil), body...)
			}
		case 5: // 定长 32 位：本协议不用，但要跳过
			if len(raw) < 4 {
				return larkFrame{}, errors.New("bot/lark: 帧截断（fixed32）")
			}
			raw = raw[4:]
		case 1: // 定长 64 位
			if len(raw) < 8 {
				return larkFrame{}, errors.New("bot/lark: 帧截断（fixed64）")
			}
			raw = raw[8:]
		default:
			return larkFrame{}, fmt.Errorf("bot/lark: 不认识的 wire type %d", wire)
		}
	}
	return f, nil
}

// unmarshalLarkHeader 解一个帧头。
func unmarshalLarkHeader(raw []byte) (larkHeader, error) {
	var h larkHeader
	for len(raw) > 0 {
		tag, n := readUvarint(raw)
		if n <= 0 {
			return h, errors.New("bot/lark: 帧头截断")
		}
		raw = raw[n:]
		field := tag >> 3
		wire := tag & 0x7
		if wire != 2 {
			// 帧头只有两个字符串字段；别的线型按 varint 跳过，免得读崩。
			if wire == 0 {
				_, n := readUvarint(raw)
				if n <= 0 {
					return h, errors.New("bot/lark: 帧头截断")
				}
				raw = raw[n:]
				continue
			}
			return h, fmt.Errorf("bot/lark: 帧头不认识的 wire type %d", wire)
		}
		ln, n := readUvarint(raw)
		if n <= 0 || ln > uint64(len(raw)-n) {
			return h, errors.New("bot/lark: 帧头截断")
		}
		val := string(raw[n : n+int(ln)])
		raw = raw[n+int(ln):]
		switch field {
		case 1:
			h.Key = val
		case 2:
			h.Value = val
		}
	}
	return h, nil
}

func appendVarintField(buf []byte, field int, v uint64) []byte {
	buf = appendUvarint(buf, uint64(field)<<3|0)
	return appendUvarint(buf, v)
}

func appendStringField(buf []byte, field int, s string) []byte {
	if s == "" {
		return buf
	}
	return appendBytesField(buf, field, []byte(s))
}

func appendBytesField(buf []byte, field int, b []byte) []byte {
	buf = appendUvarint(buf, uint64(field)<<3|2)
	buf = appendUvarint(buf, uint64(len(b)))
	return append(buf, b...)
}

func appendUvarint(buf []byte, v uint64) []byte {
	for v >= 0x80 {
		buf = append(buf, byte(v)|0x80)
		v >>= 7
	}
	return append(buf, byte(v))
}

// readUvarint 读一个 varint，返回消耗的字节数（0 = 数据不够）。
func readUvarint(b []byte) (uint64, int) {
	var v uint64
	for i := 0; i < len(b) && i < 10; i++ {
		c := b[i]
		v |= uint64(c&0x7f) << (7 * uint(i))
		if c < 0x80 {
			return v, i + 1
		}
	}
	return 0, 0
}
