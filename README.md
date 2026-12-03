![焚诀 Skoob 创作工作台：一个小说智能体 · 四大引擎](docs/assets/hero-home.png)

![License](https://img.shields.io/badge/license-AGPL--3.0--only-8b5f29?style=flat-square)

## 这是什么

焚诀 Skoob 是一个面向长篇与连载网文的 **AI 多智能体创作工作室**。它不是让一个 AI 从头编到尾，而是让一队各有分工的智能体，像专业编辑部一样接力创作：规划、执笔、审校、修订，每一环都有专门的智能体负责、校验与交接。

围绕作者最常遇到的**卡文、AI 味、拆书与写书**问题，把灵感、知识积累和正文创作连接起来。一本书留下的不只是正文，还有世界规则、实体关系与可参考的设定档案。

这个仓库是它的**完整创作工作台**：前端、可独立运行的本地后端、六步创作流水线与多智能体编排，以及四大引擎的本地实现。配置自己的模型后即可开始创作；热榜、模板库等实时内容经官方云端持续更新。开源版聚焦小说创作链路（含互动影游与桌面客户端）；剧本、短剧与漫剧制作属于商业版，不在开源范围。

## 怎么使用

去 [gaotk.com/keys](https://gaotk.com/keys) 中转站授权登录，创建一把属于你的 Key；回到 Skoob 填入 Key，即可调用大模型开始创作——写书、拆书、知识图谱、仿真、AI 检测……一把 Key 全部用上。

<p align="center">
  <img src="docs/assets/usage-key.jpg" alt="gaotk.com/keys 中转站：创建密钥——选择厂商与分组，设置额度与有效期" width="820"/>
  <br/>
  <em>中转站创建密钥：选择模型厂商（Anthropic / OpenAI / 国产模型），随用随配</em>
</p>

不用自建模型服务，不用配环境——Key 就是你的通行证。

## 多智能体协作创作

> 一本书，就是一支配得上的专家团。

焚诀不是让一个 AI 从头编到尾，而是让一队各有分工的智能体像专业编辑部一样接力创作。**每一本书都有自己的创作团队，每一个设定都有自己的档案身份。**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/agents-dark.svg">
  <img src="docs/assets/agents-light.svg" alt="多智能体协作：一句话灵感经写书六师接力，沉淀为一本书的作品专家团；设定即智能体，拆书八师逆流程" width="100%">
</picture>

* **设定即智能体。** 创作或拆解一本书时，每一个人物、地点、势力、器物、能力与世界规则，都会成为带档案的智能体 —— 拥有稳定标识、类别、定义、来源与作品关系。角色不是提示词里的一段描述，而是书里持续存在、可被随时召唤的知识实体；跨章节、跨作品复用时有据可查、有源可溯。

* **作品专家团。** 一本书完成创作或拆解后，会沉淀为这本书的专家团：整支团队或单个成员都可以被召唤进创作会话，读取完整档案与沉淀资产。写作时六师接力（规划师 → 编排师 → 执笔师 → 审校师 → 修订师 → 结算师），拆书时八师逆流程（入库师 → 测绘师 → 开卷师 → 本体师 → 纪事师 → 脉络师 → 设定师 → 验收师），每个环节都由专门智能体负责、校验与交接。

* **子智能体委派已落地。** 主创作流程可以把具体任务指派给角色智能体执行：受派的专家按核心契约顺序跑任务、留下可审的证据，暂停后会话能从封存的进度续跑。设定智能体不再只是档案，而是能干活、能汇报、能接力的一员。

## 四大引擎

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/engines-dark.svg">
  <img src="docs/assets/engines-light.svg" alt="四大引擎：天魔发现灵感、天王积累知识、天衍推演世界、天工创作工具" width="100%">
</picture>

| 引擎                | 定位   | 提供什么能力                                 |
| ----------------- | ---- | -------------------------------------- |
| **天魔** `TIANMO`   | 发现灵感 | 多平台热点聚合与趋势聚类・脑洞与故事种子・书名与简介参考           |
| **天王** `TIANWANG` | 积累知识 | 八师逆向拆书・章节级全文索引与知识检索・模板与风格资产・策略路由・设定智能体 |
| **天衍** `TIANYAN`  | 推演世界 | 世界本体与实体关系建图・角色画像与信念轨迹・智能体互动与多轮事件仿真     |
| **天工** `TIANGONG` | 创作工具 | AI 生图与小说封面・AI 检测・文本改写                  |

四大引擎的本地实现随本仓库开源：拆书、建图、仿真、检测在本机即可运行；热榜、官方模板库等实时内容由官方云端更新，权益由中转站实时校验。

## 创作流水线

**六步创作**：意图卡 → 世界观 → 书名与简介 → 全书大纲 → 卷与循环 → 章节正文

人物、地点、势力、器物与世界规则的设定档案贯穿创作全程。长大纲先骨架后细化，分批校验、检查点保存和恢复；快速直出保留基础创作流程；需要更深入的剧情推演时，再调用天衍仿真。

在小说工作台可以为每本书选择章节目录的规划范围。开始写一章时，执笔师读取已确认的章纲，再按需加载创作材料。规划和正文会随模型输出逐步显示。任务中断后可以沿用已保存的进度和手动编辑过的正文继续写。

在书库的作品菜单中可以下载长篇或短篇正文，支持 TXT、Markdown 和 EPUB。长篇导出会列明已有目录但缺少正文的章节。拆书记录可下载已完成部分的资料包，清单标明实际覆盖的章节。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pipeline-dark.svg">
  <img src="docs/assets/pipeline-light.svg" alt="六步创作：意图卡、世界观、书名与简介、全书大纲、卷与循环、章节正文，设定档案贯穿全程" width="100%">
</picture>

**一章的写书六师接力**：

```
规划师(CHAPTER MEMO) → 编排师(CONTEXT PACKAGE) → 执笔师(CHAPTER DRAFT)
→ 审校师(AUDIT REPORT) → 修订师(REVISED DRAFT) → 结算师(TRUTH STATE)
```

**拆书八师逆流程**：

```
入库师(SOURCE MANIFEST) → 测绘师(BOOK INDEX) → 开卷师(OPENING PROFILE)
→ 本体师(GRAPH SKELETON) → 纪事师(CHAPTER CARDS) → 脉络师(REVERSE OUTLINE)
→ 设定师(AGENT PROFILES) → 验收师(QUALITY GATES)
```

## 综合实例：这些能力都在真实界面里

下面全部来自 Skoob 的真实产品界面——一本书从拆解、建图、仿真、检测到同人二创的完整链路。

### 知识图谱：整本书的实体关系网

拆书与创作全程建图：人物、势力、器物与世界规则都成为图谱节点，一本书就是一张可以点开的关系网。

<p align="center">
  <img src="docs/assets/knowledge-graph-overview.jpg" alt="知识图谱概览：28 部书以卡片织成关联图谱" width="820"/>
  <br/>
  <em>知识图谱概览：28 部书 · 拖动旋转 · 滚轮缩放</em>
</p>

<p align="center">
  <img src="docs/assets/knowledge-graph-node.jpg" alt="知识图谱节点：混元宗档案——剧情权重、出场轨迹、敌对关联" width="820"/>
  <br/>
  <em>点开节点即是档案：剧情权重 86 · 出场 544 次 · HOSTILE_TO 敌对关联一目了然</em>
</p>

### 拆书：八师逆向拆一本书

入库师 → 测绘师 → 开卷师 → 本体师 → 纪事师 → 脉络师 → 设定师 → 验收师，八步把一本书拆解成题材、世界底子、开篇手法、世界观总纲与文风画像——一部《大道独行》（校对版全本）生成 5856 个智能体。

<p align="center">
  <img src="docs/assets/deconstruction-overview.jpg" alt="拆书成果：《大道独行》题材、世界底子、开篇手法、世界观总纲、文风画像" width="820"/>
  <br/>
  <em>拆书成果页：一部书被拆成可检索、可复用的创作资产</em>
</p>

### 拆书资产：一本书沉淀成专家团

拆完即得资产：每个角色都成为带完整档案的智能体（性格 / 背景 / 目标 / 能力 / 关系），整本书沉淀为可召唤的专家团——写续篇、外传时直接调用。

<p align="center">
  <img src="docs/assets/character-archive.jpg" alt="角色档案：洛离——性格、外貌、背景、目标、冲突、能力、关系" width="820"/>
  <br/>
  <em>角色智能体档案：1596 个角色 · 6361 条关系 · 813 件器物……每一条都可追溯</em>
</p>

<p align="center">
  <img src="docs/assets/agents-expert-team.jpg" alt="智能体·专家团·技能：每本书的专家团，汇集人物与设定资料" width="820"/>
  <br/>
  <em>每本书都有自己的专家团：召唤它们讨论剧情，或参考资料写续篇外传</em>
</p>

### 仿真模拟：天衍推演一章

写章节正文前，先用天衍仿真跑几轮：可配置轮次、仿真方式（讨论场 / 舆情场 / 热榜场）与参演智能体权重，六师随行协作同步建图、画像与正文。

<p align="center">
  <img src="docs/assets/simulation-workbench.jpg" alt="天衍仿真：第 3 章仿真模拟——6 轮仿真、17 位参演、62 条发言" width="820"/>
  <br/>
  <em>仿真模拟：17 位参演 · 62 条发言 · 智能体权重可调，图谱 74 节点 / 185 边同步建好</em>
</p>

### 天工 AI 检测：AI 味一眼看穿

把章节丢进天工检测：三路信号融合（规则与文体统计 / 困惑度 / AI 特征审校师），全文逐段计分、文体指标对照人类小说区间，并定位每一处值得打磨的地方。

<p align="center">
  <img src="docs/assets/ai-detection-report.jpg" alt="天工 AI 检测：70% AI 风险，人工特征 55%、疑似 AI 45%、AI 特征 0%" width="820"/>
  <br/>
  <em>2,670 字章节检测：70% AI 风险 · 全文 100% 计分 · 指标权重可解释</em>
</p>

一份完整的检测报告长这样——全文逐段计分、三路信号融合判定、文体指标对照人类小说区间，并列出每一处值得打磨的地方：

<p align="center">
  <img src="docs/assets/ai-report-1.jpg" width="270" alt="检测报告 1/3：全文统计覆盖与分段判定"/>
  <img src="docs/assets/ai-report-2.jpg" width="270" alt="检测报告 2/3：70% AI 风险与评估维度权重"/>
  <img src="docs/assets/ai-report-3.jpg" width="270" alt="检测报告 3/3：文体指标与检测发现清单"/>
</p>

<sub>完整报告样例（可直接打开）：[docs/examples/ai-detection-report.html](docs/examples/ai-detection-report.html)</sub>

### 同人二创：基于母本开一条支线

选定正史分歧点、继承母本世界观与资产、注入新主角，六师协调者按 fanfic-policy 约束生成意图卡——同人支线明确标记，不冒充正史、不默认续接原作结局。

<p align="center">
  <img src="docs/assets/fanfic-creation.jpg" alt="同人二创：《我在神秘复苏里抢剧本》——分歧点锁定、保留与改造范围、新主角" width="820"/>
  <br/>
  <em>同人二创：锁定「七中之后」分歧点，正史事实原样保留，支线独立展开</em>
</p>

### 三种创作模式

引导模式从意图卡到正文逐步确认，每个关键决策都有你在场；剧场模式通过对话观察、参与和调整故事；互动影游以分支体验参与故事，探索不同选择带来的走向。

<p align="center">
  <img src="docs/assets/creation-modes.png" alt="三种创作模式：引导模式、剧场模式、互动影游" width="820"/>
  <br/>
  <em>引导模式 · 剧场模式 · 互动影游</em>
</p>

## 近期新增

相对早期公开版，创作工作台又长出了这些能力（均在真实界面可用）：

### 母本引用：二创直接取材已拆好的书

创作时可以把一本已拆解的书挂为母本：世界观、章节卡与循环结构按引用读取，二创取材复用已有拆解成果，不重新拆书。已完成的拆书与长篇还能把自己的成果连同母本引用打包成贡献模板，公开上传后供他人按版本绑定使用。

<p align="center">
  <img src="docs/assets/mother-book-reference.png" alt="天王模板详情：《大道独行》已拆解的模板资料——用这本书创作，小说二创 / 互动影游 / 查看资产" width="820"/>
  <br/>
  <em>母本引用：已拆解的书成为可复用模板，二创、互动影游或直接查看大纲与角色资产</em>
</p>

### 流派专家团：一套写法就是一支可召唤的团队

每个流派都是一套经过验证的创作方法论，也是该分类下所有书的父级集群：书目来自知识图谱的真实归属，点进去能看到每本书自己的专家团。召唤流派专家团 = 带着这套写法起一本新书。

<p align="center">
  <img src="docs/assets/genre-expert-teams.png" alt="智能体页：流派专家团——商战职场、末日种田流等流派集群与天王模板专家团" width="820"/>
  <br/>
  <em>流派专家团：方法论集群 + 书目归属 + 每本书自己的专家团</em>
</p>

### 模型路由・LLM 账本・模型评测

设置中心统一管理服务商与模型：默认模型、按任务路由、LLM 账本逐笔记录调用与花费，模型评测横向对比输出质量。中转站、自带服务商与本机直连模型各走各的计费，互不覆盖。

<p align="center">
  <img src="docs/assets/model-routing.png" alt="设置：模型配置——服务商、默认模型与模型路由" width="820"/>
  <br/>
  <em>模型配置：服务商接入、默认模型与任务路由</em>
</p>

### 更多

- **个人 Bot 与 Soul 记忆**：个人智能体有稳定 UID、成长档案与长期记忆，跨会话记得住偏好与进展。
- **智能体形象画廊与伴聊语音**：智能体档案自带形象画廊，AI 生图任务在档案内发起、恢复与管理，形象可设为主视觉；伴聊支持导入或录制音色，为智能体配上声音。
- **创作奖励**：完结作品公开、指定书首完公开可获创作奖励（当前分别为 ¥1 / ¥5，以活动页为准），拆书成果公开同样计入活动。
- **知识图谱本机化**：桌面客户端随包运行整套后端与 Neo4j 图谱，作品、会话与图谱全部留在本机。
- **拆书工作台渐进加载**：大书拆解按进度渐进呈现，异常卡片可恢复，章节状态与母本版本可追溯。

## 你会得到什么

|                 |                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------- |
| **三种创作模式**      | 引导模式从意图卡到正文逐步确认，每个关键决策都有你在场；剧场模式通过对话观察、参与和调整故事；互动影游以分支体验参与故事，探索不同选择带来的走向。全自动是减少逐步确认的运行策略，仍保留校验 |
| **作品与设定档案**     | 一本书沉淀出世界规则、实体关系与角色档案，跨章节、跨作品复用时有据可查、有源可溯                                                       |
| **本地创作工作台**     | 网页与本地后端完整公开，作品、会话、配置存本地，用自己的模型 Key 即可完成从灵感、大纲到正文的完整创作                                          |
| **官方 Free Key** | 领取官方 Key 即可体验免费的 Token 与云端能力；四大引擎由官方实时校验权益                                                     |
| **桌面客户端**       | Tauri 2 封装的 Windows / macOS 客户端，无需安装 Node 或 Docker                                              |
| **开放 API**      | 首批开放：天魔扫榜、脑洞、热点；天工 AI 检测；天衍仿真模拟；天王模板、设定                                                        |

## 跑起来

环境要求：**Node.js >= 26.10.0、pnpm >= 11.15.1、Docker**（版本以根 package.json 为准）。本地开发直接跑源码：前端 Vite（9002）+ 后端 tsx watch（4579），数据库、图谱和对象存储用 Docker。

```
git clone https://github.com/OmMaBaMiHong/open-skoob.git
cd open-skoob
pnpm install --frozen-lockfile
cp .env.example .env          # 填入自己的数据库、对象存储与模型连接；绝不提交 .env
docker network create local-infra            # compose 使用的共享网络，已存在则跳过
docker compose --profile standalone up -d postgres minio
docker compose up -d neo4j
npm run db:migrate            # 应用数据库迁移
npm run dev:backend           # 后端 http://localhost:4579（改代码自动重启）
npm run dev                   # 前端 http://localhost:9002
```

打开 `http://localhost:9002`：

1. **连官方 Key（推荐，最快体验）**：在「设置 → 模型配置」填写官方 API Key，或选择官方账号授权登录。没有 Key？去 [中转站密钥页](https://gaotk.com/keys) 创建 `openskoob-free` 分组的 Key，回来粘贴并验证。
2. **用自己的模型**：在「设置 → 模型配置」添加 OpenAI 兼容服务，本地基础创作不要求购买套餐。
3. **开始写**：首页输入灵感开始六步创作，确认意图卡后按步骤生成、确认或重写，正文保存到本地作品库；也可以从「智能体·专家团·技能」召唤专家团，或挂一本母本开始二创。

沿用已有 `.env` 时不要覆盖账号、模型、数据库和对象存储配置。机器上已有兼容的 PostgreSQL / S3 服务就直接指过去，不必起 compose 里那份。

**Postgres 是必需的**：智能体名册、聊天消息、工作流事件、资产登记都在里面。服务启动时会自检「连得上 + 迁移跑齐了」，不满足会直接失败并告诉你怎么修。迁移命令：

```
npm run db:migrate            # 应用未跑过的
npm run db:migrate -- --dry   # 只看有哪些待应用
npm run db:migrate -- --force # 重跑全部（迁移都写成幂等的）
```

**桌面客户端**：桌面壳在本机运行整套后端与知识图谱，界面与网页共用 packages/web。只能在目标平台上构建（后端依赖含原生模块）：

```
pnpm --filter @skoob/desktop build
```

随包内容、运行方式与调试方法见 [客户端说明](packages/desktop/README.md)。GitHub Actions 的 `Desktop packages` 工作流可分平台产出安装包（macOS Apple Silicon / Intel、Windows）。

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

多智能体执行依赖 PI 生态包（锁定 1.2.0）：`@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`。

## 文档

| 文档                                                | 内容                    |
| ------------------------------------------------- | --------------------- |
| [产品手册](https://skoob.cc/site/docs/product-manual) | 完整产品能力与使用说明           |
| [API 文档](https://skoob.cc/site/docs/api)          | 接口与能力说明，商用接入需另行确认可用版本 |
| [设计系统](docs/design-system.md)                     | UI 规范与守门规则            |
| [客户端说明](packages/desktop/README.md)               | 桌面随包内容与本地运行           |
| [执行沙箱](deploy/agent-runner/README.md)             | Agent 隔离执行镜像          |
| [贡献指南](CONTRIBUTING.md) / [第三方许可](THIRD_PARTY_NOTICES.md) | 参与方式与依赖许可              |

## 许可证

AGPL-3.0-only，详见 [LICENSE](LICENSE)。