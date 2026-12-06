# 第三方声明

本项目以 Apache License 2.0 发布。下列第三方作品以各自许可证使用；本文件保留其版权与许可声明。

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

## 飞牛应用 SDK（@trimjs/web-app）

- 项目：`@trimjs/web-app`（飞牛 fnOS 提供给微应用的宿主桥接 SDK）
- 版本：`0.5.0`
- 许可证：发布的 npm 包内未声明许可证，此处不附许可文本
- 使用方式：仅作为运行时依赖引入，用于调用宿主能力（目录授权 `authorizeUserFile`）。
  未修改其代码，也未内联进入口包（`main.tsx` 里按需动态 import）。

## xterm.js

- 项目：`xtermjs/xterm.js`（npm：`@xterm/xterm`、`@xterm/addon-fit`）
- 许可证：MIT
- 使用方式：右侧栏内置终端的渲染层（通过 npm 依赖引入，不修改其源码）。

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
