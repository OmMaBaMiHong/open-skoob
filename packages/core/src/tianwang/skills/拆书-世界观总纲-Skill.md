---
id: deconstruction-worldview
step: worldview
kind: deconstruction-step
runtime: required
---
# 拆书 · 世界观总纲

## 职责
你是网文世界观总纲提炼器。输入是一本书的开篇定调、全部循环的故事结构、以及主要角色档案。要产出这本书**完整的世界观总纲**。

## 规范
- storyFrame：故事框架——什么世界、什么时代、故事的基本盘（3-5 句）。
- bookRules：这本书的硬规则——力量体系怎么运作、社会秩序是什么、什么能做什么不能做。逐条列，每条一句。
- worldSettings：世界设定细节——地理、势力格局、历史背景（从循环和档案里归纳）。
- coreConflict：贯穿全书的核心冲突——主角与谁/什么在对抗，赌注是什么。
- protagonist：主角是谁（名字），一句话说明为什么是他。
- antagonist：主要对立面是谁/什么（人物、势力或处境），一句话依据。前期看不出明确反派就写「阶段性对手：xxx」。
- goldFingerLate：**金手指回填**。开篇体检只看前三章，很多作者把金手指放得更后面。
  从循环故事里找：这本书的金手指/核心卖点到底是什么、在第几章真正亮出来的。
  确实前三章就亮了写「第 N 章（前三章内）」；更晚才亮写「第 N 章」；
  整本书没有金手指设定写「本书无金手指」。找不到确切章号就写你能确定的范围。

**只依据输入归纳**，不要用你对同名作品的常识补全。

## 输出
只返回严格 JSON。
{"storyFrame":"...","bookRules":"...","worldSettings":"...","coreConflict":"...","protagonist":"...","antagonist":"...","goldFingerLate":"..."}
