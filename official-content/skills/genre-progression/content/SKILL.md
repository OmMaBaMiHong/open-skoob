---
id: "genre-progression"
name: "升级流"
description: 阶位攀升 · 每一阶都得挣来：训练、顿悟与牺牲换来可见进阶，突破同时带来新力量、新敌人与内心挣扎
whenToUse: 每一阶都得挣来：训练、顿悟与牺牲换来可见进阶，突破同时带来新力量、新敌人与内心挣扎
triggers: ["升级流"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 升级流 流派设定

---
name: 升级流
id: progression
category: cultivation
language: en
chapterTypes: ["Training", "Breakthrough", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: true
eraResearch: false
pacingRule: "Tier advancement every 2-4 chapters early, every 8-15 mid-story, every 20+ late-story. Each tier must feel fundamentally different."
satisfactionTypes: ["Tier Breakthrough", "Technique Mastery", "Rival Surpassed", "Mentor Transcended", "Power Combination Discovered", "Impossible Challenge Overcome"]
auditDimensions: [1,2,3,4,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Power loss without extraordinary justification — progress loss drives readers away faster than anything
- Instant power-ups from found items or bloodline awakenings without buildup
- Training montages only — readers want detailed training scenes showing struggle and epiphany
- Arbitrary advancement blocks that feel like artificial gates rather than organic difficulty
- Tier progression that contradicts established power hierarchy
- Characters at different tiers competing directly without explanation

## Power System Rules

- Progress must be quantifiable — even without explicit numbers, use measurable tiers (Stage 3 cultivator, Master swordsman)
- Clear power tiers with meaningful differences between each (Color, Metal, Letter, or custom)
- Each tier should represent meaningful power difference — not just cosmetic upgrades
- Earned growth only — power gains connect to effort, sacrifice, or problem-solving
- Book-to-book comparison: Book 3 MC decisively defeats Book 1 version
- Mix training montages (covering weeks) with 1-2 detailed breakthrough scenes per tier
- Physical transformations can signal tier transitions: eye color, aura, physical presence

## Pacing Guidance

- Chapter structure: Training/learning -> Application/testing -> Breakthrough trigger -> Advancement or cliffhanger
- Maintain tension as MC grows: introduce enemies/challenges that scale differently or present new threat types
- Internal struggle must escalate with power — new power unlocks pride, responsibility, temptation, enemies
- Strongest threats need not be physical: political, magical, spiritual, temporal
- Early: MC is underdog among peers. Mid: MC formidable but others advance too. Late: MC among strongest but faces tier-transcending threats
- Rivalry with a peer who also progresses keeps tension alive across the full arc

## 原始流派参数

```yaml
id: progression
name: 升级流
category: cultivation
badge: Tier Progression
summary: Every tier must feel earned. Training, epiphany, and sacrifice drive visible advancement; each breakthrough brings new power, new enemies, and new inner struggle.
perspective: third_person_limited
pacing: escalating
emotionCurve: struggle to epiphany to renewed challenge
innerRatio: 0.25
styleProfile:
  languageStyle: modern_plain
  rhetoricPreference:
    - contrast
    - foreshadowing
    - parallelism
  sentenceLength: mixed
  dialogueStyle: natural
  descriptionDensity: moderate
  actionDetailLevel: detailed
openingPattern:
  - Introduce the power hierarchy and the MC as an underdog among peers
  - Show a training or application scene that reveals the system's rules
  - Make the first breakthrough connect to effort, sacrifice, or problem-solving
chapterRecipe:
  - Training or learning
  - Application and testing
  - Breakthrough trigger
  - Advancement or cliffhanger
  - New obstacles scaling with the new power
satisfactionPoints:
  - Tier Breakthrough
  - Technique Mastery
  - Rival Surpassed
  - Mentor Transcended
  - Power Combination Discovered
  - Impossible Challenge Overcome
antiPatterns:
  - Power loss without extraordinary justification
  - Instant power-ups from found items or bloodline awakenings
  - Training montages only, without struggle or epiphany
  - Arbitrary advancement blocks that feel like artificial gates
  - Tier progression that contradicts established power hierarchy
  - Characters at different tiers competing directly without explanation
chapterDirectives:
  - "Make progress quantifiable with measurable tiers"
  - "Give each tier a meaningful, not cosmetic, power difference"
  - "Connect every power gain to effort, sacrifice, or problem-solving"
  - "Mix training montages with 1-2 detailed breakthrough scenes per tier"
  - "Escalate inner struggle with power — pride, responsibility, temptation"
  - "Keep a progressing rival to sustain tension across the full arc"
contractPatch:
  hook: Every breakthrough must open a new problem or challenge
  pacing: Training → testing → breakthrough → new tier
  memoryFocus:
    - current tier
    - abilities and techniques
    - rivals and mentors
    - resources and costs
    - unresolved bottlenecks
mixableWith:
  - cultivation
  - classic-xianxia
  - xuanhuan
  - litrpg
representativeWorks:
  - title: Unsouled (Cradle)
    author: Will Wight
    year: "2016"
  - title: Mother of Learning
    author: nobody103
    year: ""
  - title: He Who Fights with Monsters
    author: Shirtaloon
    year: ""
tagParams:
  - third-person limited
  - escalating
  - modern plain
  - 25%
```

## 世界基础设定

### 力量体系
- **境界/等级完整谱系**（以通用“阶位/等级”为骨架，可自定义命名，如“青铜/白银/黄金”或“一阶/二阶/三阶”）：
  1. **入门/学徒级（Tier 1-2）**：掌握基础能量感知与粗糙运用，体能/精神初获强化，能击败普通野兽或数名凡人。
  2. **熟练/正式级（Tier 3-4）**：能量外放形成护体或攻击增幅，可单挑小型军队或低级魔物，开始形成个人战斗风格。
  3. **精英/专家级（Tier 5-6）**：掌握领域雏形或高阶技巧（如元素操控、精神干扰），可影响局部战场，寿命/体质显著延长。
  4. **大师/英雄级（Tier 7-8）**：领域成型，可短暂改变环境规则，能对抗军队或中型灾害，拥有追随者与领地。
  5. **宗师/传奇级（Tier 9-10）**：初步触及法则，可扭曲物理规律，寿命以百年计，一人可镇一国。
  6. **半神/神话级（Tier 11-12）**：法则具象化，可创造小型异空间，影响大陆级事件，凡俗武器几乎无效。
  7. **神祇/超越级（Tier 13+）**：掌握世界底层代码，可修改规则、创造生命，跨维度存在，通常为故事终点或隐藏天花板。
- **常见变体**：
  - **AB类（职业转职流）**：以职业等级（如战士Lv.1-99→转职→剑圣Lv.1-99）代替通用阶位，每转职一次获得质变。
  - **CD类（颜色/元素流）**：以颜色（灰→白→绿→蓝→紫→橙→红→金）或元素亲和度（火苗→火种→火焰→火域→火神）划分阶段，视觉化强。
- **晋升方式**：
  - 突破条件：积累能量/经验→触发瓶颈（需战斗感悟、心境圆满、特殊资源或生死历练）→突破仪式（吸收天材地宝、渡劫、契约高维存在）。
  - 代价：每次突破需消耗大量资源（灵石/魂晶/信仰）；失败可能重伤、降阶或留下心魔；高位阶突破需献祭/承担因果。

### 武器与法宝
- **品阶完整谱系**（从低到高）：
  1. **凡器（Tier 0）**：普通金属/木质，无能量传导。
  2. **精良/附魔级（Tier 1-2）**：基础能量传导，轻微增幅（锋利/坚固）。
  3. **灵器/魔导级（Tier 3-4）**：自带技能或属性，需认主，可成长。
  4. **宝器/圣物级（Tier 5-6）**：拥有器灵或自我意识，可自主战斗，影响区域环境。
  5. **仙器/神器级（Tier 7-8）**：蕴含法则碎片，可改变局部规则，持有者战力翻倍。
  6. **超神器/本源级（Tier 9+）**：世界本源碎片所化，可重塑地形、封印神明，通常为剧情核心。
- **常见类别**：
  - **攻击类**：斩魂刃（灵魂伤害）、碎星锤（物理破甲）。
  - **防御类**：不灭盾（自动格挡）、虚空斗篷（空间闪避）。
  - **辅助类**：时之沙漏（局部时间加速）、命运骰子（概率操控）。
  - **空间类**：储物戒指、传送门卷轴、界域牢笼。
  - **契约类**：召唤书（绑定魔宠）、灵魂锁链（主仆契约）。
- **变体**：
  - 科技流：武器以“机甲/外骨骼/能量炮”分级（Mark I-VII），法宝替换为“纳米装备/量子芯片”。
  - 封印物流：以危险程度编号（S级~E级），每件有代价（如“嗜血剑需饮主人血”）。

### 功法与术法
- **体系分类**：
  - **心法/冥想功**：能量循环、精神修炼（如《星辰炼神诀》）。
  - **战斗术法**：攻击/防御/身法技能（如《裂空斩》《影遁步》）。
  - **秘术/禁术**：高代价或禁忌技能（如《燃魂术》燃烧寿命）。
  - **阵法/结界**：群体增益或困敌（如“九曲黄河阵”）。
  - **辅助技艺**：炼丹、炼器、驯兽、符箓、占卜。
  - **科技/异能体系**：基因改造、黑客入侵、念动力、时间回溯（按流派替换）。
- **传承方式**：
  - 宗门藏经阁（需贡献兑换）、师徒口传（含心法烙印）、血脉传承（觉醒记忆）、系统灌输（任务奖励）、实验室（基因注射/神经植入）、遗迹继承（古神遗泽）。
- **典型功法**：
  - 心法：《混元一气功》——稳扎稳打，后期爆发强。
  - 攻击术法：《九霄雷法》——范围大但耗能高。
  - 身法：《踏雪无痕》——短距离瞬移，适合刺客流。
  - 阵法：《四方困龙阵》——需四人配合。

### 血脉与体质
- **血脉等级完整谱系**（从低到高）：
  1. **凡血**：无特殊能力，修炼速度普通。
  2. **灵血**：能量亲和度+10%，可感知元素（觉醒条件：幼年接触高浓度能量）。
  3. **王血**：天生领域雏形，威压震慑低阶（觉醒条件：家族传承+生死刺激）。
  4. **皇血**：法则亲和，修炼速度翻倍，可短暂进入暴走状态（觉醒条件：血脉纯度≥70%+契约高阶存在）。
  5. **神血**：肉身成圣，免疫低阶术法，可操控局部规则（觉醒条件：吞噬神性物质或弑神）。
  6. **混沌血**：可吸收一切能量，无视属性克制（觉醒条件：世界本源认可，极罕见）。
- **特殊体质**（至少5种，可扩展）：
  - **纯阳体**：火系术法威力+200%，但阴寒环境削弱。
  - **虚空体**：天生空间亲和，可瞬移、储物，但肉身脆弱。
  - **不灭体**：断肢重生，寿命×5，但修炼速度减半。
  - **通灵体**：可沟通亡魂/异界生物，易被邪祟盯上。
  - **千面体**：可模仿他人气息/技能，但每次模仿消耗记忆。
  - **无垢体**：免疫毒/诅咒，但无法修炼黑暗系功法。
- **变体**：
  - 无血脉流派（如纯科技流）：以“基因突变/机械改造”代替，等级为“改造度/义体兼容率”。

### 组织与称谓
- **势力类型**：宗门、世家、帝国/王国、教派、佣兵公会、商会、刺客组织、学院、地下黑市、异族部落。
- **称谓体系**：
  - **宗门**：掌门→太上长老→长老→真传弟子→内门弟子→外门弟子→杂役。
  - **世家**：家主→族老→嫡系（长子/次子）→旁系→供奉→家臣。
  - **帝国**：皇帝→太子/亲王→大臣（丞相/将军）→地方总督→城主→平民。
  - **教派**：教皇→红衣主教→主教→圣骑士→牧师→信徒。
  - **佣兵公会**：会长→副会长→S级佣兵→A级→B级→C级→新人。
  - **学院**：院长→系主任→教授→讲师→首席生→普通生→旁听生。
- **变体**：
  - 现代流：公司→CEO/董事/部门总监/主管/员工；组织→“基金会”用“主管/特工/研究员”称谓。
  - 异界流：部落→酋长/萨满/勇士/平民；虚空议会→议员/观察者/执行者。

### 人文环境
- **社会结构**：分层金字塔——顶层为高阶强者/统治者（掌握资源与法则），中层为职业者/贵族（维持秩序），底层为凡人（提供信仰/劳动力）。生存法则：实力至上，但智慧、人脉、运气同样关键。货币体系：通用金币/灵石/贡献点（按势力不同可替换）。
- **地理与场景**：
  - **试炼之塔**：每层有守护者，通关得奖励（测试实力）。
  - **废弃遗迹**：藏有古功法或神器，但充满陷阱与怪物。
  - **能量节点**：灵气/魔力浓郁之地，适合修炼或建城。
  - **边境战场**：与异族/魔物的战争前线，刷功勋点。
  - **黑市**：交易禁物、情报、奴隶，无法律约束。
- **文化与氛围**：崇尚个人奋斗与突破，但强调“代价”与“责任”；禁忌：不可窥探高阶者领域、不可触犯世界法则（如时间逆转）。时代背景：通常处于“黄金时代末期”或“大灾变后复兴期”。

### 变体与扩展
- **AB类（游戏化流）**：世界有系统面板，等级/技能/任务明确，死亡可复活但掉经验。
- **CD类（玄幻修仙流）**：以“练气→筑基→金丹→元婴→化神→炼虚→合体→大乘→渡劫”为骨架，强调心境与天劫。
- **EF类（都市异能流）**：现代背景，异能觉醒按“F~S级”划分，组织为“超管部/异能者协会”。
- **允许新增**：作者可自定义“血脉融合”“多职业组合”“隐藏阶位”等；拆书时若发现新设定（如“灵魂绑定武器”），挂入对应分节。

### 智能体派生提示
- 本流派生成智能体时：称谓/境界/物品体系严格参考上述设定，禁止套用其他流派（如“斗气/魔法”）。
- 组织类实体按「组织与称谓」的称谓派生架构成员（如“宗门”自动生成掌门→长老→弟子）。
- 功法类按「力量体系」的境界派生阶段（如“心法”分入门/小成/大成/圆满）。
- 物品类按「武器与法宝」的品阶派生型号（如“灵器”可生成“烈焰剑·初阶”）。
- 血脉类按「血脉与体质」的等级派生觉醒剧情（如“王血”需家族试炼触发）。
