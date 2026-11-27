# 焚诀 · Skoob 客户端（本地运行）

客户端在用户电脑上跑整套后端：创作循环、天衍推演、仿真剧场、Agent、知识图谱都在本机；会员、扫榜、评测、模板、脑洞、朱雀等平台数据由本地后端转到云端（默认 https://skoob.cc）。界面与网页共用 `packages/web`，客户端布局由 `isTauri` 选择。规划与进度见 `docs/plans/2026-10-06-desktop-local-runtime.md`。

## 随包内容

| 目录 | 内容 |
|---|---|
| `binaries/node-<target>` | Node 26.10.0（Tauri externalBin） |
| `resources/app/` | 后端：生产依赖 + 各包 dist + 前端产物 + 官方内容，与 `deploy/production/Dockerfile.app` 同一布局 |
| `resources/neo4j/` | 本地图谱：Neo4j 社区版 5.26（与云端同版本，GPLv3，许可见 `resources/licenses/neo4j`） |
| `resources/jre/` | 图谱用的 Java 21 运行时（Eclipse Temurin） |

运行时数据在系统应用数据目录（macOS `~/Library/Application Support/com.skoob.desktop/`）：`workspace/pglite`（关系库）、`workspace/objects`（书稿文件）、`workspace/graph`（图谱）、`backend.log` / `backend.out.log`（后端日志）。

## 构建

只能在目标平台上构建（后端依赖里有原生模块）。首次会下载 Node / Java / Neo4j 并按官方校验和核对，缓存在 `.desktop-cache/`。

```sh
pnpm --filter @skoob/desktop build                    # 构建全部代码、组装随包内容、打安装包
node packages/desktop/scripts/prepare-runtime.mjs --skip-build --skip-install   # 只换代码，沿用已装好的依赖
```

本机有代理时脚本会让下载走 `https_proxy`（Node 的 fetch 默认不认代理）。

## 运行方式

外壳（`src-tauri/src/main.rs`）用随包 Node 启动 `packages/studio/dist/api/index.js`，环境：`SKOOB_RUNTIME=local`、`SKOOB_DESKTOP_SHELL=1`、`SKOOB_SERVE_WEB=1`、项目根与数据目录指向应用数据目录、`SKOOB_LOCAL_RESOURCES` 指向随包资源。后端在 stdout 打出 `{"event":"ready","port":…}` 后，窗口打开本机地址。退出时外壳往 stdin 写 `stop`，后端优雅关闭（内嵌库落盘、图谱进程退出）；stdin 断开同样退出。

登录沿用中转站 OAuth：桌面壳打开系统浏览器，经 skoob.cc 完成授权与交换；本机凭浏览器绑定的交接码领取会话。安装包仅保留公开 client_id，不携带 OAuth secret。

## 开发调试

不打包也能在本机跑本地模式：

```sh
SKOOB_RUNTIME=local SKOOB_DATA_DIR=/tmp/skoob-local SKOOB_STUDIO_PORT=4590 \
SKOOB_LOCAL_NEO4J_HOME=<neo4j 目录> SKOOB_LOCAL_JAVA_HOME=<java21 目录> \
  node --env-file=.env --import "$PWD/packages/studio/node_modules/tsx/dist/loader.mjs" packages/studio/src/api/index.ts
```

没给 Neo4j 时沿用 `.env` 里的图谱地址并告警。前端用 `SKOOB_API_ORIGIN=http://127.0.0.1:4590 npx vite --port 9012`，后端加 `SKOOB_ALLOWED_ORIGINS=http://localhost:9012`，浏览器打开 `/create?previewShell=desktop`。

## 待办

签名与公证（需要 Apple 开发者证书）、dmg、Windows 包、网页搜索所需的浏览器随包、后端打单文件瘦身。
