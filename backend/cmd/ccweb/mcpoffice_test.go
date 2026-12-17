package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/officebin"
)

// 工具清单必须与 callTool 的分支一一对应：多一个没实现、少一个模型就用不上。
func TestOfficeToolDefsMatchDispatch(t *testing.T) {
	defs := officeToolDefs()
	want := map[string]bool{
		toolOfficeRender: true, toolOfficeConvert: true, toolOfficeRecalculate: true,
		// office_env 不带 path（它是自述工具，不是文件操作），下面的 path 检查要跳过它。
		toolOfficeEnv: true,
		// office_create 用 path 但**不读**已有文件（它写盘），族判断也不适用。
		toolOfficeCreate: true,
	}
	if len(defs) != len(want) {
		t.Fatalf("工具数 %d，want %d", len(defs), len(want))
	}
	for _, d := range defs {
		name, _ := d["name"].(string)
		if !want[name] {
			t.Fatalf("多出/写错了工具: %q", name)
		}
		desc, _ := d["description"].(string)
		// 描述要写清「什么时候用它」。这条服务不是 alwaysLoad，模型全靠这段话
		// 判断该不该调——太短就等于没写。
		if len(desc) < 60 {
			t.Fatalf("%s 的描述太短，模型判断不了什么时候用它: %q", name, desc)
		}
		schema, ok := d["inputSchema"].(map[string]any)
		if !ok {
			t.Fatalf("%s 缺 inputSchema", name)
		}
		props, ok := schema["properties"].(map[string]any)
		if !ok {
			t.Fatalf("%s 的 inputSchema 缺 properties", name)
		}
		if name == toolOfficeEnv {
			// 自述工具不读文件，参数表本来就该是空的。
			if len(props) != 0 {
				t.Fatalf("office_env 不该有参数，得到 %v", props)
			}
			continue
		}
		if name == toolOfficeCreate {
			// 生成工具不读已有文件，但它必须有 kind 与 path。
			for _, k := range []string{"kind", "path"} {
				if _, ok := props[k]; !ok {
					t.Fatalf("office_create 缺少参数 %s", k)
				}
			}
			continue
		}
		if len(props) == 0 {
			t.Fatalf("%s 的 inputSchema 没有属性", name)
		}
		if _, ok := props["path"]; !ok {
			t.Fatalf("%s 必须接受 path（三个文件工具都要读一个文件）", name)
		}
	}
}

// 渲染的描述里必须带「用它核对版式」这条契约：不说的话模型只会生成文件、
// 从不看效果，而这整条服务的意义就是补上「看」。
func TestOfficeRenderExplainsWhy(t *testing.T) {
	for _, d := range officeToolDefs() {
		if d["name"] != toolOfficeRender {
			continue
		}
		desc := d["description"].(string)
		if !strings.Contains(desc, "版式") {
			t.Fatalf("render 的描述没说明它是用来核对版式的: %q", desc)
		}
		if !strings.Contains(desc, "渲染") {
			t.Fatalf("render 的描述没提到渲染: %q", desc)
		}
	}
}

// initialize 的 instructions 是「分工」的唯一来源：生成用 Python 库、看效果用
// 这三个工具。缺了它模型会拿 render 去生成文件，或者生成完不检查。
func TestOfficeHandshakeExplainsDivision(t *testing.T) {
	r := &officeRunner{}
	resp, ok := r.handleRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !ok {
		t.Fatal("initialize 没有回包")
	}
	res, ok := resp.Result.(map[string]any)
	if !ok {
		t.Fatalf("initialize 的 result 类型不对: %T", resp.Result)
	}
	ins, _ := res["instructions"].(string)
	// 这几条都是「不说就会做错」的：不说 office_create 模型会手写 Python；
	// 不说 render 它会把没看过的版式直接交付；不说「临时文件」它会就地改输入。
	for _, want := range []string{"office_create", "office_render", "office_recalculate", "临时文件"} {
		if !strings.Contains(ins, want) {
			t.Fatalf("instructions 缺少 %q:\n%s", want, ins)
		}
	}
}

// 能力边界必须写在 instructions 里，而且要**点名到具体特性**。
//
// 只写一句「复杂版式做不到」时，模型面对「做个带图的报告」会先试 office_create，
// 发现 schema 里没有 image 字段，要么自己发明一个（被 additionalProperties 拒掉，
// 白跑一轮），要么以为参数写错了、反复重试。写清楚「不支持什么」才省得掉这几轮。
func TestOfficeInstructionsSpellOutLimits(t *testing.T) {
	r := &officeRunner{}
	resp, _ := r.handleRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	res := resp.Result.(map[string]any)
	ins := res["instructions"].(string)
	// 三种格式各挑一个最常被要求的、而生成器确实没有的能力。
	for _, want := range []string{"插图", "合并单元格", "SmartArt"} {
		if !strings.Contains(ins, want) {
			t.Fatalf("instructions 没有点明不支持的 %q:\n%s", want, ins)
		}
	}
	// 还得给出「那该怎么办」，否则模型只知道此路不通。
	if !strings.Contains(ins, "Python 脚本") {
		t.Fatalf("instructions 说了做不到，却没说替代路径:\n%s", ins)
	}
}

// 未安装时三个工具都要给出「去哪儿装」，而不是一句内部错误。
func TestOfficeToolsTellWhereToInstall(t *testing.T) {
	// 指向一个空运行时目录：Installed() 为 false，走的正是「没装」那条分支。
	mgr, err := officebin.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	r := &officeRunner{mgr: mgr}
	for _, name := range []string{toolOfficeRender, toolOfficeConvert, toolOfficeRecalculate} {
		c := r.callTool(name, json.RawMessage(`{"path":"x.docx"}`))
		if !c.IsError {
			t.Fatalf("%s 在未安装时应返回错误", name)
		}
		text := c.Content[0]["text"].(string)
		if !strings.Contains(text, "未安装") || !strings.Contains(text, "设置") {
			t.Fatalf("%s 的错误没告诉用户去哪儿装: %q", name, text)
		}
	}
}

// 参数错误要在碰文件之前就报出来：range 没有 sheet 时不该先 stat 一遍文件。
func TestOfficeRenderRejectsRangeWithoutSheet(t *testing.T) {
	r := &officeRunner{}
	c := r.render(json.RawMessage(`{"path":"whatever.xlsx","range":"A1:B2"}`))
	if !c.IsError {
		t.Fatal("range 没有 sheet 应报错")
	}
	text := c.Content[0]["text"].(string)
	if !strings.Contains(text, "sheet") {
		t.Fatalf("错误应说清缺 sheet: %q", text)
	}
}

// 转换格式必须是输入族支持的：文本类不能转成 xlsx。
func TestOfficeConvertRejectsCrossFamily(t *testing.T) {
	r := &officeRunner{}
	// 绕过「文件找不到」：先造一个真的 docx 不现实，这里直接测族判断表。
	targets := officeConvertTargets[officeFamilies["docx"]]
	for _, target := range targets {
		if target == "xlsx" {
			t.Fatal("docx 的转换目标里不该出现 xlsx")
		}
	}
	if officeFamilies["pdf"] != "pdf" {
		t.Fatal("pdf 应单独成族（不能作为转换输入）")
	}
	_ = r
}

// 文件族判断只认扩展名，大小写不敏感。
func TestFamilyOf(t *testing.T) {
	cases := map[string]string{
		"a.docx": "text", "a.DOCX": "text", "a.doc": "text",
		"a.xlsx": "spreadsheet", "a.xls": "spreadsheet", "a.ods": "spreadsheet",
		"a.pptx": "presentation", "a.ppt": "presentation",
		"a.pdf": "pdf", "a.txt": "", "a": "",
	}
	for path, want := range cases {
		if got := familyOf(path); got != want {
			t.Fatalf("familyOf(%q) = %q，want %q", path, got, want)
		}
	}
}

// 渲染返回的图片块必须是 **MCP ImageContent**：扁平的
// `{type:"image", data, mimeType}`，不是 Anthropic 消息格式的
// `{type:"image", source:{type:"base64", media_type, data}}`。
//
// 写成后者时，MCP 客户端会在 schema 校验里把整条 tools/call 结果判为非法
// （invalid_union on content[1]），界面上看到的是一句「渲染失败」——而图其实
// 已经渲染好了。这条测试就是那个坑的回归路径。
func TestOfficeImageBlockIsMCPContent(t *testing.T) {
	block := imageBlock([]byte("\x89PNG\r\n\x1a\n"))
	if block["type"] != "image" {
		t.Fatalf("type 应为 image，得到 %v", block["type"])
	}
	if block["mimeType"] != "image/png" {
		t.Fatalf("mimeType 应为 image/png，得到 %v", block["mimeType"])
	}
	if _, ok := block["data"].(string); !ok || block["data"] == "" {
		t.Fatalf("data 应是非空 base64 字符串，得到 %v", block["data"])
	}
	// 关键：不能再带 source。多一个字段 MCP 客户端不一定拒，但少一层对称的
	// 「两种格式同时存在」正是原来那个 bug 的起点。
	if _, ok := block["source"]; ok {
		t.Fatal("图片块不能是 Anthropic 的 source 嵌套格式（MCP 客户端会拒掉整条结果）")
	}
}

// office_create 的路径校验：扩展名必须与 kind 一致。
//
// 不挡的话：`kind=xlsx, path=a.docx` 会生成一份内容对、扩展名错的文件，
// Word 打不开、Excel 也打不开，而工具报「成功」。
func TestOfficeCreateRejectsMismatchedExt(t *testing.T) {
	r := &officeRunner{}
	c := r.create(json.RawMessage(`{"kind":"xlsx","path":"a.docx"}`))
	if !c.IsError {
		t.Fatal("扩展名不符应报错")
	}
	text := c.Content[0]["text"].(string)
	if !strings.Contains(text, ".xlsx") {
		t.Fatalf("错误应说清应该是哪个扩展名: %q", text)
	}
}

// kind 只认三种；别的（比如 .odt/.pdf）直接拒，不要生成一个四不像。
func TestOfficeCreateRejectsBadKind(t *testing.T) {
	r := &officeRunner{}
	for _, kind := range []string{"odt", "pdf", ""} {
		c := r.create(json.RawMessage(`{"kind":"` + kind + `","path":"a.` + kind + `"}`))
		if !c.IsError {
			t.Fatalf("kind=%q 应报错", kind)
		}
	}
}

// 没装 Python 库时要说清去哪儿装，而不是报一个内部错误。
func TestOfficeCreateExplainsMissingLibs(t *testing.T) {
	mgr, err := officebin.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// runtimes 为 nil = 没接托管 Python。
	r := &officeRunner{mgr: mgr}
	c := r.create(json.RawMessage(`{"kind":"docx","path":"a.docx"}`))
	if !c.IsError {
		t.Fatal("没有 Python 库时应报错")
	}
	text := c.Content[0]["text"].(string)
	for _, want := range []string{"Python 库", "运行时"} {
		if !strings.Contains(text, want) {
			t.Fatalf("错误里应提到 %q，得到 %q", want, text)
		}
	}
}

// 生成器脚本必须真的被嵌进二进制：它是这条工具的全部实现。
//
// 忘了 `//go:embed` 的表现是「编译通过、运行时报找不到脚本」——
// 而那要到模型第一次调用时才暴露。
func TestOfficeGenScriptEmbedded(t *testing.T) {
	if len(officeGenScript) < 2000 {
		t.Fatalf("officegen.py 没有被嵌入（只有 %d 字节）", len(officeGenScript))
	}
	src := string(officeGenScript)
	// 三个格式的入口函数都要在，缺一个就等于那个格式不可用。
	for _, want := range []string{"def gen_docx", "def gen_xlsx", "def gen_pptx", "def main"} {
		if !strings.Contains(src, want) {
			t.Fatalf("生成器缺少 %q", want)
		}
	}
	// 中文字体必须显式设 eastAsia：漏了它中文会回落到默认字体，
	// 而这在英文环境下看起来完全正常。
	if !strings.Contains(src, "eastAsia") || !strings.Contains(src, "a:ea") {
		t.Fatal("生成器没有处理中文字形（w:eastAsia / a:ea）")
	}
}

// office 工具是预放行的：读写路径必须被收在当前会话工作区内，否则提示注入就能
// 让模型读走工作区外的文档、或往任意可写目录写文件。
func TestOfficePathFence(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(ws); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(old) }()

	// 读：工作区外的绝对路径与 `../` 相对路径都拒绝；工作区内的照常。
	if err := os.WriteFile(filepath.Join(ws, "in.pdf"), []byte("%PDF"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "out.pdf"), []byte("%PDF"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveInput(filepath.Join(outside, "out.pdf")); err == nil {
		t.Fatal("工作区外的绝对路径应被拒绝")
	}
	if _, err := resolveInput("../out.pdf"); err == nil {
		t.Fatal("../ 越界路径应被拒绝")
	}
	if got, err := resolveInput("in.pdf"); err != nil || got == "" {
		t.Fatalf("工作区内相对路径应放行: %q, %v", got, err)
	}

	// 写（office_create）：越界路径在环境检查之前就拒绝。
	r := &officeRunner{}
	for _, p := range []string{filepath.Join(outside, "x.docx"), "../x.docx"} {
		c := r.create(json.RawMessage(`{"kind":"docx","path":"` + p + `"}`))
		if !c.IsError {
			t.Fatalf("越界 path %q 应报错", p)
		}
		text := c.Content[0]["text"].(string)
		if !strings.Contains(text, "工作区") {
			t.Fatalf("错误应说明工作区围栏: %q", text)
		}
	}
}
