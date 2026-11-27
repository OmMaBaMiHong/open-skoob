# 焚诀 (Burn Art) · Skoob

焚诀（Burn Art，项目代号 Skoob）是小说领域的 Agent 与持续积累的知识库。四大引擎共同服务创作：天魔负责灵感，天王负责拆解与知识模板，天衍负责世界仿真，天工提供 AI 生图、小说封面、AI 检测与改写等工具。

核心要求：**每一个生成或提取的设定，都成为带档案的智能体**，只有详细程度不同。设定既服务本书，也可在获得权限后供其他作品召唤参考。

本仓库从 pi-monorepo 中的 TiMo 产品独立抽取而来，可独立部署，通过 npm 引用 PI 生态包。开源版聚焦小说创作链路（含互动影游与桌面客户端）；剧本、短剧与漫剧制作不在开源范围。

## 能力

- 六步创作：意图卡 → 世界观生成 → 书名与简介 → 全书大纲 → 卷与循环 → 章节正文
- 长大纲先骨架后细化，分批校验、检查点保存和恢复；快速直出也保留创作编排
- 天王拆书、知识检索、多步骤多模板、风格组合与策略路由
- 设定档案、实体关系、天衍仿真与按需知识参考
- 小说聊天、引导、剧场与独立互动影游入口
- 桌面客户端在本机运行整套后端（见 [客户端说明](packages/desktop/README.md)）
- 支付、订单和余额由中转站维护

“有实现”与“整条链路已通过上线验收”不同，状态以对应专题和注明版本的验收记录为准。

## 包结构

- packages/core — 创作引擎（@skoob/core）
- packages/engines/tianwang — 天王语义检索与索引（@skoob/tianwang）
- packages/engines/tianyan — 天衍世界模拟（@skoob/tianyan）
- packages/engines/tianmo — 天魔热榜（@skoob/tianmo）
- packages/engines/tiangong — 天工工具引擎（检测 / 指纹 / 改写；生图与封面服务亦归属天工）（@skoob/tiangong）
- packages/studio — 后端服务（@skoob/studio）
- packages/web — Web 前端（包名仍为 @skoob/studio-v2）
- packages/desktop — Tauri 桌面客户端打包（@skoob/desktop）
- packages/memory、packages/engine-contracts、packages/web-research — 记忆、引擎契约与联网检索支撑包

## 依赖的 PI 包（锁定 1.2.0）

- @earendil-works/pi-ai
- @earendil-works/pi-agent-core

## 快速开始

环境要求：Node.js >= 26.10.0，pnpm >= 11.15.1，Docker。版本以根 package.json 为准。

本地开发直接跑源码：前端 Vite（9002）+ 后端 tsx watch（4579），数据库、图谱和对象存储用 Docker。

    pnpm install --frozen-lockfile
    cp .env.example .env          # 填入自己的数据库、对象存储与模型连接；绝不提交 .env
    docker network create local-infra            # compose 使用的共享网络，已存在则跳过
    docker compose --profile standalone up -d postgres minio
    docker compose up -d neo4j
    npm run db:migrate            # 应用数据库迁移
    npm run dev:backend           # 后端 http://localhost:4579（改代码自动重启）
    npm run dev                   # 前端 http://localhost:9002

沿用已有 `.env` 时不要覆盖账号、模型、数据库和对象存储配置。机器上已有兼容的 PostgreSQL / S3 服务就直接指过去，不必起 compose 里那份。

**Postgres 是必需的**：智能体名册、聊天消息、工作流事件、资产登记都在里面。
服务启动时会自检「连得上 + 迁移跑齐了」，不满足会直接失败并告诉你怎么修 ——
而不是先起来、再在某个功能里崩一句 `relation "..." does not exist`。

迁移相关：

    npm run db:migrate            # 应用未跑过的
    npm run db:migrate -- --dry   # 只看有哪些待应用
    npm run db:migrate -- --force # 重跑全部（迁移都写成幂等的）

## 桌面客户端

桌面壳在本机运行整套后端与知识图谱，界面与网页共用 packages/web。只能在目标平台上构建（后端依赖含原生模块）：

    pnpm --filter @skoob/desktop build

随包内容、运行方式与调试方法见 [客户端说明](packages/desktop/README.md)。GitHub Actions 的 `Desktop packages` 工作流可分平台产出安装包。

## 文档导航

- [设计系统](docs/design-system.md) — UI 规范与守门规则。
- [客户端说明](packages/desktop/README.md) — 桌面随包内容与本地运行。
- [执行沙箱](deploy/agent-runner/README.md) — Agent 隔离执行镜像。
- [贡献指南](CONTRIBUTING.md) · [第三方许可](THIRD_PARTY_NOTICES.md)

## 许可证

AGPL-3.0-only，详见 LICENSE。