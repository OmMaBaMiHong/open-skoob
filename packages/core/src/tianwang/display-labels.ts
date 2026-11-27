/** Presentation metadata travels with extracted data; it is not a closed taxonomy. */
export const DECONSTRUCTION_DISPLAY_LABELS_PROMPT = `
展示名称：保留原有字段键、分类值和原文内容，同时为本次出现的分类及新增字段给出中英文名称。
在承载结果的对象中附加 displayLabels 数组，每项为 {"dimension":"setting-type","code":"DreamEcho","zh":"梦境回声","en":"Dream echo"}；同一批结果内同一分类只写一次，放在首次出现的结果项里。
常用内置设定编码 Character/Organization/Location/Artifact/Rule/Resource/Concept/Creature，以及爽点 none/small/medium/large、节奏 setup/escalation/reversal/climax/payoff/transition 已有系统翻译，不需要重复输出。
dimension 使用：设定类型 setting-type、档案类型 entity-kind、属性键 asset-field、资产类别 asset-kind、大纲类别 outline-kind、题材 genre、细分题材 subgenre、钩子 hook、节奏 rhythm、爽点 climax、关系 relationship；风格用 style:perspective/style:narrativeDistance/style:proseRhythm/style:dialogueDensity。
code 使用稳定英文编码（属性键沿用原键），zh/en 是中文/英文展示名；code、zh、en 至少一项与原有分类标签一致，用于关联，原有分类值不改写。新类别自由命名，同样附上 zh/en，不局限于示例。只翻译标签，不翻译整段证据或正文。
输出 cards/relations/conclusions 数组时，将 displayLabels 放到每个结果项里，不要改变外层 JSON 结构；单个开篇、循环、卷纲、世界观、档案对象放在对象内。汇总时沿用已有标签翻译，补充新发现的标签。
翻译信息是可选展示元数据，不新增文学内容要求。`;
