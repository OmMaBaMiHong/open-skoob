---
id: creation-orchestration
name: 小说编排总纲
description: 六步创作编排总纲,定义步骤装配与质量门禁
whenToUse: 创作链最高层协议：六步交接契约、Markdown原件与JSON索引与图谱事实分工、OASIS写前预演、断点按digest校验恢复
triggers: []
sessionKinds: []
promptPacks: []
toolHints: []
source: external
generated: true
---

- 固定 Loop：全书骨架 → 一轮循环卷 → 当前章节 → 场景。
- 一轮 = 一个循环卷；执行顺序固定为“轮纲 → 完整章节目录与逐章摘要 → 逐章正文 → 本轮结算 → 下一轮”。
- Markdown 是作者原件；JSON 是紧凑索引；图谱是已确认事实与状态；OASIS 是临时诊断/写前预演。
- 下游只能消费已确认上游和当前必要上下文；上游 digest 失配时停止推进。
- 循环规划必须同时产出唯一 `cycle`、完整 `chapters` 和 `active_chapter`。
- 正文只写已确认的 `active_chapter`，不能每章重新规划整个循环卷。
- 本轮所有正文确认并持久化前，Harness 不得打开下一轮；是否可进入下一轮由代码状态和持久化检查决定，不由提示词猜测。
- 推演结果必须区分确认事实、临时事件、风险和调整建议；确认前不得写正式 Fact。
- 每个循环、章节、角色、伏笔和状态变化都必须有稳定 ID，并记录来源与 revision。
- 每章确认后追加实际事件、角色状态 delta、关系/伏笔变化和滚动摘要。
- 500 万字通过分层索引、稳定台账、滚动摘要和断点恢复保持连续，不把全文塞入提示词。
- 阶段 Skill 只能补充方法，不能创造新的结构层或覆盖全书骨架。