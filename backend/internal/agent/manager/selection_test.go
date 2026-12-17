package manager

import (
	"testing"

	"ccweb/backend/internal/settings"
)

// 对话记录的提供商已被删除 / 模型为空时，必须整份回落到全局选中：不能拿旧模型名
// 配全局提供商的地址与密钥（混搭会打错上游，元数据也会记错）。
func TestResolveCreateSelectionFallback(t *testing.T) {
	base := settings.Settings{
		Providers: []settings.Provider{
			{ID: "a", Name: "A", BaseURL: "http://a", Models: []string{"mA"}, ModelMeta: map[string]settings.ModelSpec{"mA": {ReasoningEfforts: []string{"high"}}}},
			{ID: "b", Name: "B", BaseURL: "http://b", Models: []string{"mB"}, ModelMeta: map[string]settings.ModelSpec{"mB": {ReasoningEfforts: []string{"low"}}}},
		},
		Selected: settings.Selection{Provider: "b", Model: "mB", Effort: "low"},
	}

	// 记录指向仍存在的提供商：按记录走（effort 空串也是有效值）。
	got, model := resolveCreateSelection(base, ModelRef{Provider: "a", Model: "mA", Effort: "", Set: true}, "")
	if model != "mA" || got.Selected.Provider != "a" || got.DefaultEffort() != "" {
		t.Fatalf("按记录起会话失败: model=%q selected=%+v effort=%q", model, got.Selected, got.DefaultEffort())
	}

	// 记录指向已删除的提供商：整份回落全局。
	got, model = resolveCreateSelection(base, ModelRef{Provider: "gone", Model: "mOld", Effort: "high", Set: true}, "")
	if model != "mB" || got.Selected.Provider != "b" || got.DefaultEffort() != "low" {
		t.Fatalf("提供商已删时应整份回落全局: model=%q selected=%+v effort=%q", model, got.Selected, got.DefaultEffort())
	}

	// 非 Set 的老接口只传 model：保持「model 优先、其余取全局」。
	got, model = resolveCreateSelection(base, ModelRef{Model: "custom"}, "")
	if model != "custom" || got.Selected.Provider != "b" {
		t.Fatalf("老接口行为变了: model=%q selected=%+v", model, got.Selected)
	}
}
