# 托管语言运行时（node / python）

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## node 装不上 ≠ 网络问题：先看加载器报缺哪个库

实测（2026-12，本机 fnOS / Debian 12）`node-v26.15.1-linux-x64` 的 ELF：

```
DT_NEEDED : libatomic.so.1, libdl.so.2, libm.so.6, libstdc++.so.6, ...
DT_RPATH  : None
DT_RUNPATH: None
```

Debian 12 默认**不装** `libatomic1`（`dpkg -l libatomic1` 为空，`find / -name 'libatomic.so*'` 无结果），
而 ELF 里没有 RUNPATH 意味着加载器只去系统搜索路径找。结果是：

- 下载成功、解包成功、`bin/node -v` 一跑就 `exit 127`：
  `error while loading shared libraries: libatomic.so.1: cannot open shared object file`；
- 安装流程把「跑不起来」判成失败，`run()` 随即 `RemoveAll` 掉刚解包的目录；
- 界面上只剩一句「托管 npm 跑不起来」，重试多少次都一样——宿主缺库这件事不会自己变。

**node 24 的官方构建不链接 libatomic**（同一台机器 `ldd` 缺库数 0），所以「换个版本就能装」
只是碰巧绕开，根因还在。不要把「退回旧版本」当成修法。

### 修法（`internal/runtimebin/syslib.go`）

与 `sandboxbin` 取 bwrap 同一条口径：**从 Debian 镜像取那一个库、按官方 Packages 索引里的
sha256 校验、解进托管目录**，不 apt、不写 `/usr/lib`、不依赖宿主装没装。

1. 先实跑 `node -v`，只在真的报出缺库时才动手（宿主本来装齐的机器上一处行为都不改）；
2. 从错误串里抽库名（`loading shared libraries: <name>:`），不认识就老实说「这台机器要
   `apt-get install libatomic1`」，不要猜；
3. `.so` 放进 `<runtime>/node/<ver>/lib`，同时建 SONAME 软链（`libatomic.so.1 → libatomic.so.1.2.0`）；
4. **装启动器**：`bin/node` 换成三行 sh，真身改名 `node.real`，由启动器设
   `LD_LIBRARY_PATH=<ver>/lib` 后再 exec。

**为什么必须换启动器、不能只把 .so 放二进制旁边**：ELF 里没有 RUNPATH，加载器不看二进制
所在目录（实测把 `libatomic.so.1` 放在 `bin/` 与 `bin/../lib/` 都仍然 not found）。
也**不能要求每个调用方自己设环境变量**：officebin、browserbin、模型自己敲的 bash 是三条
不同的路径，npm 还走 `#!/usr/bin/env node`。

启动器里 `LD_LIBRARY_PATH="$LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"`：外部值追加在后面，
且**不留空项**（空项会被加载器当「当前目录」，是已知的劫持面）。

### 校验必须先跑 node 本体，再跑 npm

原来直接跑 `node <npm-cli.js> --version`，缺库时报的是混了 `env` 一层的话，看起来像
「npm 坏了」。顺序改成 `ensureNodeLibs` → npm 自检，归因才对得上。

## 下载必须带 User-Agent

Go 的 `http.Client` 不设 UA 时发 `Go-http-client/2.0`，**USTC 镜像对它直接回 403**。实测同一 URL：

| UA | 结果 |
|---|---|
| `Go-http-client/2.0` | 403 |
| 不设（同上） | 403 |
| `curl/8.0` | 200 |
| `ccweb-runtime-installer` | 200 |

`curl` 默认带 UA，所以手工复现不出来——症状是「浏览器能下、应用下不了」，看起来像被镜像封了。
`sandboxbin` 早记过这条（它取 bwrap 的 deb 也走 USTC），但 `runtimebin.fetchVerified` 原来只
下阿里云（阿里云不挑 UA），接上 Debian 镜像之后才暴露。**新加任何向第三方镜像的下载都要设 UA。**

## 为什么库和解释器都托管、不回退系统

见 `internal/runtimebin/runtimebin.go` 包头：系统 node 是「应用商店装着就有、卸了就全残」
（内置浏览器与 Office 引擎都靠它），系统 `python3` 在 Debian 12 上是 EXTERNALLY-MANAGED
（PEP 668，`pip install` 直接挡）。两者都不是产品该依赖的东西。

托管目录（`CCWEB_RUNTIME_DIR`，即应用数据目录下的 `runtime/`）可以整目录删掉重装，
不写任何系统路径——**这条别改成 `apt-get install`**：那会让「重装系统之后要做什么」
从「点一次安装」变成「先 apt 再点」。

## deb 解析抽在 `internal/debfile`

`sandboxbin` 取 bwrap、`runtimebin` 取 libatomic 走的是同一条「下载 deb → 找 data.tar →
解开 → 按名取文件」的路，ar 头那 60 字节的算术**只保留一份**（`debfile.Member` /
`debfile.TarReader`）。xz 仍调系统 `xz -dc`：Go 标准库没有 xz，引纯 Go 的 xz 库破零依赖约定。

## 真跑一条（默认跳过）

改这条链路必须至少真装一次——单测里下载有 httptest、解包有手造 tar、启动器有假 `node.real`，
每一环都能「看起来验证过」，而「宿主缺库」只有真装才暴露：

```bash
cd backend
GOCACHE=/tmp/gocache-ccweb GOFLAGS=-buildvcs=false \
  CCWEB_RUNTIME_REAL_INSTALL=1 go test ./internal/runtimebin/ -run TestRealNodeInstall -v
```

它断言：`node -v` 是钉死的版本、托管 npm 能跑、缺库宿主上 `node.real` 与启动器都在、
`libatomic.so.1` 落在 `lib/`、`bin/npm` 的符号链接没被解包破坏。

## 不要用 `install_dep_apps` 依赖应用商店的 node

它只表达「那个应用启动失败，跳过当前应用启动」，对 `ctl_stop=false` 的 CLI 类应用是空操作，
只增加耦合。本机唯一使用者 `magpie` 自己仍写着 `resolve_bun()` 探测。
