# Makefile：前端打包 → 拷入 embed → 编译成单个自包含二进制。
#
#   make                 # 开发构建（默认，不裁剪符号）
#   make release V=1.0.0 # 发布构建（-s -w + 外部链接），版本号注入 main.version
#   make test            # 后端 go test + 前端 vitest
#   make clean           # 清理产物（并把 embed 里的占位 index.html 还原）
#
# 部署约定：只部署 ccweb 本身；claude 由「设置 → 部署」按版本下载到数据目录，
# 不再随包分发、也不回退 PATH。服务只监听 unix socket，由网关按 baseurl 前缀反代。

ROOT     := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
BACKEND  := $(ROOT)/backend
FRONTEND := $(ROOT)/frontend
EMBED    := $(BACKEND)/internal/webui/embed
OUT      := $(ROOT)/bin/ccweb

V        ?= 1.0.0

# 项目本地 Go 缓存：宿主机的 GOCACHE 往往不可写。
GOCACHE    ?= $(ROOT)/.gocache
GOMODCACHE ?= $(ROOT)/.gomodcache
export GOCACHE GOMODCACHE
export GOFLAGS := -buildvcs=false
export npm_config_cache ?= $(ROOT)/.npmcache
# 由 `make diag` 设置：让 vite 产出不压缩 + sourcemap 的取证版（见该目标）。
CCWEB_DIAG_BUILD ?=

# node 环境：前端构建与 vitest 都要 node/npm。飞牛把依赖应用注入 PATH，这里再补一次
# 兜底（`make` 可能跑在极简 shell 里）。这份 Makefile 只用于本机开发，不进产物；
# 换 nodejs 版本时改这一行，或 `make NODE_BIN=/path/to/bin test` 覆盖。
NODE_BIN ?= /var/apps/nodejs_v24/target/bin
export PATH := $(NODE_BIN):$(PATH)

.PHONY: all dev release diag build frontend test test-backend test-frontend vet fmt clean

.NOTPARALLEL:

all: dev

dev: ## 开发构建
	$(MAKE) build LDFLAGS="-X main.version=$(V)"

release: ## 发布构建
	$(MAKE) build LDFLAGS="-s -w -X main.version=$(V)"

# 取证版：**只用于排障，不要发布**。
#
# `CCWEB_DIAG_BUILD=1` 让 vite 不压缩、保留函数名并生成 sourcemap，**并把 React 换成
# 开发构建**——只关掉我们自己的压缩是不够的：react-dom 按 `process.env.NODE_ENV` 二选一
# 引入，正式构建里打进包的永远是 production 版，错误文案仍是那句不可读的
# `Minified React error #185`。开发版才带「useEffect 依赖每次都变」的告警与真组件名。
# 装上这份、重现一次，诊断块里的栈就带真名字。
#
# 两条边界（见 frontend/vite.config.ts 的文件头）：
#   - 产物 16MB（正式版约 2MB 的 dist，打进二进制约 20MB → 约 60MB）；
#   - `.map` 里是完整源码，且后端把 `assets/*` 的缓存设成 immutable 一年——
#     任何能访问前端的人都能下到它。拿到栈之后立刻重新 `make release` 覆盖掉。
diag: ## 取证版构建（不压缩 + sourcemap + React 开发构建，别发布）
	$(MAKE) build LDFLAGS="-X main.version=$(V)-diag" CCWEB_DIAG_BUILD=1

frontend:
	@echo "==> 构建前端"
	# CCWEB_VERSION 传给 vite：诊断块里要能回答「跑的是哪个版本、哪一次构建」
	# （见 frontend/index.html 的 diagnose）。正式包里它是 `make release V=x.y.z`
	# 的那个版本号，不用再单独维护一份。
	cd "$(FRONTEND)" && npm install --no-audit --no-fund && CCWEB_DIAG_BUILD="$(CCWEB_DIAG_BUILD)" CCWEB_VERSION="$(V)" npm run build

build: frontend
	@echo "==> 拷贝前端产物到 embed"
	# 保留 .gitkeep：embed/ 目录必须存在，go:embed 才能编译。
	rm -rf "$(EMBED)/assets"
	rm -f "$(EMBED)/index.html"
	mkdir -p "$(EMBED)"
	cp -r "$(FRONTEND)"/dist/. "$(EMBED)"/
	@echo "==> 编译后端"
	mkdir -p "$(GOCACHE)" "$(GOMODCACHE)" "$(ROOT)/bin"
	cd "$(BACKEND)" && go build -trimpath -ldflags "$(LDFLAGS)" -o "$(OUT)" ./cmd/ccweb
	@echo "==> 完成：$(OUT)"
	@ls -lh "$(OUT)"

# `test` 跑完两边**再**汇总失败。
#
# 不能写成 `test: test-backend test-frontend`：`make` 遇错即停，后端一旦有失败
# （本机上 `internal/trimapi` 会因为没有创建 unix socket 的权限而失败），前端那
# 两千多个用例根本不会跑，一条命令只得到半份结论。这里两条都跑、分别记下结果，
# 全部结束之后才返回非零。
test:
	@rc=0; \
	$(MAKE) test-backend || rc=1; \
	$(MAKE) test-frontend || rc=1; \
	if [ $$rc -ne 0 ]; then echo "==> 有测试失败（见上面输出）"; fi; \
	exit $$rc

test-backend:
	cd "$(BACKEND)" && go test -timeout 120s ./...

test-frontend:
	cd "$(FRONTEND)" && npx vitest run

vet:
	cd "$(BACKEND)" && go vet ./...

fmt:
	cd "$(BACKEND)" && gofmt -w .

clean:
	# 只删构建产物 ccweb；bin/ 里还可能有部署时放进来的 claude，不能整目录删。
	rm -f "$(OUT)"
	rm -rf "$(EMBED)/assets"
	rm -f "$(EMBED)/index.html"
