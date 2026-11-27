# Studio-v2 开发计划

> 创建时间：2026-06-16 · 最后校准：2026-08-29
> 设计系统：AB-v4 暖纸白/暖炭黑 + 焚橙
> 访问地址：http://localhost:9002/ （启动方式见 [README.md](./README.md)）

---

## 关于这次校准

本文档此前长期停在「Sprint 1 D3 进行中」，而代码实际已有 11 个页面、约 16k 行、
路由全通、绝大部分页面直连真实后端。文档里的端口（4580）、技术决策（"复用旧前端
/api 代理"）也都与代码不符。

2026-08-29 按实际代码逐条重新核对了状态。下面每个 ✅ 都对应到了具体文件；
标 ⏳ 的是**确认没做**的，不是"可能没做"。

---

## 实际进度

### Sprint 1：脚手架 + 创作首页

| 天 | 任务 | 状态 | 依据 |
|---|------|------|------|
| D1 | 项目初始化 + AB-v4 设计令牌 | ✅ | `src/styles/tokens.css`（深浅双主题，20 个令牌/主题） |
| D2 | 创作首页框架 | ✅ | `pages/CreateHomePage.tsx`（944 行） |
| D3 | 模板画廊：分类筛选 + 卡片网格 | ✅ | 同上 |
| D4 | 模板封面视觉优化 | ✅ | 同上 |
| D5 | **对接真实模板 API** | ⏳ | `CreateHomePage.tsx:131` / `:145` 仍是硬编码数组 |

### Sprint 2：创作工作台

| 天 | 任务 | 状态 | 依据 |
|---|------|------|------|
| D6 | 工作台框架：步骤轨道 + 三栏 | ✅ | `pages/WorkbenchPage.tsx`（622 行） |
| D7 | 左侧：已铸档案 + 进度 | ✅ | 同上 + `types/creation-loop.ts` 六步定义 |
| D8 | 中间：卡片舞台 + **原地编辑** | ⏳ | `components/StepOutput.tsx` 只读展示，无编辑入口 |
| D9 | 右侧：Agent 随行对话流 | ✅ | `components/CopilotPanel.tsx` + `Composer.tsx`，SSE 流式 |
| D10 | 底部推进条（通过/重铸） | ✅ | `WorkbenchPage.tsx` 走 `reviewLoopStep`，`awaiting_review` 时亮闸门 |

### Sprint 3：仿真模拟 + 智能体

| 天 | 任务 | 状态 | 依据 |
|---|------|------|------|
| D11 | **仿真模拟界面：圆桌讨论** | ⏳ | 无此 UI。仿真目前只在后端跑，前端只有文案描述（`types/creation-loop.ts:72-75`） |
| D12 | **仿真结果→产出转换** | ⏳ | 同上 |
| D13 | 智能体管理页面 | ✅ | `pages/AgentsPage.tsx`（644 行，7 个真实 API 调用） |
| D14 | 角色卡详情增强 | ✅ | 同上 + `types/experts.ts` / `types/agents.ts` |
| D15 | 智能体参与创作 | ✅ | `components/CastPanel.tsx` + `hooks/use-composer-data.ts` |

### Sprint 4：知识图谱 + 版本管理

| 天 | 任务 | 状态 | 依据 |
|---|------|------|------|
| D16 | 知识图谱可视化 | 🔨 | `components/LiveGraph.tsx`（231 行）已在 AutoMode 用；但独立图谱页仍是占位 |
| D17 | 图谱实时更新 | ✅ | `AutoMode.tsx` 轮询 `fetchGraphData` |
| D18 | **产出版本对比 diff** | ⏳ | 无实现。`types/guided-mode.ts:129` 有个"版本快照"类型，但属已停用模块 |
| D19 | 断点续作 | ✅ | `resumeLoop` 已接入 `WorkbenchPage.tsx:235` 与 `AutoMode.tsx:256` |
| D20 | 联调测试 | 🔨 | 前后端已能跑通，但没有端到端回归 |

### Sprint 5：营销首页 + 完善

| 天 | 任务 | 状态 | 依据 |
|---|------|------|------|
| D21-D22 | **暖纸白营销首页** | ⏳ | studio-v2 里没有营销落地页。相关设计稿在仓库根的 novel-site 系列提交里 |
| D23-D25 | 交互/视觉打磨、集成测试 | ⏳ | 未开始 |

---

## 真实待办（按建议顺序）

### 1. 模板数据接真实 API — 小，且比看上去更小

`CreateHomePage.tsx:131-142` 的 `GENRE_TEMPLATES` 和 `:145-156` 的 `AGENT_TEMPLATES`
是两个硬编码数组，注释挂着「TODO: 对接 API」。

**这个 TODO 是陈旧的：API 早就写好了。** `fetchGenres`（`lib/api.ts:1259`）和
`fetchAgentTemplates`（`lib/api.ts:1272`）都已存在，而且已经被 `AgentsPage` 和
`hooks/use-composer-data.ts` 在用。这里只需要接上，不需要新写后端。

### 2. 知识图谱独立页

`pages/GraphPage.tsx` 只有 11 行占位，**而且没挂进 `App.tsx` 的路由** ——
现在没有任何入口能走到它。

可复用的现成组件有两个：`LiveGraph.tsx`（231 行，AutoMode 在用，跟着 loop 实时长）
和 `KnowledgeGraph.tsx`（404 行，功能更全但目前无人引用）。先决定留哪个，别两个都留着。

### 3. 主题切换只在一个页面生效

深浅主题的全部逻辑都在 `CreateHomePage.tsx:188-193`（读 `localStorage("v2-theme")`）
和 `:236-238`（写 `document.documentElement.dataset.theme`）。

后果：直接访问 `/settings` 或 `/library`（没先经过 `/create`）时，
`data-theme` 属性没人设置，存好的深色偏好会丢，页面回到浅色。

修法是把 localStorage 读取提升到 `main.tsx`，或做一个共享的 theme hook/context。
目前没有任何共享的主题模块。

### 4. 四个测试套件跑不起来

`src/types/skills.test.ts`、`src/types/agent-types.test.ts`、
`src/components/composer-trigger.test.ts`、`src/hooks/use-installed-skills.test.ts`
—— 四个 vitest 套件，内容是有价值的（`agent-types.test.ts` 甚至跨包 import 了
`engines/tianyan` 的 `AGENT_TYPE_DEFS` 做契约校验）。

但它们**执行不了**：`package.json` 没有 `test` 脚本、没有 vitest 配置、
`vitest` 只在仓库根的 devDependencies 里。根 `package.json` 的
`"test": "cd packages/studio-v2 && npm run test"` 因此必然失败。

### 5. 约 1,700 行无人引用的组件

占 `src/` 的约 11%，是目前最大的一块清理空间：

- `pages/GraphPage.tsx`（11）— 见待办 2，可能是要留的
- `components/KnowledgeGraph.tsx`（404）— 被 `LiveGraph` 取代
- `components/SixAgentPipeline.tsx`（283）
- `components/steps/` 全部 6 个（1001 行）— 引导式表单向导，在 WorkbenchPage
  改成快照驱动的 `StepOutput` 之后就孤立了

⚠️ **`types/guided-mode.ts` 不能跟着一起删** —— `ConversationMode.tsx:29`
还在从里面 import `IntentCardData`。

建议单独一个提交做删除，方便单独回滚。

---

## 技术决策

| 决策 | 选择 | 原因 |
|------|------|------|
| 框架 | React 18 + TypeScript | 团队熟悉，生态成熟 |
| 构建 | Vite 5（端口 9002，`strictPort`） | 启动快，HMR 好 |
| 样式 | CSS + CSS Variables | 轻量，无需额外依赖 |
| 路由 | React Router v6 | 简单直接 |
| 图标 | Lucide React | 清晰一致 |
| 状态 | useState + Context | 简单场景够用，后期再引入 Zustand |
| **API** | **绝对地址直连后端 4579，不走 vite proxy** | proxy 只在 `vite dev` 下存在，`build` 出的静态站点一部署就满屏 404；且同源假象会把 CORS/cookie/SSE 凭证问题糊到上线才爆。完整理由见 `src/lib/api-origin.ts` 顶部 |
| 包管理 | pnpm workspace | 全仓统一；**不要在本目录跑 npm install**，见 README |

---

## 优先级原则

1. **核心路径优先**：首页→选模板→创作→产出，这条路径必须最先跑通
2. **数据驱动**：静态页面完成后，立刻对接真实 API 数据
3. **视觉与功能并行**：功能可用后，立即优化视觉到设计稿标准
4. **每天可演示**：每天结束时有可看的产出，不堆到最后
5. **文档跟着代码走**：这份文档滞后了两个月才被发现，代价是照它启动根本起不来。改完功能顺手校准状态
