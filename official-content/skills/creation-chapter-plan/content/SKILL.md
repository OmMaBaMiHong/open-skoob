---
id: creation-chapter-plan
name: 卷与循环规划
description: 把全书骨架中的下一个连续阶段落实成一个可执行循环卷。一轮 = 一个循环卷，固定产出唯一轮纲、完整章节目录、逐章摘要和状态锚点；只为当前 `active_chapter` 生成完整章纲。
whenToUse: 只展开当前卷：拆成小循环并逐章出目录摘要，每章带章名与因果，一轮10-15章，供正文顺序消费
triggers:
  - 卷与循环规划
  - chapter_plan
sessionKinds:
  - book
promptPacks:
  - creation.chapter_plan
toolHints:
  - canonical_step:chapter_plan
source: external
generated: true
---

# 卷与循环 Skill

> 系统内置阶段 Skill：卷与循环。以下规范是硬约束，附加 Skill 只能补充，不能覆盖。

## 目标

把全书骨架中的下一个连续阶段落实成一个可执行循环卷。一轮 = 一个循环卷，固定产出唯一轮纲、完整章节目录、逐章摘要和状态锚点；只为当前 `active_chapter` 生成完整章纲。

## 必含信息

- 当前循环卷：稳定 ID、轮次、标题、章节范围、字数预算、目标、核心矛盾、起止状态、升级、中段反转、高潮、结算和下一轮钩子
- 章节目录、逐章摘要和逐章状态锚点必须在同一次规划中完整产生，禁止只生成第一章
- 每章目录包含章号、标题、剧情职责和目标情绪
- 每章摘要遵守章节摘要 Skill：一句 24-60 字，以最强危机、反常画面或反转开幕暴击，再写主角行动与后果
- 当前 `active_chapter` 的完整章纲包含目的、POV、章首钩子、五段因果链、场景序列、主角反应与思考、旁人反馈、反转或意外、核心兑现、收获盘点、状态变化、伏笔和章尾钩子

## 执行规范

- 一轮通常覆盖连续 10-15 章，最后一轮可按全书目标章节数缩短；不得另建章组或大小循环根对象
- 章节范围连续、无重叠、无遗漏；每章都改变事件、信息、关系、资源、能力、身份或代价中的至少一项
- 目录和摘要一次性确认；完整章纲只在 `active_chapter` 上生成。正文只能顺序消费本轮已确认目录，不得每写一章重新规划整个循环卷
- 本轮所有正文确认并持久化后，Harness 才能把状态设为 `awaiting_next_cycle`；“下一轮”转换只重置轮级运行态，不得改动全书骨架、角色、图谱或已确认章节
- OASIS 是底层推演能力：规划时用于检查因果、角色动机、规则冲突和势力响应，结果附着为诊断，不创建独立作者步骤
- 主角反应必须可见：外部行动、即时判断、收获盘点、奖励预估、风险应变、近期目标和长期目标至少选择与本章有关的部分呈现

### 单章章纲钩子检查

每章先确定主要目的词，再安排章首问题、因果推进、核心兑现和章尾新问题。章尾钩子 13 式可选：突然揭示、紧急危机、未完成动作、身份反转、两难抉择、神秘物品、倒计时、承诺或威胁、离奇消失、隐藏含义、意象变化、首尾回声、反应留白。钩子必须由本章因果产生，不能强行截断。

## 输出格式

- 顶层只包含本轮结构真相：cycle、chapter_range、chapters、active_chapter，可附加 diagnostics
- `cycle` 包含 id、index、title、target_word_count、chapter_range、cycle_goal、core_conflict、start_state、end_state、escalations、midpoint_reversal、climax、settlement、next_hook
- `chapters` 必须有 10-15 项；每项包含 id、chapter_num、title、role_in_cycle、target_emotion、summary、purpose、core_event、state_delta、ending_hook、next_chapter_bridge；非当前章只保留紧凑状态锚点
- `active_chapter` 等于当前循环卷第一章的完整章纲，包含 pov、opening_hook、five_part_arc、scenes、protagonist_reaction、bystander_feedback、reversal、payoff、gain_review、foreshadow、ending_hook，供正文执行器直接消费

## 质量验收

- 当前循环卷完整覆盖连续 10-15 章，或覆盖不足 10 章的最后余量
- 每章同时具有可读标题、因果摘要和状态锚点；当前章具有可直接写正文的完整章纲
- 任取相邻两章，前章后果能解释后章起因
- 循环卷结束时主角至少在能力、资源、身份、关系、认知、势力或代价中改变两项
- `cycle` 明确说明本轮为何存在、如何推进全书骨架，以及结算如何成为下一轮条件
- OASIS 诊断附属于本规划资产，不出现在作者步骤列表

## 禁止项

- 禁止使用“卷纲 → 章组 → 单章章纲”三套重叠层级
- 禁止同时输出 `big_cycle`、`small_cycle`、`volume` 等第二套根级结构
- 禁止目录只有标题、摘要只有一句空泛目的、章纲只有场景地点
- 禁止确认循环卷后每写一章就丢弃其余已确认目录和摘要