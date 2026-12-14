package gateway

import (
	"context"
	"os"
	"strconv"
	"time"
)

// schedulesWatchInterval 是盯 schedules.json 的轮询间隔。
//
// 自动化任务有三个写入方：面板的 HTTP 接口（本进程）、调度循环的投递记账（本进程）、
// 以及 `ccweb mcp-ccweb` 子进程（模型建的提醒，**另一个进程**直接写文件）。前两个
// 写完之后本来可以顺手广播，第三个没有 Hub、推不出来——只能由主进程盯文件。
// 既然都要盯，就让这一个循环统一覆盖三种来源：一轮只 stat 一次，代价可以忽略
// （比 git watch 每 3 秒 spawn 一次 git status 轻得多）。
//
// 变量而不是常量：测试要把它调小。
var schedulesWatchInterval = 3 * time.Second

// StartSchedulesWatchLoop 盯 schedules.json 的变化，变了就广播 `schedules.changed`。
//
// 第一轮只建立基线、不广播：启动那一刻文件里是什么，前端首屏自己会 `load()`。
//
// 为什么不直接在各个写入口广播：`ccweb mcp-ccweb` 是独立子进程（模型建提醒走它），
// 它没有 Hub、也拿不到网关的 Server，推不出来。只给 HTTP 接口加广播的话，
// 「模型建了一条提醒」在别的设备上仍然永远看不见——那正是这类「跨设备不同步」
// 最容易漏的一半。
//
// **它也会为「到点投递」记账而推**：调度循环写回运行记录与下一次时间时文件同样变，
// 所以调度器不需要另外挂 OnChange 钩子（两条路都推会让一次投递惊动两遍）。
// 代价是投递之后最多延迟一个 interval 才推；任务最小间隔是 1 分钟、规则最小粒度
// 也是分钟，3 秒足够。**别为它把调度器 tick 的频率或这里的 interval 调小**——
// 这是 NAS 上的常驻循环。
func (s *Server) StartSchedulesWatchLoop(ctx context.Context) {
	if s.d.Schedules == nil {
		return
	}
	path := s.d.Schedules.Path()
	last := schedulesFingerprint(path)
	for {
		timer := time.NewTimer(schedulesWatchInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		cur := schedulesFingerprint(path)
		if cur == last {
			continue
		}
		last = cur
		s.BroadcastSchedulesChanged()
	}
}

// schedulesFingerprint 给任务文件算一个「变了没有」的指纹：mtime + size。
//
// 与 `schedule.Store.reloadLocked` 用同一对判据（那边也是 mtime/size），两处口径
// 一致才不会出现「Store 重读了、界面却没收到推送」。文件不存在时返回空串：从
// 「没有文件」到「有了」也是一次变化（空串 ≠ 非空串），要推。
func schedulesFingerprint(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return st.ModTime().String() + ":" + strconv.FormatInt(st.Size(), 10)
}
