// 内置 Office MCP 服务：`ccweb mcp-office`。
//
// 为什么要有它：本项目的会话是 claude 在跑。它能写 docx/xlsx/pptx（在 Bash 里跑
// python-docx 之类的脚本），但**看不到自己写出来的东西长什么样**——python-docx
// 不分页、python-pptx 不排版、openpyxl 连公式都不算。结果就是「文件生成了，但版面
// 是错的」，而模型没有任何手段发现这件事。
//
// 五个工具分两类：
//
//	生成
//	  office_create   按结构化 spec 产出 docx / xlsx / pptx（不要求模型写 Python）
//	看 / 转 / 算
//	  office_render      把文档页 / 幻灯片 / 工作表区域渲染成图片，模型能真的看见
//	  office_convert     转格式（含导出 PDF），拿去交付、拿去打印
//	  office_recalculate 真算工作表公式，而不是读 openpyxl 那份可能缺失的缓存值
//	自述
//	  office_env         工具链状态（解释器在哪、库装没装）
//
// **为什么生成也要做成工具**：只给「看 / 转 / 算」的话，生成这条路要模型自己
// 写 Python——它得先想到调 office_env、用对解释器、记住中文字体要单独设
// eastAsia、公式写进去不算数。任何一步漏掉，症状都是「生成了但不对」或者
// ModuleNotFoundError（看起来像库没装，其实是解释器错了）。office_create 用
// schema 把这几个坑挡住，模型只需要给内容。
//
// 为什么自己不实现转换：Word/PPT 的排版引擎是几百万行 C++，重写不现实。用的是
// DeepSeek 独立发布的 `@deepseek-ai/libreoffice-kit`——把 LibreOffice 核心编译成
// Node 可调用的引擎（native .so 或 WASM），对外给一个 `dsoffice` CLI。**它不需要
// 系统装 LibreOffice**（那正是它比「起一个 soffice 容器」更适合本机部署的地方），
// 引擎包由 internal/officebin 托管下载。
//
// 为什么这条服务不像别的内置服务那样默认注册：引擎要 260MB，没装的时候连不上、
// 每次会话启动都要超时一次。所以注册成一个在**MCP 卡里按需拉取**的服务
// （见 gateway/office_api.go），装完才写进 claude 的 mcpServers。
//
// 协议与 `ccweb mcp-web` 完全一致：stdio 上换行分隔的 JSON-RPC 2.0，
// **stdout 只能放协议帧**，日志一律走 stderr。
package main

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"ccweb/backend/internal/config"
	"ccweb/backend/internal/officebin"
	"ccweb/backend/internal/runtimebin"
)

// officeGenScript 是随二进制分发的生成器（Python）。
//
// 为什么把生成逻辑写成 Python 脚本、而不是用 Go 拼 OOXML：
// docx/xlsx/pptx 的包结构、样式继承、图表部件都有大量隐含约定，python-docx /
// openpyxl / python-pptx 已经把它们摸清了。用 Go 重写等于把那些坑重踩一遍，
// 而且我们已经在托管 Python 里装好了这三个库——直接调它们是最短的路。
//
//go:embed officegen.py
var officeGenScript []byte

// 工具名（claude 侧最终是 mcp__ccweb-office__<tool>）。
const (
	toolOfficeRender      = "office_render"
	toolOfficeConvert     = "office_convert"
	toolOfficeRecalculate = "office_recalculate"
	toolOfficeEnv         = "office_env"
	toolOfficeCreate      = "office_create"
)

// 单条命令的超时。渲染一个十页的 PPT 在 WASM 后端上要几秒到十几秒；
// 第一页还要付一次引擎冷启动（实测约 3 秒）。
const (
	officeCallTimeout = 90 * time.Second
	// officeMaxTimeout 是模型把工作量调得很大时的上限：MCP 的 tools/call 本身也有超时，
	// 等太久只会让整条调用一起失败。
	officeMaxTimeout = 5 * time.Minute
)

// officeScratchMaxAge 是临时产物（渲染图 / 转换输出）的保留时长。
//
// 给一天而不是「一小时」：模型可能先生成、几轮对话之后才回来 cp 那份 PDF，
// 而 cp 走的是 shell（我们看不到）。一天足够长到不会误删还要用的东西，
// 又足够短到不让磁盘被历史渲染图堆满——每次渲染 8 张 PNG，实测 1–2MB。
const officeScratchMaxAge = 24 * time.Hour

// officeEnvProbeTimeout 是 office_env 同步补测引擎后端的上限。
//
// 正常一次 capabilities 是 0.15–3 秒；引擎起不来时会一直卡到它自己超时，
// 那样这次 tools/call 就白等了。超时后按「未确认」措辞回答，不谎称好坏。
const officeEnvProbeTimeout = 20 * time.Second

// 一次渲染允许返回的图片张数与总字节上限。
//
// 与前端 `MAX_TOOL_IMAGES`（8 张 / 单张 4MB）对齐：多出来的图会在 normalize 那一层
// 被丢掉，与其让模型以为「渲染了二十页」不如在这里就说清只给了几张。
const (
	officeMaxImages      = 8
	officeMaxImageBytes  = 4 << 20
	officeMaxImagesBytes = 24 << 20
)

// officeInstructions 进 MCP initialize 的 instructions，claude 会把它并进系统提示。
//
// 写的都是「不说就会做错」的约定，不是功能介绍（工具描述里已有的不重复）：
//   - 生成用 office_create、看效果用 office_render（这是整套设计的分工，模型自己想不到）；
//   - pptx 改完**必须**渲染：python-pptx 读不出溢出、重叠、对比度；
//   - 输出的临时文件要用 shell 复制，不能就地改输入（工具不写工作区文件）；
//   - 公式别自己算：openpyxl 写了公式不等于算出了值；
//   - **不支持什么要写清楚**：模型的默认策略是「先试一下」，而 office_create 的
//     schema 里没有的字段，它要么自己发明一个（被 additionalProperties 拒掉，
//     白跑一轮），要么以为是自己参数写错了、反复重试。一份明确的边界清单比
//     「复杂版式做不到」这句笼统的话省得多。
const officeInstructions = "内置 Office 能力：office_create（生成）、office_render（渲染成图片看效果）、office_convert（转格式 / 导出 PDF）、office_recalculate（重算公式）、office_env（查工具链状态）。基于预编译 LibreOffice 引擎，不需要系统装 LibreOffice。" +
	"**要生成 docx / xlsx / pptx 就用 office_create**：给结构化内容（kind + blocks/sheets/slides），不要自己写 Python。" +
	"它已经处理好中文字体、表头样式、三种格式的基本版式。" +
	"**office_create 只覆盖「正文 / 标题 / 列表 / 表格 / 分页 / 图表」这几样**：docx 不支持插图、页眉页脚、目录、脚注、超链接、有序列表；xlsx 不支持合并单元格、单元格图表、数据透视；pptx 不支持母版、自定义主题、SmartArt、图片。" +
	"这些需求**不要反复重试 office_create**（schema 里没有对应字段，加不进去），改用 Bash 跑 Python 脚本（python-docx / python-pptx 已装好），或者告诉用户这一版做不到。" +
	"**做完要看**：office_create 只管内容与结构，读不出换行溢出、元素重叠、对比度；改过幻灯片内容或用户要求的是观感（字号、对齐、配色、间距、是否溢出）时，用 office_render 把那一页渲染出来看一遍再交付。" +
	"**不要就地改输入**：office_convert / office_recalculate 返回的是临时文件，用 shell 复制到目标位置；输入文件永远不被修改。" +
	"**公式**：office_create 写进 xlsx 的公式不会因为保存就有了值，需要计算后的数字时调 office_recalculate 再读回。" +
	"**旧格式**：.doc/.xls/.ppt 不能被 python 库读取，先用 office_convert 转成新格式再编辑。" +
	"渲染失败（整页全透明或空白而内容本该有）时不要假装成功：如实说「内容与结构检查通过，视觉检查未完成」。" +
	"**工具报「未安装」时不要去 pip install**：先调 office_env 看是引擎缺还是 Python 库缺，把「设置 → MCP → 内置 Office」这个入口告诉用户。"

// 文件扩展名 → 文档族。与 officebin 所用 CLI 的判据一致（扩展名决定文档类别）。
var officeFamilies = map[string]string{
	"doc": "text", "docx": "text", "odt": "text",
	"xls": "spreadsheet", "xlsx": "spreadsheet", "ods": "spreadsheet",
	"ppt": "presentation", "pptx": "presentation", "odp": "presentation",
	"pdf": "pdf",
}

// 各族可转成的格式（与 CLI capabilities 报的一致）。
var officeConvertTargets = map[string][]string{
	"text":         {"pdf", "docx", "odt", "txt"},
	"spreadsheet":  {"pdf", "xlsx", "ods", "csv"},
	"presentation": {"pdf", "pptx", "odp"},
}

// runMCPOffice 是子命令入口。
func runMCPOffice() int {
	dir := config.Load(version).OfficeDir
	mgr, err := officebin.Open(dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-office: 打开运行时目录: %v\n", err)
		return 1
	}

	// 收到信号就退出；在跑的 dsoffice 子命令由 ctx 取消（它会整组杀掉）。
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// 托管运行时（node / Python）：**必须接上**，否则引擎跑不起来。
	//
	// 踩过的坑：只在主进程接了这一层（officebin.SetRuntimes），以为够用了——
	// 但 `mcp-office` 是 claude 拉起的**独立进程**，它的 Manager 是这里新开的
	// 一个，没有任何人给它接 runtimebin，于是 node 查找退回到「只认 PATH」，
	// 而 claude 子进程的 PATH 里没有托管 node。表现是所有工具都报
	// 「找不到 node 运行时」，而主进程的 /api/office 一切正常。
	rt, rtErr := runtimebin.Open(config.Load(version).RuntimeDir)
	if rtErr != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-office: 打开运行时目录: %v\n", rtErr)
	}
	if rt != nil {
		// 把 Office 需要的库清单交过去：office_env 与安装都要它。
		pkgs := officebin.PyPkgs()
		rp := make([]runtimebin.PyPkg, 0, len(pkgs))
		for _, p := range pkgs {
			rp = append(rp, runtimebin.PyPkg{Name: p.Name, Version: p.Version})
		}
		rt.SetPyPackages(rp)
		mgr.SetRuntimes(runtimeAdapter{rt})
	}
	r := &officeRunner{mgr: mgr, runtimes: rt, ctx: ctx}

	// 回收上次留下的临时产物：render / convert / recalculate 的目录**故意不当场删**
	// （convert 的输出是要交给模型的临时文件，模型还得 cp 走），所以必须有人在
	// 后面收。这里放在进程启动时：每个 claude 会话拉起一次 mcp-office，频率刚好，
	// 也不用为它单开定时器。年龄阈值保证不会碰到别的进程正在写的那份。
	//
	// 以前没有这一步，而目录又建在 `office/tmp`（`staleVersions` 把它当成旧版本），
	// 于是「模型每生成一份文档，MCP 卡里就多一句『旧版本 tmp 仍占着磁盘』」。
	mgr.PruneScratch(officeScratchMaxAge)

	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	defer func() { _ = out.Flush() }()

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeRPC(out, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析失败: " + err.Error()}})
			continue
		}
		if resp, ok := r.handleRPC(req); ok {
			writeRPC(out, resp)
		}
	}
	if err := in.Err(); err != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-office: 读取 stdin: %v\n", err)
		return 1
	}
	return 0
}

// officeRunner 持有运行时管理器与进程级 ctx。
type officeRunner struct {
	mgr      *officebin.Manager
	runtimes *runtimebin.Manager
	ctx      context.Context
}

func (r *officeRunner) handleRPC(req rpcRequest) (rpcResponse, bool) {
	id := req.ID
	isNotification := len(req.ID) == 0

	switch req.Method {
	case "initialize":
		return rpcResponse{ID: id, Result: map[string]any{
			"protocolVersion": "2025-06-18",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "ccweb-office", "version": version},
			"instructions":    officeInstructions,
		}}, true
	case "notifications/initialized", "initialized", "notifications/cancelled":
		return rpcResponse{}, false
	case "ping":
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Result: map[string]any{}}, true
	case "tools/list":
		return rpcResponse{ID: id, Result: map[string]any{"tools": officeToolDefs()}}, true
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(req.Params, &params)
		return rpcResponse{ID: id, Result: r.callTool(params.Name, params.Arguments)}, true
	default:
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}}, true
	}
}

// officeToolDefs 返回这条服务的工具清单。
//
// 描述写触发条件而不是功能列举：这条服务不是 alwaysLoad，但模型加载之后看到的
// 就是这三段话，它得能自己判断「现在该不该渲染」。
func officeToolDefs() []map[string]any {
	return []map[string]any{
		{
			"name": toolOfficeRender,
			"description": "把 Office 文档 / PDF 的页面、幻灯片或工作表区域渲染成图片，直接返回给你看。" +
				"**用它来核对版式**：python-pptx / python-docx 读不出换行溢出、元素重叠、对齐与配色，" +
				"所以改过幻灯片内容、或用户要求的是观感时，渲染一遍再交付。" +
				"Word/PPT/PDF 按页（pages），Excel 按 sheet + range（工作表编号不是 PDF 页码）。" +
				"一次最多返回 " + fmt.Sprint(officeMaxImages) + " 张，超出的请分批或降 dpi。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "doc/docx/odt/xls/xlsx/ods/ppt/pptx/odp/pdf 的路径；相对路径按会话工作目录解析。文件不会被修改。",
					},
					"pages": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "integer", "minimum": 1},
						"description": "要渲染的页码或幻灯片页（从 1 开始）；省略表示全部。表格请改用 sheet + range。",
					},
					"sheet": map[string]any{
						"type":        "string",
						"description": "工作表名（Excel 用）；省略表示渲染全部可见工作表。",
					},
					"range": map[string]any{
						"type":        "string",
						"description": "A1 范围，例如 A1:H40；必须同时给 sheet。省略表示已用区域。",
					},
					"dpi": map[string]any{
						"type":        "integer",
						"minimum":     24,
						"maximum":     600,
						"description": "分辨率，24–600，默认 144。整页细看时用 200，只看个大概用 96。",
					},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
		{
			"name": toolOfficeConvert,
			"description": "把 Office 文档转成另一种格式，返回一个**临时文件路径**，用 shell 把它复制到目标位置。" +
				"最常用的是导出 PDF（交付 / 打印）。Word 可转 pdf/docx/odt/txt，Excel 可转 pdf/xlsx/ods/csv，" +
				"PowerPoint 可转 pdf/pptx/odp。输入文件不会被修改。" +
				"只有 PDF 输出、不需要看效果时，复制完检查文件非空且以 %PDF- 开头就算完成。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "doc/docx/odt/xls/xlsx/ods/ppt/pptx/odp 的路径；相对路径按会话工作目录解析。",
					},
					"format": map[string]any{
						"type":        "string",
						"enum":        []string{"pdf", "docx", "odt", "txt", "xlsx", "ods", "csv", "pptx", "odp"},
						"description": "目标格式；必须是输入所属文档族支持的格式（文本类不能转成 xlsx）。",
					},
					"sheet": map[string]any{
						"type":        "string",
						"description": "导出 CSV 时的工作表名；工作簿有多张表时必填。",
					},
				},
				"required":             []string{"path", "format"},
				"additionalProperties": false,
			},
		},
		{
			"name": toolOfficeRecalculate,
			"description": "重算电子表格的公式，返回一个**临时文件路径**（xlsx 或 ods），用 shell 复制到目标位置。" +
				"openpyxl 写进公式不等于算出了值：`data_only=True` 读出来会是空或旧缓存。" +
				"需要「计算后的数字」时（例如把结果写进报告、或核对合计）用它刷新一遍，再重新读取。" +
				"输入文件不会被修改；公式本身会保留。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{
						"type":        "string",
						"description": "xls/xlsx/ods 工作簿的路径；相对路径按会话工作目录解析。",
					},
					"format": map[string]any{
						"type":        "string",
						"enum":        []string{"xlsx", "ods"},
						"description": "输出工作簿格式；默认 xlsx。",
					},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		},
		{
			// 自报家门。**为什么它必须存在**：这条服务的三个工具只覆盖「看 / 转 / 算」，
			// 「生成」要靠 Python 库，而库在不在磁盘上只有本进程知道。没有这个工具时，
			// 模型面对「帮我做个周报 docx」只有两条路：用 Bash 现场 pip install
			// （实测 7 分钟、每条命令闪一次审批、还可能被 PEP 668 挡住），
			// 或者干脆吐一份 Markdown 当交付。两条都不该发生。
			"name": toolOfficeEnv,
			"description": "查这台机器上 Office 工具链的状态：引擎装没装、Python 解释器在哪、python-docx / openpyxl / python-pptx 装没装。\n" +
				"**调用任何 Office 工具之前先调它**，尤其是要生成文档时——它同时回答「生成」与「渲染」两条路各自能不能走。\n" +
				"它缺什么就去「设置 → MCP → 内置 Office」点对应的安装按钮，**不要自己 pip install**：" +
				"系统 Python 是 EXTERNALLY-MANAGED（装什么都要 --break-system-packages），现场装一遍实测要 7 分钟且每一步都弹审批。\n" +
				"也用于回答用户问「这些能力到底能不能用」。",
			"inputSchema": map[string]any{
				"type":                 "object",
				"properties":           map[string]any{},
				"additionalProperties": false,
			},
		},
		{
			"name": toolOfficeCreate,
			"description": "生成一份 docx / xlsx / pptx，写到指定路径。**这是唯一会产出文件的工具**（其余三个只读）。\n" +
				"给结构化内容、不要给代码：传 `kind` + 对应字段，我们负责跑 python-docx / openpyxl / python-pptx。\n" +
				"- docx：`blocks`（heading / paragraph / bullets / table / page_break）\n" +
				"- xlsx：`sheets`（name / header / rows / widths / freeze / note）；**公式写成 `=SUM(B2:B3)` 这样的字符串**，保存后回到 office_recalculate 重算才有缓存值\n" +
				"- pptx：`slides`（layout / title / subtitle / bullets / chart / table / notes）\n" +
				"文字里用 `**加粗**` 标记（只支持这一种样式）。中文字体已经处理好，不用管。\n" +
				"**生成完调 office_render 看一眼**：这个工具只管内容与结构，读不出换行溢出、元素重叠、对比度。\n" +
				"**做不了**（schema 里没有这些字段，别试）：docx 插图 / 页眉页脚 / 目录 / 脚注 / 超链接 / 有序列表；" +
				"xlsx 合并单元格 / 单元格图表 / 数据透视；pptx 母版 / 自定义主题 / SmartArt / 图片。" +
				"这些需求改用 Bash 跑 Python 脚本（python-docx / python-pptx 已装好），或如实告诉用户这一版做不到。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"kind": map[string]any{
						"type":        "string",
						"enum":        []string{"docx", "xlsx", "pptx"},
						"description": "产物类型。",
					},
					"path": map[string]any{
						"type":        "string",
						"description": "写到哪里（相对路径按会话工作目录解析）。已存在会被覆盖。",
					},
					"title": map[string]any{
						"type":        "string",
						"description": "仅 docx：文档大标题（渲染成 Heading 0）。",
					},
					"author": map[string]any{
						"type":        "string",
						"description": "仅 docx：文档属性里的作者。",
					},
					"blocks": map[string]any{
						"type":        "array",
						"description": "仅 docx：按顺序排列的内容块。",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"heading":    map[string]any{"type": "string", "description": "小标题文字"},
								"level":      map[string]any{"type": "integer", "minimum": 1, "maximum": 4, "description": "heading 的层级，默认 1"},
								"paragraph":  map[string]any{"type": "string", "description": "一段正文；支持 **加粗**"},
								"bullets":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "无序列表"},
								"page_break": map[string]any{"type": "boolean", "description": "true 表示插入分页符"},
								"table": map[string]any{
									"type": "object",
									"properties": map[string]any{
										"header": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "表头（可省）"},
										"rows":   map[string]any{"type": "array", "items": map[string]any{"type": "array", "items": map[string]any{}}, "description": "数据行，每行列数必须与表头一致"},
										"style":  map[string]any{"type": "string", "description": "Word 表格样式名，默认 Light Grid Accent 1"},
									},
								},
							},
						},
					},
					"sheets": map[string]any{
						"type":        "array",
						"description": "仅 xlsx：工作表列表。",
						"items": map[string]any{
							"type":     "object",
							"required": []string{"name"},
							"properties": map[string]any{
								"name":   map[string]any{"type": "string", "description": "工作表名（≤31 字符，不能含 []:*?/\\）"},
								"header": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "表头（会加底色与白字）"},
								"rows":   map[string]any{"type": "array", "items": map[string]any{"type": "array", "items": map[string]any{}}, "description": "数据行；公式写字符串如 \"=SUM(B2:B3)\""},
								"widths": map[string]any{"type": "array", "items": map[string]any{"type": "number"}, "description": "各列宽度（字符数）"},
								"freeze": map[string]any{"type": "boolean", "description": "冻结表头行"},
								"note":   map[string]any{"type": "string", "description": "表格下方的一句备注"},
							},
						},
					},
					"slides": map[string]any{
						"type":        "array",
						"description": "仅 pptx：幻灯片列表。",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"layout":   map[string]any{"type": "string", "enum": []string{"title", "content", "blank"}, "description": "版式，默认 content"},
								"title":    map[string]any{"type": "string", "description": "标题"},
								"subtitle": map[string]any{"type": "string", "description": "仅 layout=title：副标题"},
								"bullets":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "要点列表"},
								"notes":    map[string]any{"type": "string", "description": "演讲者备注"},
								"table": map[string]any{
									"type": "object",
									"properties": map[string]any{
										"header": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
										"rows":   map[string]any{"type": "array", "items": map[string]any{"type": "array", "items": map[string]any{}}},
									},
								},
								"chart": map[string]any{
									"type":     "object",
									"required": []string{"categories", "series"},
									"properties": map[string]any{
										"type":       map[string]any{"type": "string", "enum": []string{"column", "bar", "line", "pie"}, "description": "图表类型，默认 column"},
										"categories": map[string]any{"type": "array", "items": map[string]any{}, "description": "分类标签（X 轴）"},
										"series": map[string]any{
											"type": "array",
											"items": map[string]any{
												"type":     "object",
												"required": []string{"name", "values"},
												"properties": map[string]any{
													"name":   map[string]any{"type": "string"},
													"values": map[string]any{"type": "array", "items": map[string]any{"type": "number"}, "description": "长度必须与 categories 一致"},
												},
											},
										},
									},
								},
							},
						},
					},
				},
				"required":             []string{"kind", "path"},
				"additionalProperties": false,
			},
		},
	}
}

// callTool 执行一次工具调用。
//
// 错误一律作为工具结果（isError）返回，而不是 JSON-RPC error：模型看得见原因
// 才能自己改参数或换思路。
func (r *officeRunner) callTool(name string, rawArgs json.RawMessage) toolContent {
	// 这两个工具不被「引擎没装」挡住，理由不同：
	//   - office_env 正是用来回答「装没装」的；
	//   - office_create **不需要引擎**（它只用 python-docx/openpyxl/python-pptx，
	//     引擎管的是渲染/转换/重算）。引擎没装就先让人生成不了文档，是拿错了门闩。
	if name == toolOfficeEnv {
		return r.env(rawArgs)
	}
	if name == toolOfficeCreate {
		return r.create(rawArgs)
	}
	if !r.mgr.Installed() {
		return errResult("Office 运行时未安装：在「设置 → MCP → 内置 Office」里点「下载并启用」，" +
			"装完新开一个对话即可。它需要 " + officebin.KitVersion + " 的引擎包（约 260MB）。")
	}
	switch name {
	case toolOfficeRender:
		return r.render(rawArgs)
	case toolOfficeConvert:
		return r.convert(rawArgs)
	case toolOfficeRecalculate:
		return r.recalculate(rawArgs)
	}
	return errResult("未知工具: " + name)
}

// officeWorkspaceRoot 返回当前会话工作区的绝对路径与解析软链后的真实路径。
//
// 与 mcp-image / mcp-browser 同一条威胁模型：MCP 子进程不受命令沙箱约束，而
// 这些工具是预放行的（不弹审批）——若放行任意绝对路径，页面里的提示注入就能
// 让模型读走工作区外的文档（render 会返回页面图像）或往任意可写目录写文件。
func officeWorkspaceRoot() (rootAbs, rootReal string, err error) {
	root, err := workRoot()
	if err != nil {
		return "", "", err
	}
	rootAbs = filepath.Clean(root)
	rootReal = rootAbs
	if r, err := filepath.EvalSymlinks(rootAbs); err == nil {
		rootReal = r
	}
	return rootAbs, rootReal, nil
}

// resolveInput 把模型给的路径收成绝对路径，并要求它位于当前工作区内且真的存在。
//
// 相对路径按会话工作目录解析；绝对路径也必须落在工作区里（符号链接按真实路径
// 判），否则预放行的工具会成为绕过工作区围栏的读文件通道。
func resolveInput(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("必须给 path")
	}
	rootAbs, rootReal, err := officeWorkspaceRoot()
	if err != nil {
		return "", err
	}
	abs := raw
	if !filepath.IsAbs(abs) {
		// 与 mcp-browser 截图落点复用同一个 workRoot：两处各拼一次 cwd 迟早在
		// 错误信息上漂移（一个说「无法确定工作区目录」，另一个说「取不到 cwd」）。
		abs = filepath.Join(rootAbs, raw)
	}
	abs = filepath.Clean(abs)
	if !withinPath(rootAbs, abs) && !withinPath(rootReal, abs) {
		return "", fmt.Errorf("路径必须位于当前工作区内（%s）", rootAbs)
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("找不到文件: %s", raw)
	}
	if st.IsDir() {
		return "", fmt.Errorf("这是一个目录，不是文件: %s", raw)
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("找不到文件: %s", raw)
	}
	if !withinPath(rootReal, real) {
		return "", fmt.Errorf("路径必须位于当前工作区内（%s）", rootAbs)
	}
	return abs, nil
}

// familyOf 按扩展名判文档族。
func familyOf(path string) string {
	return officeFamilies[strings.ToLower(strings.TrimPrefix(filepath.Ext(path), "."))]
}

// tempRoot 建一个本次调用的临时父目录。两种用法：
//   - render 要的是「还不存在的输出目录」（CLI 自己 mkdir，已存在就 EEXIST 失败）；
//   - convert / recalculate 要的是「已存在的父目录 + 一个文件名」（CLI 只写文件）。
//
// 放在运行时目录下的临时区里而不是 /tmp：NAS 上 /tmp 常常是内存盘或很小的分区，
// 而一次导出可能有几十兆；同时它跟运行时一起被 Remove 清掉，不会长期占地。
//
// 目录名必须是 officebin.ScratchDir（带点的 `.tmp`）：老版本用的是 `office/tmp`，
// 而 `staleVersions` 把 `office/` 下所有非当前版本目录都当旧版本——于是设置页
// 冒出一句「旧版本 tmp 的运行时仍占着磁盘」，模型每次生成文档都会复现一次。
// 回收见 PruneScratch（下面 runMCPOffice 启动时调一次）。
func (r *officeRunner) tempRoot(prefix string) (string, error) {
	base := r.mgr.ScratchDir()
	if err := os.MkdirAll(base, 0o755); err != nil {
		return "", fmt.Errorf("创建临时目录: %w", err)
	}
	return os.MkdirTemp(base, prefix+"-")
}

// tempOutDir 给 render 用：返回一个**尚不存在**的目录路径。
//
// 实测踩到的坑：`dsoffice render --output-dir` 自己会 mkdir，目录已经在那儿时
// 它直接失败（`EEXIST: file already exists`）。
func (r *officeRunner) tempOutDir(prefix string) (string, error) {
	parent, err := r.tempRoot(prefix)
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, "pages"), nil
}

// render 实现 office_render。
func (r *officeRunner) render(rawArgs json.RawMessage) toolContent {
	var args struct {
		Path  string `json:"path"`
		Pages []int  `json:"pages"`
		Sheet string `json:"sheet"`
		Range string `json:"range"`
		DPI   int    `json:"dpi"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return errResult("参数解析失败: " + err.Error())
	}
	// **参数组合先校验，再去碰文件**。反过来的话，模型把 range 和 sheet 配错了
	// 会先得到一句「找不到文件」，然后去改路径——而真正的错在参数上，那条路
	// 永远走不通（实测有个测试就是这么暴露出来的）。
	if args.Range != "" && args.Sheet == "" {
		return errResult("给定 range 时必须同时给 sheet（工作表编号不是 PDF 页码，不知道该渲染哪张表）")
	}
	for _, p := range args.Pages {
		if p <= 0 {
			return errResult("pages 里的页码从 1 开始")
		}
	}
	input, err := resolveInput(args.Path)
	if err != nil {
		return errResult(err.Error())
	}
	family := familyOf(input)
	if family == "" {
		return errResult("不认识的文件类型（支持 doc/docx/odt/xls/xlsx/ods/ppt/pptx/odp/pdf）: " + args.Path)
	}

	out, err := r.tempOutDir("render")
	if err != nil {
		return errResult(err.Error())
	}
	cliArgs := []string{"render", "--input", input, "--output-dir", out}
	if len(args.Pages) > 0 {
		pages := make([]string, 0, len(args.Pages))
		for _, p := range args.Pages {
			pages = append(pages, fmt.Sprint(p))
		}
		cliArgs = append(cliArgs, "--pages", strings.Join(pages, ","))
	}
	if args.Sheet != "" {
		cliArgs = append(cliArgs, "--sheet", args.Sheet)
	}
	if args.Range != "" {
		cliArgs = append(cliArgs, "--range", args.Range)
	}
	if args.DPI > 0 {
		cliArgs = append(cliArgs, "--dpi", fmt.Sprint(args.DPI))
	}

	ctx, cancel := context.WithTimeout(r.ctx, officeCallTimeout)
	defer cancel()
	res := r.mgr.RunCLI(ctx, cliArgs...)

	var payload struct {
		Code        string   `json:"code"`
		Error       string   `json:"error"`
		PageCount   int      `json:"pageCount"`
		MissingFont []string `json:"missingFonts"`
		Images      []struct {
			Index  int    `json:"index"`
			Page   int    `json:"page"`
			Sheet  string `json:"sheet"`
			Range  string `json:"range"`
			Path   string `json:"path"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
			Bytes  int64  `json:"byteLength"`
		} `json:"images"`
	}
	stdout := strings.TrimSpace(res.Stdout)
	if stdout != "" {
		if err := json.Unmarshal([]byte(stdout), &payload); err != nil && res.Err == nil {
			return errResult("渲染输出无法解析: " + truncate(stdout, 400, "…"))
		}
	}
	if res.Err != nil {
		if payload.Error != "" {
			return errResult("渲染失败: " + payload.Error)
		}
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = res.Err.Error()
		}
		return errResult("渲染失败: " + truncate(detail, 600, "…"))
	}
	if len(payload.Images) == 0 {
		return errResult("渲染没有产出任何图片（页数或区域可能超出文档范围）")
	}

	// 读字节、拼 MCP 的 image content。
	var (
		blocks    []map[string]any
		totalSize int64
		shown     int
		labels    []string
		skipped   int
	)
	for _, img := range payload.Images {
		if shown >= officeMaxImages {
			skipped++
			continue
		}
		if img.Bytes > officeMaxImageBytes {
			skipped++
			continue
		}
		if totalSize+img.Bytes > officeMaxImagesBytes {
			skipped++
			continue
		}
		b, readErr := os.ReadFile(img.Path)
		if readErr != nil {
			return errResult("读取渲染结果失败: " + readErr.Error())
		}
		totalSize += int64(len(b))
		shown++
		// **MCP 的 ImageContent 是扁平结构**（`data` + `mimeType`），不是 Anthropic
		// 消息里的 `source: {type:"base64", media_type, data}`。写成后者时 MCP 客户端
		// 的 schema 校验会拒掉**整条** tools/call 结果（报 invalid_union on content[1]），
		// 表现是「渲染失败」，而图其实已经渲染出来了。
		// 前端 `normalize/content.ts` 认的 `source.media_type` 是转录里 CLI 转换后的形态，
		// 那是另一层，不用跟着改。
		blocks = append(blocks, imageBlock(b))
		label := fmt.Sprintf("%dx%d", img.Width, img.Height)
		switch {
		case img.Sheet != "":
			labels = append(labels, fmt.Sprintf("工作表「%s」区域 %s（%s）", img.Sheet, img.Range, label))
		case img.Page > 0:
			labels = append(labels, fmt.Sprintf("第 %d 页（%s）", img.Page, label))
		default:
			labels = append(labels, label)
		}
	}
	if shown == 0 {
		return errResult(fmt.Sprintf("渲染出 %d 张图，但都超过单张 %d 字节上限，没有可返回的内容；请降 dpi 或缩小 range。",
			len(payload.Images), officeMaxImageBytes))
	}

	// 文字部分在前：模型先读到「这是什么、缺了什么字体」，再看图。
	var head strings.Builder
	fmt.Fprintf(&head, "已渲染 %d 张图（文档共 %d 页）：%s", shown, payload.PageCount, strings.Join(labels, "、"))
	if skipped > 0 {
		fmt.Fprintf(&head, "\n另有 %d 张没有返回（一次最多 %d 张，或超过单张 %d 字节上限）；需要看它们请指定 pages 分批或降 dpi。",
			skipped, officeMaxImages, officeMaxImageBytes)
	}
	if len(payload.MissingFont) > 0 {
		// 缺字体要说出来：它不影响「文件本身」，但会让图上的字与用户平时看到的不同。
		fmt.Fprintf(&head, "\n注意：本机没有这些字体，图上用的是替代字体 %s——版式可能有细微差异，不要据此断言字号或换行。",
			strings.Join(payload.MissingFont, "、"))
	}
	blocks = append([]map[string]any{{"type": "text", "text": head.String()}}, blocks...)
	return toolContent{Content: blocks}
}

// imageBlock 拼一个 MCP ImageContent。
//
// 单独抽出来是为了能被测试直接钉住结构：写成 Anthropic 的
// `{type:"image", source:{type:"base64", media_type, data}}` 时，MCP 客户端会在
// schema 校验里拒掉整条 tools/call 结果，症状是「渲染失败但图明明生成了」。
func imageBlock(png []byte) map[string]any {
	return map[string]any{
		"type":     "image",
		"data":     base64.StdEncoding.EncodeToString(png),
		"mimeType": "image/png",
	}
}

// convert 实现 office_convert。
func (r *officeRunner) convert(rawArgs json.RawMessage) toolContent {
	var args struct {
		Path   string `json:"path"`
		Format string `json:"format"`
		Sheet  string `json:"sheet"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return errResult("参数解析失败: " + err.Error())
	}
	input, err := resolveInput(args.Path)
	if err != nil {
		return errResult(err.Error())
	}
	family := familyOf(input)
	if family == "" || family == "pdf" {
		return errResult("只能转换 Office 文档（doc/docx/odt/xls/xlsx/ods/ppt/pptx/odp），PDF 不是输入: " + args.Path)
	}
	targets := officeConvertTargets[family]
	ok := false
	for _, t := range targets {
		if t == args.Format {
			ok = true
			break
		}
	}
	if !ok {
		return errResult(fmt.Sprintf("%s 不能转成 %s；可选：%s", family, args.Format, strings.Join(targets, "/")))
	}
	if args.Format == "csv" && args.Sheet == "" {
		// 多表工作簿不给 sheet 时 LibreOffice 会自己挑一张——「导出的 CSV 少了三张表」
		// 这种事模型看不出来。要求显式给。
		return errResult("导出 CSV 必须指定 sheet（工作簿通常有多张表，工具不替你挑）")
	}

	out, err := r.tempRoot("convert")
	if err != nil {
		return errResult(err.Error())
	}
	// 输出文件名跟着输入名的 stem 走：模型与用户都能一眼认出这是哪份。
	stem := strings.TrimSuffix(filepath.Base(input), filepath.Ext(input))
	target := filepath.Join(out, stem+"."+args.Format)
	cliArgs := []string{"convert", "--input", input, "--output", target}
	if args.Format == "csv" && args.Sheet != "" {
		cliArgs = append(cliArgs, "--sheet", args.Sheet)
	}

	ctx, cancel := context.WithTimeout(r.ctx, officeCallTimeout)
	defer cancel()
	res := r.mgr.RunCLI(ctx, cliArgs...)
	var payload struct {
		Code       string `json:"code"`
		Error      string `json:"error"`
		OutputPath string `json:"outputPath"`
		PageCount  int    `json:"pageCount"`
	}
	stdout := strings.TrimSpace(res.Stdout)
	if stdout != "" {
		if unmarshalErr := json.Unmarshal([]byte(stdout), &payload); unmarshalErr != nil && res.Err == nil {
			return errResult("转换输出无法解析: " + truncate(stdout, 400, "…"))
		}
	}
	if res.Err != nil {
		if payload.Error != "" {
			return errResult("转换失败: " + payload.Error)
		}
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = res.Err.Error()
		}
		return errResult("转换失败: " + truncate(detail, 600, "…"))
	}
	final := payload.OutputPath
	if final == "" {
		final = target
	}
	st, statErr := os.Stat(final)
	if statErr != nil {
		return errResult("转换报告成功但没找到输出文件: " + final)
	}
	msg := fmt.Sprintf("已转换：%s → %s（%d KB）。\n**这是临时文件**，用 shell 复制到目标位置（例如 `cp %q <目标>`），输入文件本身没有改动。",
		filepath.Base(input), args.Format, st.Size()/1024, final)
	if payload.PageCount > 0 {
		msg += fmt.Sprintf("\n共 %d 页。", payload.PageCount)
	}
	return okResult(msg)
}

// create 实现 office_create：按结构化 spec 生成 docx / xlsx / pptx。
//
// 分工：**Go 侧只管三件事**——把 spec 交给托管 Python、把路径收进工作区、
// 把生成器的 JSON 输出翻译成人话。所有版式逻辑都在 officegen.py 里，
// 因为那些是 python-docx / openpyxl / python-pptx 的领域知识，不是 Go 的。
//
// 三个必须做对的地方：
//  1. **用托管解释器**（venv 里才有库）。系统的 python3 是 EXTERNALLY-MANAGED
//     且没有这三个库——那正是「生成失败」最常见的原因。
//  2. **spec 走 argv 而不是 stdin**：模型给的 JSON 可能带换行，而 venv 里的
//     python 读 stdin 要额外约定分隔；argv 一步到位（Linux 单参数上限 128KB，
//     spec 够用；超了会被 exec 直接拒，报错也清楚）。
//  3. **输出路径相对会话 cwd 解析**，与其它三个工具同一套规则。
func (r *officeRunner) create(rawArgs json.RawMessage) toolContent {
	var args map[string]any
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return errResult("参数解析失败: " + err.Error())
	}
	// **参数校验排在环境检查之前**：参数错是模型自己改一下就能解决的，
	// 而环境缺要人去设置页操作。顺序反了的话，模型会先去报告「没装库」，
	// 而真正的问题是 path 写错了——两条路都走不通。
	kind, _ := args["kind"].(string)
	if kind != "docx" && kind != "xlsx" && kind != "pptx" {
		return errResult("kind 只能是 docx / xlsx / pptx")
	}

	// path 必须落在当前工作区内（与读路径同一条围栏），并先把父目录建出来：
	// python 侧不会替我们建目录，而「父目录不存在」是最容易踩的一次性错误。
	raw, _ := args["path"].(string)
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return errResult("必须给 path")
	}
	rootAbs, rootReal, err := officeWorkspaceRoot()
	if err != nil {
		return errResult(err.Error())
	}
	out := raw
	if !filepath.IsAbs(out) {
		out = filepath.Join(rootAbs, raw)
	}
	out = filepath.Clean(out)
	if !withinPath(rootAbs, out) && !withinPath(rootReal, out) {
		return errResult(fmt.Sprintf("path 必须位于当前工作区内（%s）", rootAbs))
	}
	if !strings.HasSuffix(strings.ToLower(out), "."+kind) {
		// 扩展名与 kind 不一致会让 Word/Excel 拒绝打开（或者被当成别的文件）。
		return errResult(fmt.Sprintf("path 的扩展名必须是 .%s（得到 %q）", kind, filepath.Base(out)))
	}

	if r.runtimes == nil || !r.runtimes.VenvInstalled() {
		return errResult("Python 库未安装：在「设置 → 运行时」点「安装运行时」。" +
			"生成文档需要 python-docx / openpyxl / python-pptx，它们装在托管的 venv 里。")
	}

	// 父目录可能还不存在：先沿已有祖先解析软链，确认不会写到工作区外再建目录。
	if !withinDir(rootAbs, out) {
		return errResult(fmt.Sprintf("path 必须位于当前工作区内（%s）", rootAbs))
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return errResult("创建目录失败: " + err.Error())
	}
	parentReal, err := filepath.EvalSymlinks(filepath.Dir(out))
	if err != nil {
		return errResult("解析输出目录失败: " + err.Error())
	}
	final := filepath.Join(parentReal, filepath.Base(out))
	if !withinPath(rootReal, final) {
		return errResult(fmt.Sprintf("path 必须位于当前工作区内（%s）", rootAbs))
	}
	if fi, err := os.Lstat(final); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return errResult("path 不能是符号链接: " + out)
		}
		if !fi.Mode().IsRegular() {
			return errResult("path 不是普通文件: " + out)
		}
	}
	args["path"] = final

	spec, err := json.Marshal(args)
	if err != nil {
		return errResult("spec 序列化失败: " + err.Error())
	}

	// 生成器写到临时文件再跑：写成文件的好处是失败时能留下现场（用户可复现），
	// 也避免把几百行 Python 塞进 argv。
	script := filepath.Join(r.mgr.Dir(), "office", "officegen.py")
	if err := os.MkdirAll(filepath.Dir(script), 0o755); err != nil {
		return errResult("创建目录失败: " + err.Error())
	}
	if err := os.WriteFile(script, officeGenScript, 0o644); err != nil {
		return errResult("写入生成器失败: " + err.Error())
	}

	ctx, cancel := context.WithTimeout(r.ctx, officeCallTimeout)
	defer cancel()
	res := r.runtimes.RunPython(ctx, script, string(spec))
	stdout := strings.TrimSpace(res.Stdout)
	if stdout == "" {
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = res.Err.Error()
		}
		return errResult("生成失败（没有输出）: " + truncate(detail, 600, "…"))
	}

	var payload struct {
		OK         bool     `json:"ok"`
		Error      string   `json:"error"`
		Where      string   `json:"where"`
		Kind       string   `json:"kind"`
		Path       string   `json:"path"`
		Paragraphs int      `json:"paragraphs"`
		Tables     int      `json:"tables"`
		Sheets     []string `json:"sheets"`
		Slides     int      `json:"slides"`
	}
	if err := json.Unmarshal([]byte(stdout), &payload); err != nil {
		return errResult("生成器输出无法解析: " + truncate(stdout, 400, "…"))
	}
	if !payload.OK {
		msg := "生成失败: " + payload.Error
		if payload.Where != "" {
			msg += "\n位置: " + payload.Where
		}
		msg += "\n改 spec 里的那一处再试一次；实在不行改用 Bash 跑 Python 脚本。"
		return errResult(msg)
	}

	// 成功：说清产出了什么、以及下一步该做什么。
	var b strings.Builder
	fmt.Fprintf(&b, "已生成 %s：%s\n", payload.Kind, payload.Path)
	switch payload.Kind {
	case "docx":
		fmt.Fprintf(&b, "%d 段、%d 张表。", payload.Paragraphs, payload.Tables)
	case "xlsx":
		fmt.Fprintf(&b, "工作表：%s。", strings.Join(payload.Sheets, "、"))
		if strings.Contains(string(spec), `"="`) {
			b.WriteString("\n**里面有公式**：openpyxl 写的公式没有计算结果，需要数值时调 office_recalculate 重算后再读。")
		}
	case "pptx":
		fmt.Fprintf(&b, "%d 页。", payload.Slides)
	}
	b.WriteString("\n**调 office_render 看一眼版式**：生成器只管内容与结构，读不出换行溢出、元素重叠、对比度。")
	b.WriteString("\n要交付给用户时调用 present_files 声明这个路径。")
	return okResult(b.String())
}

// env 实现 office_env：报告这台机器上的 Office 工具链状态。
//
// 它是「生成能不能做」的唯一可信来源：引擎装好不等于能生成，生成靠的是
// Python 库（python-docx / openpyxl / python-pptx），两者是分开装的。
func (r *officeRunner) env(rawArgs json.RawMessage) toolContent {
	st := r.mgr.Status()

	var b strings.Builder
	b.WriteString("Office 工具链状态\n\n")

	// backend 在下面「一句话结论」里还要用，所以声明在函数级。
	// 只有已安装时才有意义；没装时保持空串，结论按「引擎不可用」算。
	var backend string

	// 引擎（看 / 转 / 算）
	if st.Installed {
		// **不要拿 Status().Backend 的空值说「未检测通过」**：那个字段只存在
		// 内存里，而 mcp-office 是每个会话新拉起的进程，Open 里的自检是后台
		// goroutine——office_env 常常在它跑完之前就被调用。空值的意思是「还没
		// 测过」，不是「测了没通过」。模型会把后者读成「引擎坏了」，然后放弃
		// 工具去 Bash 手搓。这里同步补测一次，结论要么是真后端名，要么是
		// unavailable（那才是真的起不来）。
		backend = st.Backend
		if backend == "" {
			// 单给一个上限：引擎冷启动实测 0.15–3 秒，起不来时不应该把这次
			// tools/call 一起拖到 MCP 自己的超时。
			pctx, cancel := context.WithTimeout(r.ctx, officeEnvProbeTimeout)
			backend = r.mgr.Probe(pctx)
			cancel()
		}
		switch backend {
		case "unavailable":
			fmt.Fprintf(&b, "引擎：已安装但**起不来**（libreoffice-kit %s，engine %s）\n", st.KitVersion, st.EngineVersion)
			b.WriteString("  office_render / office_convert / office_recalculate 现在调用会失败。\n")
			b.WriteString("  常见原因：预编译引擎链接的系统库版本不够（glibc 太旧）。让用户重装一次运行时；仍失败就报给用户，不要自己去找系统 LibreOffice。\n")
		case "":
			// 补测超时：如实说「没测出来」，不要说「未通过」。
			fmt.Fprintf(&b, "引擎：已安装（libreoffice-kit %s，engine %s，后端未在 %s 内测出）\n",
				st.KitVersion, st.EngineVersion, officeEnvProbeTimeout)
			b.WriteString("  这不代表引擎有问题：直接用 office_render / office_convert 试一次，真起不来那条调用会给出准确错误。\n")
		default:
			fmt.Fprintf(&b, "引擎：已安装（libreoffice-kit %s，engine %s，后端 %s）\n", st.KitVersion, st.EngineVersion, backend)
			b.WriteString("  可用工具：office_render（渲染成图片看效果）、office_convert（转格式 / 导出 PDF）、office_recalculate（重算公式）\n")
		}
	} else {
		b.WriteString("引擎：**未安装**——office_render / office_convert / office_recalculate 都不可用。\n")
		b.WriteString("  让用户去「设置 → MCP → 内置 Office」点「下载并启用」。\n")
	}

	// Python 库（生成）：现在归 runtimebin 托管（托管 CPython + venv），
	// 所以这里读的是 runtimebin 的状态，而不是 officebin 的。
	if r.runtimes != nil {
		rs := r.runtimes.Status()
		switch {
		case rs.Python.VenvInstalled:
			fmt.Fprintf(&b, "\nPython 库：已安装（CPython %s）\n", rs.Python.PyVersion)
			fmt.Fprintf(&b, "  解释器：%s\n", rs.Python.Venv)
			b.WriteString("  已装：python-docx、openpyxl、python-pptx（另有 lxml / pillow / xlsxwriter）\n")
			b.WriteString("  **生成文档直接用 `python3 script.py`**（PATH 里第一个就是它），不要自己 pip install。\n")
		case rs.Python.Installed:
			b.WriteString("\nPython 库：**还没装齐**——托管解释器在，但缺第三方库。\n")
			b.WriteString("  让用户去「设置 → MCP → 内置 Office」点「安装运行时」。\n")
		default:
			b.WriteString("\nPython 库：**未安装**——托管 CPython 还没有。\n")
			b.WriteString("  让用户去「设置 → MCP → 内置 Office」点「安装运行时」（托管 node + Python，约 300MB）。\n")
			b.WriteString("  **不要自己 pip install**：系统 Python 是 EXTERNALLY-MANAGED，现场装实测 7 分钟且每条命令弹审批。\n")
		}
	}

	// 一句话结论，方便模型直接转述。
	pyOK := r.runtimes != nil && r.runtimes.Status().Python.VenvInstalled
	engineOK := st.Installed && backend != "unavailable"
	switch {
	case engineOK && pyOK:
		b.WriteString("\n结论：生成 + 查看 + 转格式都能做。")
	case !engineOK && !pyOK:
		b.WriteString("\n结论：Office 能力全都没有装，需要先装运行时。")
	case pyOK:
		b.WriteString("\n结论：能生成文档，但看不了效果（引擎没装或起不来）。改版式时只能靠 Python 库自检。")
	default:
		b.WriteString("\n结论：能看 / 转已有文档，但生成不了新文档（Python 库没装）。")
	}
	return okResult(b.String())
}

// recalculate 实现 office_recalculate。
func (r *officeRunner) recalculate(rawArgs json.RawMessage) toolContent {
	var args struct {
		Path   string `json:"path"`
		Format string `json:"format"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return errResult("参数解析失败: " + err.Error())
	}
	input, err := resolveInput(args.Path)
	if err != nil {
		return errResult(err.Error())
	}
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(input), "."))
	if ext != "xls" && ext != "xlsx" && ext != "ods" {
		return errResult("只能重算工作簿（xls/xlsx/ods）: " + args.Path)
	}
	format := args.Format
	if format == "" {
		format = "xlsx"
	}
	if format != "xlsx" && format != "ods" {
		return errResult("输出格式只能是 xlsx 或 ods")
	}

	out, err := r.tempRoot("recalc")
	if err != nil {
		return errResult(err.Error())
	}
	stem := strings.TrimSuffix(filepath.Base(input), filepath.Ext(input))
	target := filepath.Join(out, stem+"."+format)

	ctx, cancel := context.WithTimeout(r.ctx, officeCallTimeout)
	defer cancel()
	res := r.mgr.RunCLI(ctx, "recalculate", "--input", input, "--output", target)
	var payload struct {
		Code       string   `json:"code"`
		Error      string   `json:"error"`
		OutputPath string   `json:"outputPath"`
		Missing    []string `json:"missingFonts"`
	}
	stdout := strings.TrimSpace(res.Stdout)
	if stdout != "" {
		if unmarshalErr := json.Unmarshal([]byte(stdout), &payload); unmarshalErr != nil && res.Err == nil {
			return errResult("重算输出无法解析: " + truncate(stdout, 400, "…"))
		}
	}
	if res.Err != nil {
		if payload.Error != "" {
			return errResult("重算失败: " + payload.Error)
		}
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = res.Err.Error()
		}
		return errResult("重算失败: " + truncate(detail, 600, "…"))
	}
	final := payload.OutputPath
	if final == "" {
		final = target
	}
	msg := fmt.Sprintf("已重算：%s 的公式结果已刷新，输出为临时文件 %q。\n"+
		"用 shell 复制到目标位置后，再用 openpyxl 以 `data_only=True` 读回即可看到数值（公式本身保留）。"+
		"\n**输入文件没有被修改。**", filepath.Base(input), final)
	if len(payload.Missing) > 0 {
		msg += fmt.Sprintf("\n注意：本机缺字体 %s，重算结果不受影响，但若之后要渲染这本来检查版式，图上会有细微差异。",
			strings.Join(payload.Missing, "、"))
	}
	return okResult(msg)
}
