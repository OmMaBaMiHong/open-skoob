# Skoob 脚本指引

入口核对：2026-10-13。命令名以根 [package.json](../package.json) 为准；全项目入口见 [文档指引](../docs/README.md)。

| 任务 | 现有入口 | 使用依据 |
|---|---|---|
| 统一构建与启动 | pnpm build:app / pnpm start | [统一应用包](../deploy/production/unified-app.md) |
| workspace 检查 | pnpm test / pnpm typecheck | verify-workspace.mjs；按改动范围选检查 |
| UI 与架构治理 | pnpm guard:ui / pnpm guard:architecture | [设计规范](../docs/design-system.md)、[统一治理](../docs/plans/2026-10-05-unified-component-governance.md) |
| 数据库迁移 | pnpm db:migrate | core 的 migrate 命令；[部署纪律](../deploy/DEPLOY-STANDARD.md) |
| 官方内容构建 | build-official-content.mjs | 输出到 official-content；[Skill 指引](../docs/skill-system-playbook.md) |
| 数据导入/修复/迁移 | package.json 中对应专项命令 | 先读具体脚本、来源和目标；不能因出现在表里就批量执行 |
| 公开版导出 | export-public-web.mjs 及对应测试 | [开源边界](../docs/open-source.md)与审核清单 |

`build-genre-skills.mjs`、`build-archetype-skills.mjs` 和 `verify-skills-load.mts` 是历史磁盘时代的工具：前两者写 `.skoob/skills`，后者仍按磁盘目录与旧加载参数校验。现行能力加载从数据库读取，它们不属于日常验证入口。

旧“清空 workflows/events.db”“物化后删除已确认产物”的教程已退出。作品、会话、账本、已确认工作流和运行时数据不属于本次文档清理；迁移/删除只按对应任务的明确范围与恢复记录执行。
