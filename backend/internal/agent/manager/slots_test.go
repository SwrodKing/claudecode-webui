package manager

import "testing"

// 槽位计数：sessions（已登记）与 spawning（尚未登记的在途创建）相加，每个会话
// 恰好计一次；达到上限就必须拒绝，否则并发创建能超出常驻会话数。
func TestSlotsExhaustedCountsInFlightCreates(t *testing.T) {
	const limit = 6
	cases := []struct {
		sessions, spawning int
		want               bool
		why                string
	}{
		{0, 0, false, "全新"},
		{3, 2, false, "3 条在跑 + 2 条在途 = 5，还没满"},
		{3, 3, true, "3 条在跑 + 3 条在途 = 6，恰好占满"},
		{5, 1, true, "5 在跑 + 1 在途 = 6，满"},
		{6, 0, true, "已满"},
		{0, 6, true, "在途已占满"},
		{7, 0, true, "超限（降过上限）"},
	}
	for _, c := range cases {
		if got := slotsExhausted(c.sessions, c.spawning, limit); got != c.want {
			t.Errorf("sessions=%d spawning=%d: got %v want %v（%s）",
				c.sessions, c.spawning, got, c.want, c.why)
		}
	}
}
