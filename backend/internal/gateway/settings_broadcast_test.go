package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 设置变了要推一条 `settings.changed`，否则别的设备上「刚加的提供商」永远不出现。
//
// 回归的是这条报障：设备 A 添加了一个提供商，设备 B（前端没有刷新）进模型页看不到它。
// 根因是设置只在 `bootstrap` 里拉一次，本设备保存靠 `PUT` 的回包写回 store——
// 别的设备既收不到通知、也没有任何地方会去重拉。与对话列表是同一类问题
// （见 conversations_sync_test.go），所以解法也一样：后端说一声，前端重拉。
func TestPutSettingsBroadcastsSettingsChanged(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	putSettings(t, srv, `{"providers":[{"id":"gw","name":"网关","base_url":"https://relay.example","models":["m1"]}]}`)
	if n := countKind(rec.take(), "settings.changed"); n != 1 {
		t.Fatalf("保存提供商应推 1 条 settings.changed，得到 %d", n)
	}

	// 同一份内容再保存一次：什么都没变，不该让所有在线设备各拉一遍。
	putSettings(t, srv, `{"providers":[{"id":"gw","name":"网关","base_url":"https://relay.example","models":["m1"]}]}`)
	if n := countKind(rec.take(), "settings.changed"); n != 0 {
		t.Fatalf("内容没变的保存不该推，得到 %d", n)
	}
}

// 保存失败（校验不过）时不能推：前端会照着推送去拉一份，而那份里根本没有
// 用户刚提交的改动——「保存失败」与「保存成功但界面没变」两种症状会混成一种。
func TestFailedSettingsSaveDoesNotBroadcast(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	if res := putSettings(t, srv, `{"providers":[{"id":"a"},{"id":"a"}]}`); res.Code != http.StatusBadRequest {
		t.Fatalf("重复 ID 应 400，实际 %d", res.Code)
	}
	if n := countKind(rec.take(), "settings.changed"); n != 0 {
		t.Fatalf("保存失败不该推，得到 %d", n)
	}
}

// 沙箱开关与加速页走的是另外两条接口，但它们同样改的是同一份 settings：
// 不推的话，别的设备上「设置 → 部署」里的沙箱状态与本机对不上。
func TestApplySandboxBroadcastsSettingsChanged(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	// `restart: false`：只保存、不重开会话，本用例不关心会话。
	body := strings.NewReader(`{"enabled":false,"restart":false}`)
	res := httptest.NewRecorder()
	srv.Handler().ServeHTTP(res, httptest.NewRequest(http.MethodPost, "/api/sandbox/config", body))
	if res.Code != http.StatusOK {
		t.Fatalf("POST /api/sandbox/config = %d: %s", res.Code, res.Body.String())
	}
	if n := countKind(rec.take(), "settings.changed"); n != 1 {
		t.Fatalf("切沙箱开关应推 1 条 settings.changed，得到 %d", n)
	}
}

func TestApplyProxyBroadcastsSettingsChanged(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := &recClient{}
	srv.d.Hub.Subscribe(systemTopic, rec)

	res := httptest.NewRecorder()
	srv.Handler().ServeHTTP(res, httptest.NewRequest(http.MethodPost, "/api/settings/proxy",
		strings.NewReader(`{"proxy_url":"http://127.0.0.1:7890"}`)))
	if res.Code != http.StatusOK {
		t.Fatalf("POST /api/settings/proxy = %d: %s", res.Code, res.Body.String())
	}
	if n := countKind(rec.take(), "settings.changed"); n != 1 {
		t.Fatalf("改代理应推 1 条 settings.changed，得到 %d", n)
	}
}
