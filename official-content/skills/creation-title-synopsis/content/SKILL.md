---
id: creation-title-synopsis
name: 书名与简介
description: 一次建立书名与简介的统一点击承诺，让作者只确认一份产出。
whenToUse: 一次出书名候选与简介：书名直接兑现机制或收益反差，简介按困境、触发、收益、悬念写成钩子文案
triggers:
  - 书名与简介
  - title_synopsis
sessionKinds:
  - book
promptPacks:
  - creation.title_synopsis
toolHints:
  - canonical_step:title_synopsis
source: external
generated: true
---

# 小说书名与简介 Skill

书名和简介是同一个点击承诺，必须一次生成、一次确认。书名负责让读者点开，简介负责让读者继续读；两者必须兑现同一个核心卖点、冲突和主角选择。

## 目标

一次建立书名与简介的统一点击承诺，让作者只确认一份产出。

## 必含信息

- 5 个候选书名、每个候选的理由和核心承诺
- 推荐书名、主角、核心冲突、代价或风险和追读钩子
- 与世界观、全书主轴一致的 200-500 字简介

## 执行规范

- 书名和简介必须在同一次生成调用中完成，不能拆成两个步骤。
- 书名、简介、世界观和全书主轴必须兑现同一个核心卖点。
- 不调用 OASIS；该步骤只建立作者承诺，不做剧情推演。

## 输出格式

- 返回包含 `candidates`、`selected_title`、`synopsis` 的 JSON 对象。

```json
{
  "candidates": [{"title": "书名", "reason": "理由", "core_promise": "核心承诺"}],
  "selected_title": "推荐书名",
  "synopsis": "200-500 字简介"
}
```

## 质量验收

- 恰好生成 5 个互不重复的候选书名。
- 每个候选必须说明核心承诺和正文兑现方式。
- `selected_title` 必须来自候选列表。
- 简介必须包含主角、核心冲突、代价或风险和追读钩子。
- 书名、简介、世界观和全书主轴不能互相矛盾。