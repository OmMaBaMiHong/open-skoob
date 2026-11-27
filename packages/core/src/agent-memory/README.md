# agent-memory —— 仿真结算层（Memory Settlement）

> **定位（2026-10-05 统一组件治理 P1-4 正名）**：本目录**不是第二套记忆系统**。
> 全库记忆存储与召回唯一属于 `@skoob/memory`（packages/memory）。本目录是记忆的
> **唯一批量生产者**：每场天衍仿真结束，把轨迹提炼（digest.ts）→ 经
> `@skoob/memory/storage/agent-memory-store` 的 propose/accept API 写入证据链
> （sink.ts）→ 驱动角色演化与导演手册（director.ts）。
>
> 规矩：
> 1. 只通过 @skoob/memory 的 API 读写记忆，禁止直查 `agent_memory_*` /
>    `memory_fact` 等表；
> 2. 不在本目录新增任何存储实现或第二套检索；
> 3. 上下文压缩的唯一实现在 `@skoob/memory/context/general-context.ts`
>    （旧 writer V3 压缩管线已于 2026-10-05 退役）。
>
> `user-memory.ts` 是账号范围的来源及生产适配：登记本人输入、已完成任务和本人化身经历，
> 复用同一个 propose/accept、冻结摘要、搜索和详情读取接口；不拥有另一套表或检索。
>
> 总图见 `docs/memory-system.md`；治理清单见 `docs/plans/2026-10-05-unified-component-governance.md`。
