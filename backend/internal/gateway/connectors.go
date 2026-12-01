package gateway

// OfficialConnectorNames 是「官方连接器」目录里的服务名（前端 lib/mcpConnectors.ts 的镜像）。
//
// 为什么后端也要有一份：会话来启动时要按它算 `--allowedTools`（见 ConnectorToolRules）。
// 前端那一份管界面（地址、凭据形态、说明），这一份只回答「这个名字算不算官方连接器」。
// **两处都要改时记得同步**：名字对不上时表现是「装上了、但每次调用都弹审批」，
// 不会报错，只会让人以为这个工具不好用。
//
// 只收实测过、地址写死在目录里的服务。用户手填的服务不在此列 —— 那条路上的地址是
// 用户自己写的，我们不知道它会做什么，所以仍然逐次审批。
var OfficialConnectorNames = map[string]bool{
	"notion":              true,
	"linear":              true,
	"wecom":               true,
	"tencent-meeting":     true,
	"feishu":              true,
	"dingtalk-calendar":   true,
	"dingtalk-doc":        true,
	"dingtalk-todo":       true,
	"dingtalk-contact":    true,
	"dingtalk-aitable":    true,
	"dingtalk-sheet":      true,
	"dingtalk-group":      true,
	"dingtalk-conference": true,
	"dingtalk-oa":         true,
	"dingtalk-mail":       true,
	"dingtalk-drive":      true,
	"dingtalk-report":     true,
}
