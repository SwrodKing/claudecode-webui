// 平台 id → 适配器的注册表。
package bot

import "sync"

var (
	adapterMu sync.RWMutex
	adapters  = map[string]Adapter{}
)

func registerAdapter(platform string, a Adapter) {
	adapterMu.Lock()
	adapters[platform] = a
	adapterMu.Unlock()
}

// AdapterFor 返回平台适配器。
func AdapterFor(platform string) (Adapter, bool) {
	adapterMu.RLock()
	defer adapterMu.RUnlock()
	a, ok := adapters[platform]
	return a, ok
}

// SupportedPlatform 报告平台是否有适配器（界面只列支持的平台）。
func SupportedPlatform(platform string) bool {
	_, ok := AdapterFor(platform)
	return ok
}
