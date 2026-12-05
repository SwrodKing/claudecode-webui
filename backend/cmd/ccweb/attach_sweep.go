package main

import (
	"context"
	"log"
	"time"

	"ccweb/backend/internal/attachstore"
)

// attachStoreTTL 是「没人引用之后，草稿附件还能留多久」。
//
// 为什么需要过期而不是只靠引用计数：草稿清单存在浏览器 localStorage 里，用户在一台
// 设备上粘了图却再也不回来（清了浏览器数据、换设备、用了隐私窗口），这条引用就永远
// 没人来释放。没有 TTL，数据目录只增不减，一年下来会躺满别人随手粘贴的截图。
//
// 取 30 天而不是更短：草稿本身（`lib/drafts.ts` 的 `DRAFT_MAX_AGE_MS`）就是 30 天过期，
// 两边对齐才不会出现「正文还在、图先没了」。宁可多留，不能删得比正文还早。
const attachStoreTTL = 30 * 24 * time.Hour

// attachSweepInterval 是后台清理的间隔。
//
// 一天一次就够：TTL 是 30 天量级，早跑晚跑几小时没有区别；而每次 Sweep 要读一遍
// 索引文件，跑得太勤在 NAS 上只是白耗 I/O。
const attachSweepInterval = 24 * time.Hour

// startAttachSweep 起一个后台循环，定期清掉过期且无人引用的草稿附件。
//
// 启动时先不跑：进程刚起来时正忙（装配、注册 MCP），而这件事一点也不急。
// 第一次清理在启动一个间隔之后。
func startAttachSweep(ctx context.Context, store *attachstore.Store, logger *log.Logger) {
	if store == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(attachSweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				removed, err := store.Sweep()
				if err != nil {
					logger.Printf("清理草稿附件失败: %v", err)
					continue
				}
				// 只在真的清掉了东西时记一行：正常路径的日志是噪音（见 AGENTS 约定 9）。
				if removed > 0 {
					logger.Printf("已清理 %d 份过期草稿附件", removed)
				}
			}
		}
	}()
}
