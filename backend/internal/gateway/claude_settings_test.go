package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 保留期必须同时写进 claude 的用户级 settings.json。
//
// 理由不是「顺手」：`--settings` 只作用于我们起的进程，用户自己开终端跑 `claude`
// 的那个看不到它、会退回 CLI 默认的 30 天，而 sweep 是**全局**的（用跑它的进程
// 那份保留期扫所有 project 目录）。所以「面板设 180 + 终端裸跑」会让裸跑那次
// 把 ccweb 的转录按 30 天删掉——实测删过 567 条。
func TestApplyUserRetentionWritesCleanupPeriodDays(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".claude", "settings.json")

	// 首次：目录与文件都不存在，要能建出来。
	if err := applyUserRetention(home, 180); err != nil {
		t.Fatalf("applyUserRetention: %v", err)
	}
	if got := readRetention(t, path); got != 180 {
		t.Fatalf("cleanupPeriodDays = %d, want 180", got)
	}

	// 再改一次：覆盖这个键。
	if err := applyUserRetention(home, 3650); err != nil {
		t.Fatalf("applyUserRetention: %v", err)
	}
	if got := readRetention(t, path); got != 3650 {
		t.Fatalf("cleanupPeriodDays = %d, want 3650", got)
	}
}

// 用户的 settings.json 里有 claude 自己的别的键（theme、enabledPlugins…），
// 还有我们不认识的新键——**一个都不能丢**。这条钉住的是「按 map 读改写」而不是
// 「反序列化进结构体」：后者会把没声明的字段全部抹掉，等于替用户删配置。
func TestApplyUserRetentionKeepsOtherKeys(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	original := `{
  "theme": "auto",
  "enabledPlugins": {},
  "cleanupPeriodDays": 30,
  "someFutureKey": {"nested": [1, 2, 3]}
}`
	if err := os.WriteFile(path, []byte(original), 0o640); err != nil {
		t.Fatal(err)
	}

	if err := applyUserRetention(home, 180); err != nil {
		t.Fatalf("applyUserRetention: %v", err)
	}

	var top map[string]json.RawMessage
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("写出来的不是合法 JSON: %v\n%s", err, b)
	}
	if got := readRetention(t, path); got != 180 {
		t.Fatalf("cleanupPeriodDays = %d, want 180", got)
	}
	for _, k := range []string{"theme", "enabledPlugins", "someFutureKey"} {
		if _, ok := top[k]; !ok {
			t.Fatalf("别的键 %q 被写丢了: %s", k, b)
		}
	}
	var theme string
	if err := json.Unmarshal(top["theme"], &theme); err != nil || theme != "auto" {
		t.Fatalf("theme 被改坏了: %s", top["theme"])
	}

	// 权限沿用用户原有的（0640），不能因为一次写入变成 0600/0644。
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o640 {
		t.Fatalf("文件权限 = %o, want 640（KeepPerm：这是用户自己的文件）", perm)
	}
}

// 文件坏了（手写了一半）时**不要覆盖**：覆盖等于替用户删掉整份配置。
func TestApplyUserRetentionLeavesBrokenFileAlone(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	broken := `{"theme": "auto", `
	if err := os.WriteFile(path, []byte(broken), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := applyUserRetention(home, 180); err == nil {
		t.Fatal("坏文件应当报错，而不是被覆盖")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != broken {
		t.Fatalf("文件被改动了，期望原样保留:\n%s", b)
	}
}

// 非法值不落到用户文件里：CLI 读到 0 会拒绝启动，那是所有会话都起不来；
// 而 30 以下（下限）是「一次删掉一大批还能用的历史」，同样不该写进去。
func TestApplyUserRetentionRejectsInvalidDays(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".claude", "settings.json")
	for _, bad := range []int{0, -1, 29, 3651} {
		if err := applyUserRetention(home, bad); err == nil {
			t.Fatalf("%d 天应被拒绝", bad)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("%d 天不该写出文件", bad)
		}
	}
}

// ClaudeHome 为空（老装配 / 单测）时什么都不做，也不报错。
func TestApplyUserRetentionNoHome(t *testing.T) {
	if err := applyUserRetention("", 180); err != nil {
		t.Fatalf("空 HOME 不该报错: %v", err)
	}
}

// 署名开关：关 = 在用户级 settings.json 里写一份**对象形态**的 attribution
// （三个子键全空/假），开 = 把这个键删掉（缺省就是 CLI 的默认署名）。
//
// **不能写成 `"attribution": false`**：标量形式要到 2.1.281 才被接受，更早的 CLI
// 会把整份 settings.json 判成坏文件跳过——连带 cleanupPeriodDays 一起失效，
// 转录就会被按 30 天清掉。这条用键的形状钉住。
func TestApplyUserAttributionWritesObjectForm(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".claude", "settings.json")

	// 关：目录与文件都不存在时也要能建出来。
	if err := applyUserAttribution(home, false); err != nil {
		t.Fatalf("applyUserAttribution: %v", err)
	}
	var top map[string]json.RawMessage
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s: %v", path, err)
	}
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("写出来的不是合法 JSON: %v\n%s", err, b)
	}
	raw, ok := top["attribution"]
	if !ok {
		t.Fatalf("attribution 没写进去: %s", b)
	}
	// 顶层必须是对象：`false` 这种标量在旧版本上会让整份文件被跳过。
	if trimmed := string(bytes.TrimSpace(raw)); !strings.HasPrefix(trimmed, "{") {
		t.Fatalf("attribution 必须是对象形态，实际 %s", trimmed)
	}
	var attribution struct {
		Commit     string `json:"commit"`
		PR         string `json:"pr"`
		SessionURL bool   `json:"sessionUrl"`
	}
	if err := json.Unmarshal(raw, &attribution); err != nil {
		t.Fatalf("解析 attribution: %v（%s）", err, raw)
	}
	if attribution.Commit != "" || attribution.PR != "" || attribution.SessionURL {
		t.Fatalf("三个子键都要清空/置假: %s", raw)
	}

	// 开：删掉这个键，而不是写 true（写 true 同样只有较新版本认）。
	if err := applyUserAttribution(home, true); err != nil {
		t.Fatalf("applyUserAttribution(true): %v", err)
	}
	b, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// **换一个新的 map 解**：Unmarshal 进非 nil 的 map 是合并语义，
	// 复用上面那个 top 会让已删掉的键继续留在里面，这条断言就永远不会失败。
	after := map[string]json.RawMessage{}
	if err := json.Unmarshal(b, &after); err != nil {
		t.Fatalf("解析: %v\n%s", err, b)
	}
	if _, ok := after["attribution"]; ok {
		t.Fatalf("开启时应删掉这个键（缺省即默认署名）: %s", b)
	}
}

// 与保留期同一个文件：**一个键都不能丢**。这条钉住「按 map 读改写」——
// 反序列化进结构体再写回会把没声明的字段全部抹掉，等于替用户删配置。
func TestApplyUserAttributionKeepsOtherKeys(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	original := `{
  "cleanupPeriodDays": 365,
  "theme": "auto",
  "someFutureKey": {"nested": [1, 2, 3]}
}`
	if err := os.WriteFile(path, []byte(original), 0o640); err != nil {
		t.Fatal(err)
	}

	if err := applyUserAttribution(home, false); err != nil {
		t.Fatalf("applyUserAttribution: %v", err)
	}

	var top map[string]json.RawMessage
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("写出来的不是合法 JSON: %v\n%s", err, b)
	}
	if got := readRetention(t, path); got != 365 {
		t.Fatalf("cleanupPeriodDays = %d, want 365（被连带改坏了）", got)
	}
	for _, k := range []string{"theme", "someFutureKey", "attribution"} {
		if _, ok := top[k]; !ok {
			t.Fatalf("键 %q 被写丢了: %s", k, b)
		}
	}

	// 权限沿用用户原有的（0640）。
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o640 {
		t.Fatalf("文件权限 = %o, want 640（KeepPerm：这是用户自己的文件）", perm)
	}
}

// 文件坏了就**不覆盖**（与保留期同一条规矩）：覆盖等于替用户删掉整份配置。
func TestApplyUserAttributionLeavesBrokenFileAlone(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	broken := `{"theme": "auto", `
	if err := os.WriteFile(path, []byte(broken), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyUserAttribution(home, false); err == nil {
		t.Fatal("坏文件应当报错，而不是被覆盖")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != broken {
		t.Fatalf("文件被改动了，期望原样保留:\n%s", b)
	}
}

// 开启且文件还不存在时**不要建文件**：缺省就是 CLI 的默认署名，写一个空壳
// 进去只是多一份要维护的配置。
func TestApplyUserAttributionNoFileWhenEnabling(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".claude", "settings.json")
	if err := applyUserAttribution(home, true); err != nil {
		t.Fatalf("applyUserAttribution(true): %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("开启时不该建文件: %v", err)
	}
}

func TestApplyUserAttributionNoHome(t *testing.T) {
	if err := applyUserAttribution("", false); err != nil {
		t.Fatalf("空 HOME 不该报错: %v", err)
	}
}

func readRetention(t *testing.T, path string) int {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s: %v", path, err)
	}
	var top struct {
		CleanupPeriodDays int `json:"cleanupPeriodDays"`
	}
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("解析 %s: %v", path, err)
	}
	return top.CleanupPeriodDays
}

// 端到端：PUT /api/settings 的保留期要真的落到 claude 的用户级 settings.json。
//
// 单测 applyUserRetention 只证明「函数能用」，这条证明「保存路径接上了」——
// 接线漏掉时的症状是最坏的：面板上写着 180，而终端裸跑 claude 仍按 30 天扫全库。
func TestPutSettingsSyncsUserRetention(t *testing.T) {
	srv, _ := newTestServer(t, "")
	home := t.TempDir()
	srv.d.Cfg.ClaudeHome = home

	if rec := putSettings(t, srv, `{"cleanup_period_days": 365}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d: %s", rec.Code, rec.Body.String())
	}
	path := filepath.Join(home, ".claude", "settings.json")
	if got := readRetention(t, path); got != 365 {
		t.Fatalf("用户级 settings.json 的 cleanupPeriodDays = %d, want 365", got)
	}

	// 同一份请求别的内容（不碰保留期）不该去写用户的文件：那是别人的配置文件，
	// 只在用户真的改了保留期时才动它。
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if rec := putSettings(t, srv, `{"font_size": 16}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d", rec.Code)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatalf("没碰保留期的保存改动了用户的 settings.json:\n前 %s\n后 %s", before, after)
	}
}

// 端到端：PUT /api/settings 的署名开关也要真的落到 claude 的用户级 settings.json。
//
// 这条补的是**保存路径的接线**（与保留期那条同一理由）：单测只证明
// applyUserAttribution 能用。接线漏掉时的症状最坏——面板上写着「关闭」，
// 而用户在终端里跑 claude 提交时照样带 `Co-Authored-By`。
func TestPutSettingsSyncsUserAttribution(t *testing.T) {
	srv, _ := newTestServer(t, "")
	home := t.TempDir()
	srv.d.Cfg.ClaudeHome = home

	path := filepath.Join(home, ".claude", "settings.json")
	readAttribution := func() (json.RawMessage, bool) {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("读取 %s: %v", path, err)
		}
		top := map[string]json.RawMessage{}
		if err := json.Unmarshal(b, &top); err != nil {
			t.Fatalf("解析 %s: %v", path, err)
		}
		raw, ok := top["attribution"]
		return raw, ok
	}

	// 关闭（也是默认值）：写成对象形态。
	if rec := putSettings(t, srv, `{"commit_attribution": false}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d: %s", rec.Code, rec.Body.String())
	}
	raw, ok := readAttribution()
	if !ok {
		t.Fatal("commit_attribution=false 应当把 attribution 写进用户级 settings.json")
	}
	if trimmed := strings.TrimSpace(string(raw)); !strings.HasPrefix(trimmed, "{") {
		t.Fatalf("必须是对象形态，不能是标量 false（旧版 CLI 会跳过整份文件）: %s", trimmed)
	}

	// 开启：键被删掉，缺省即 CLI 默认署名。
	if rec := putSettings(t, srv, `{"commit_attribution": true}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d", rec.Code)
	}
	if _, ok := readAttribution(); ok {
		t.Fatal("commit_attribution=true 应当删掉 attribution（缺省即默认署名）")
	}

	// 保留期那条同步不能把署名顶掉，反之亦然：两处写的是同一份文件。
	if rec := putSettings(t, srv, `{"commit_attribution": false, "cleanup_period_days": 365}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT code = %d", rec.Code)
	}
	if _, ok := readAttribution(); !ok {
		t.Fatal("同一份补丁里的署名被保留期挤掉了")
	}
	if got := readRetention(t, path); got != 365 {
		t.Fatalf("同一份补丁里的保留期被署名挤掉了: cleanupPeriodDays = %d", got)
	}
}
