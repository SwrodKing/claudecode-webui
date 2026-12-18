# 第三方声明

本项目以 Apache License 2.0 发布。下列第三方作品以各自许可证使用；本文件保留其版权与许可声明。

## Noto CJK（Noto Serif CJK / Noto Sans CJK）

- 项目：Google Noto CJK（`fonts-noto-cjk`）
- 许可证：SIL Open Font License 1.1
- 使用方式：运行期由 `backend/internal/officefonts` 从 Debian 镜像下载
  `fonts-noto-cjk` 包（钉住版本、校验 SHA-256），抽出 SC face 放进数据目录，
  再由内置 LibreOffice 引擎的 `--font-directory` 加载。**不随本仓库分发**，
  也不嵌入二进制；包里的 LICENSE 与版权声明随字体一起落在
  `CCWEB_OFFICE_DIR/fonts/<版本>/`（Debian 包内自带 `copyright`）。
- 为什么需要它：NAS 上通常没有任何中文衬线字体，而中文 Office 文档都用宋体/楷体；
  缺字体时 LibreOffice 渲染出整页豆腐块（□）。详见 `docs/pitfalls/office-preview.md` 4.28.1.3。

## pdfjs-dist

- 项目：`mozilla/pdf.js`（npm 包 `pdfjs-dist`）
- 许可证：Apache-2.0
- 使用方式：右侧栏的 Office 预览会把内置 LibreOffice 引擎转出来的 PDF 用 pdf.js
  画到 canvas（`frontend/src/lib/pdfRender.ts`）。**不内联、不 fork**，按 npm 包
  原样作为懒加载 chunk 使用；worker 由 Vite 的 `?url` 打成独立文件。
  用的是包内的 `legacy/build/` 那一份（自带 core-js 的宽兼容构建，最低
  Chrome / Android WebView 119）：主构建要求 `Map.prototype.getOrInsertComputed`
  （Chrome 145+）且不带 polyfill，老 WebView 会直接报错。见
  `docs/pitfalls/office-preview.md` 4.28.1.1。
- 为什么需要它：引擎导出的 PDF 把中文写成「简单 TrueType + 自定义单字节码」，
  Android 的 PdfRenderer 只按字体 cmap 查字形，查不到就整段中文空白；pdf.js 会
  回退读 `/ToUnicode`，在 Android WebView 上也完整。详见
  `docs/pitfalls/office-preview.md` 4.28.1.1。

## dsh-better-sidebar

- 项目：`omdsh-dev/DSH-better-sidebar`
- 版本参考：`0.32.1`
- 许可证：MIT
- 使用方式：右侧栏 Git 面板的交互与命令安全规则参考了该项目；`backend/internal/gitctl/gitctl.go`
  与 `frontend/src/lib/workspace.ts` 是基于其 `src/git.ts`、`src/client/ui/git-status.ts`、
  `src/client/changes/*` 思路的 Go / TypeScript 重写，未直接嵌入其构建产物。提交详情的
  「详情 / 差异」分页（`changes/CommitDetails.tsx`）与按文件折叠的差异列表
  （`diff/DiffFiles.tsx`、`diff/rows.ts` 的 `parseUnifiedDiff` / `displayPath`）同样是
  按思路重写（`GitPanel.CommitView`、`lib/workspace.parseDiffFiles`），未复制其代码。
- 提交图：`frontend/src/lib/gitGraph.ts` 移植自该项目 `src/client/changes/graph-layout.ts`
  （按 `0.34.0-alpha.3` 读取）的泳道布局与边路径算法——几何、颜色归属规则与「翻页前缀
  稳定」的约束一致，只改了类型写法与注释口径；历史的翻页/分支过滤接口
  （`src/git-graph.ts` 的 `cursor` / `snapshot`）只借了**取数口径**（多取一条判
  `has_more`、`--topo-order`），没有搬它的整份指纹游标实现。

```text
MIT License

Copyright (c) 2026 dsh-external

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## dsh-free-search

- 项目：`DDDMUC/dsh-free-search`（DeepSeek Harness 的免费搜索插件）
- 版本参考：`1.0.5`
- 许可证：MIT
- 使用方式：内置搜索的**免费兜底引擎**与网页直连抓取参考了该项目的实现思路——
  `backend/internal/search/free.go` 的 DuckDuckGo / Bing 结果解析、相关性校验、
  失败分类与冷却，`backend/internal/fetch/fetch.go` 的 SSRF 判据（公网 IP 白名单、
  DNS rebinding 防护、IPv6 过渡前缀内嵌 IPv4）与 `slimHtml` 的取舍，都是按它的
  `lib/engines/*.js`、`lib/ssrf.js`、`lib/fetch_provider.js`、`lib/cooldown.js` 的
  结论用 Go 重写的（本项目零依赖，不内联其构建产物，也不复制其代码结构）。
  下游还借用了它记录下来的实测结论（反爬按出口 IP 打标、Bing 的 `mkt` 必须与
  `Accept-Language` 配对、Bing 会返回无关缓存页等），均在
  `docs/pitfalls/search-browser-oauth.md` 里标注了。

```text
MIT License

Copyright (c) 2026 dsh-free-search contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 飞牛应用 SDK（@trimjs/web-app）

- 项目：`@trimjs/web-app`（飞牛 fnOS 提供给微应用的宿主桥接 SDK）
- 版本：`0.5.0`
- 许可证：发布的 npm 包内未声明许可证，此处不附许可文本
- 使用方式：仅作为运行时依赖引入，用于调用宿主能力（目录授权 `authorizeUserFile`）。
  未修改其代码，也未内联进入口包（`main.tsx` 里按需动态 import）。

## xterm.js

- 项目：`xtermjs/xterm.js`（npm：`@xterm/xterm`、`@xterm/addon-fit`、`@xterm/addon-unicode11`）
- 许可证：MIT
- 使用方式：右侧栏内置终端的渲染层（通过 npm 依赖引入，不修改其源码）。
  `@xterm/addon-unicode11` 只用于换字符宽度表（emoji 与新增字符的格数），**不是**中文输入
  的修复——输入那条路见 `frontend/src/lib/terminalIme.ts`。

```text
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## shiki（`shiki` / `@shikijs/langs`）

- 项目：`shikijs/shiki`
- 版本：`4.6.0`
- 许可证：MIT
- 使用方式：前端代码块的语法着色（`frontend/src/lib/highlight.ts`）。用的是它的
  **CSS 变量主题**（只发出 `--shiki-token-*` 变量引用，具体颜色由本项目的
  `styles.css` 按主题给），正则引擎走 `@shikijs/engine-javascript`（不加载
  oniguruma WASM）。语法文件按需 `import()`，入口只静态打包 TypeScript / shell /
  JSON 三套。代码块的外观与调色板参照了 DeepSeekRuntime（DSH）的
  `@deepseek-ai/dsh-client-ui-primitives`（MIT）的思路，未复制其代码。

```text
MIT License

Copyright (c) 2021 Pine Wu
Copyright (c) 2023 Anthony Fu <https://github.com/antfu>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## qrcode-generator

- 项目：`kazuhikoarase/qrcode-generator`（npm 包 `qrcode-generator`）
- 版本参考：`2.0.4`
- 许可证：MIT
- 使用方式：BOT 页微信扫码登录的二维码渲染（`frontend/src/lib/qr.ts` 用它的
  `createSvgTag` 生成 SVG）。**不内联、不 fork**，按 npm 包原样作为前端依赖。
- 为什么需要它：QR 编码（纠错、掩码、版本选择）写错不报错、只是扫不出来，
  用成熟实现比自写可靠。

```text
The MIT License (MIT)

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## dsh-im（`@xmanrui/dsh-im`）

- 项目：`xmanrui/dsh-im`（DeepSeek Harness 的 IM 机器人插件）
- 版本参考：`5.14.1`
- 许可证：MIT
- 使用方式：IM 机器人的状态表情（`OnIt` → `DONE` / `ERROR`）、飞书智能体代发与
  各平台连接器的交互细节参考了该项目（`src/channels/*`、`LICENSE`）；本项目用 Go
  重新实现，未内联其构建产物。

```text
MIT License

Copyright (c) 2026 xmanrui

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
