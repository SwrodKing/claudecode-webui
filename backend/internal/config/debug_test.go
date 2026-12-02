package config

import (
	"strings"
	"testing"
)

// 调试通道**免访问密码**，所以「绑到哪里」是它的全部安全边界。
// 这些用例钉住那条边界：任何非回环地址都必须被改写或拒绝，不允许原样通过。
func TestNormalizeDebugAddr(t *testing.T) {
	ok := []struct{ in, want string }{
		// 空串 = 调试模式关闭，不是「绑到所有网卡」。
		{"", ""},
		{"   ", ""},
		// 只给端口：补回环主机。
		{"3141", "127.0.0.1:3141"},
		{"0", "127.0.0.1:0"},
		// 回环的各种写法原样保留。
		{"127.0.0.1:8080", "127.0.0.1:8080"},
		{"localhost:8080", "localhost:8080"},
		{"[::1]:8080", "[::1]:8080"},
		// **非回环一律改写**成回环，端口保留：用户表达的是「开调试」，
		// 地址那一半没有可接受的非回环取值。
		{"0.0.0.0:8080", "127.0.0.1:8080"},
		{"[::]:8080", "127.0.0.1:8080"},
		{"192.168.5.222:8080", "127.0.0.1:8080"},
		{"example.com:8080", "127.0.0.1:8080"},
		{"0.0.0.0:0", "127.0.0.1:0"},
	}
	for _, tc := range ok {
		got, err := NormalizeDebugAddr(tc.in)
		if err != nil {
			t.Fatalf("NormalizeDebugAddr(%q) 报错: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("NormalizeDebugAddr(%q) = %q，期望 %q", tc.in, got, tc.want)
		}
		// 不变量：只要结果非空，主机必须是回环（否则免密入口就开到局域网上了）。
		if got != "" {
			host := got[:strings.LastIndex(got, ":")]
			host = strings.Trim(host, "[]")
			if host != "127.0.0.1" && host != "localhost" && host != "::1" {
				t.Fatalf("NormalizeDebugAddr(%q) = %q，主机不是回环", tc.in, got)
			}
		}
	}

	// 端口非法要**报错**而不是悄悄换成随机端口：那会让人以为配置生效了。
	bad := []string{"abc", "127.0.0.1:abc", "127.0.0.1:70000", "-1", "127.0.0.1:999999"}
	for _, in := range bad {
		if got, err := NormalizeDebugAddr(in); err == nil {
			t.Fatalf("NormalizeDebugAddr(%q) 应当报错，却返回 %q", in, got)
		}
	}
}

func TestParseArgsDebug(t *testing.T) {
	cases := []struct {
		name  string
		args  []string
		set   bool
		value string
		rest  []string
	}{
		{"没有开关", []string{"mcp-web"}, false, "", []string{"mcp-web"}},
		{"裸开关", []string{"--debug"}, true, "", []string{}},
		{"等号形式", []string{"--debug=127.0.0.1:9000"}, true, "127.0.0.1:9000", []string{}},
		{"单横线等号", []string{"-debug=0"}, true, "0", []string{}},
		{"空格形式", []string{"--debug", "127.0.0.1:9001"}, true, "127.0.0.1:9001", []string{}},
		// 下一个参数是另一个开关时不能当地址吞掉。
		{"后面跟着开关", []string{"--debug", "--verbose"}, true, "", []string{"--verbose"}},
		// `--` 之后一律原样保留（约定俗成：那是给子命令的）。
		{"双横线之后", []string{"--debug", "--", "--debug"}, true, "", []string{"--", "--debug"}},
		{"保留其它参数", []string{"--debug=0", "extra"}, true, "0", []string{"extra"}},
	}
	for _, tc := range cases {
		got := ParseArgsDebug(tc.args)
		if got.Set != tc.set || got.Value != tc.value {
			t.Fatalf("%s: got set=%v value=%q，期望 set=%v value=%q", tc.name, got.Set, got.Value, tc.set, tc.value)
		}
		if strings.Join(got.Rest, "\x00") != strings.Join(tc.rest, "\x00") {
			t.Fatalf("%s: rest = %v，期望 %v", tc.name, got.Rest, tc.rest)
		}
	}
}

// 环境变量也要能开调试模式（部署脚本用），但要原样透传交给 NormalizeDebugAddr——
// 这里不做校验，避免两处规则漂移。
func TestDebugAddrFromEnv(t *testing.T) {
	t.Setenv("CCWEB_DEBUG_ADDR", " 0.0.0.0:8080 ")
	if got := debugAddrFromEnv(); got != "0.0.0.0:8080" {
		t.Fatalf("debugAddrFromEnv() = %q", got)
	}
	t.Setenv("CCWEB_DEBUG_ADDR", "")
	if got := debugAddrFromEnv(); got != "" {
		t.Fatalf("未设置时应为空串，得到 %q", got)
	}
}

// IsLoopbackHost 是「免密入口能不能绑这个地址」的唯一判据（gateway 也用它），
// 所以大小写与空白都不能成为绕过它的缝隙。
func TestIsLoopbackHost(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "localhost", "LOCALHOST", " localhost ", "::1"} {
		if !IsLoopbackHost(host) {
			t.Fatalf("IsLoopbackHost(%q) 应为 true", host)
		}
	}
	for _, host := range []string{"", "0.0.0.0", "::", "192.168.5.222", "example.com", "127.0.0.2", "localhost.evil.com"} {
		if IsLoopbackHost(host) {
			t.Fatalf("IsLoopbackHost(%q) 应为 false", host)
		}
	}
}
