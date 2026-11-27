---
id: "genre-cultivation"
name: "西式修仙"
description: 西式苦修 · 苦修挣升阶：训练与实战喂养分段突破，每阶蜕变都付劳动与牺牲，长平台期配高潮突破
whenToUse: 苦修挣升阶：训练与实战喂养分段突破，每阶蜕变都付劳动与牺牲，长平台期配高潮突破
triggers: ["西式修仙"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 西式修仙 流派设定

---
name: 西式修仙
id: cultivation
category: cultivation
language: en
chapterTypes: ["Training", "Breakthrough", "Combat", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: true
eraResearch: false
pacingRule: "Training/meditation alternates with application/combat. Breakthrough every 5-10 chapters early, every 15-25 late. Each stage must feel earned through discipline."
satisfactionTypes: ["Stage Breakthrough", "Technique Mastery", "Tribulation Survived", "Martial Victory", "Philosophical Insight", "Core Formation"]
auditDimensions: [1,2,3,4,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Cultivation that feels instant or effortless — it must read like genuine labor
- Breakthrough scenes treated as throwaway moments — each tier transition deserves a full dramatic scene
- Ignoring philosophical/spiritual depth — meditation and inner balance matter as much as combat power
- Adopting full Chinese cultural trappings without adaptation — this is Western cultivation, use accessible naming (Copper/Iron/Jade/Gold, not Qi Condensation/Core Formation unless earned)
- Power gains disconnected from training, sacrifice, or problem-solving
- Cultivation stages with no meaningful difference in capability between them

## Cultivation Rules

- Typical Western cultivation stages: Qi Foundation / Energy Gathering -> Core Formation -> Immortal Ascension -> Tribulation / Transcendence (or custom equivalents)
- Each stage represents meaningful power transformation — characters at different stages should not compete directly without explanation
- Cultivation must feel like work: meditation scenes with five-sense description, not abstract philosophy lectures
- Breakthrough scenes show struggle, transformation, and cost — not instant "ding" level-ups
- Martial integration: cultivation combines with physical combat training, not just sitting and meditating
- Philosophical elements add depth but must emerge through experience, not exposition
- Spiritual attribute development: sensitivity to energy, intuition, capacity increases are valid non-numerical progression markers

## Pacing Guidance

- Mix detailed training scenes (showing struggle, failure, epiphanies) with montages covering longer periods
- 1-2 detailed breakthrough scenes per cultivation stage — these are the genre's peak moments
- Combat tests what was learned in training — progression and action feed each other
- Internal struggle escalates with power: pride, responsibility, temptation, and enemies grow alongside cultivation
- Sect/academy politics and mentorship relationships provide non-combat tension
- Early: frequent small gains. Mid: longer plateaus with harder breakthroughs. Late: rare, climactic stage transitions
- The journey of cultivation is the story — readers came for the grind, not just the destination

## 原始流派参数

```yaml
id: cultivation
name: 西式修仙
category: cultivation
badge: Western Cultivation
summary: "Grounded ascension through discipline — meditation and combat training feed staged breakthroughs, each tier a dramatic transformation earned through labor, sacrifice and philosophical growth."
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: long plateaus broken by climactic breakthroughs
innerRatio: 0.35
styleProfile:
  languageStyle: measured
  rhetoricPreference:
    - sensory_detail
    - metaphor
    - foreshadowing
  sentenceLength: varied
  dialogueStyle: formal
  descriptionDensity: rich
  actionDetailLevel: detailed
openingPattern:
  - Begin with the first five-sense contact with energy, not abstract philosophy
  - Show cultivation as genuine labor — meditation, failure and small epiphanies
  - Use accessible Western naming — Copper, Iron, Jade, Gold — never Qi Condensation
chapterRecipe:
  - Training
  - Breakthrough
  - Combat
  - Setup
  - Transition
  - Payoff
satisfactionPoints:
  - Stage Breakthrough
  - Technique Mastery
  - Tribulation Survived
  - Martial Victory
  - Philosophical Insight
  - Core Formation
antiPatterns:
  - Cultivation that feels instant or effortless — it must read like genuine labor
  - Breakthrough scenes treated as throwaway moments — each tier transition deserves a full scene
  - Ignoring philosophical/spiritual depth — meditation and inner balance matter as much as power
  - Adopting full Chinese cultural trappings without adaptation
  - Power gains disconnected from training, sacrifice, or problem-solving
  - Cultivation stages with no meaningful difference in capability
chapterDirectives:
  - "Mix detailed training scenes with montages covering longer periods"
  - "Give each cultivation stage 1-2 detailed breakthrough scenes — the genre's peak moments"
  - "Let combat test what training taught, so progression and action feed each other"
  - "Escalate internal struggle with power: pride, responsibility, temptation"
  - "Use sect/academy politics and mentorship for non-combat tension"
contractPatch:
  hook: Breakthroughs must be earned through discipline and shown as full dramatic scenes
  pacing: Training alternates with application; breakthroughs every 5-10 chapters early, 15-25 late
  memoryFocus:
    - current cultivation stage
    - techniques mastered
    - spiritual capacity
    - sect relations
    - pending tribulation
mixableWith:
  - xianxia
  - xuanhuan
  - progression
  - wuxia-martial
representativeWorks:
  - title: Unsouled
    author: Will Wight
    year: "2016"
  - title: A Thousand Li
    author: Tao Wong
    year: "2018"
  - title: Beware of Chicken
    author: Casualfarmer
    year: "2021"
tagParams:
  - third-person limited
  - wave pacing
  - measured
  - "35%"
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系（从低到高）：
  - **Awakening（觉醒）**：初次感知到能量流，身体开始适应能量渗透，感知力初步打开。
  - **Foundation（奠基）**：建立稳定的能量核心雏形，体质强化，能施展基础能量外放。
  - **Core Formation（凝核）**：凝聚实体能量核心，能量质变，具备领域雏形，寿命延长。
  - **Soul Refinement（淬魂）**：核心与灵魂融合，意识可离体，精神力具象化，操控能量精细度大增。
  - **Ascension（飞升）**：核心蜕变为神性种子，肉身半能量化，可短暂凌空，开始触碰法则。
  - **Tribulation（渡劫）**：经历天劫/法则考验，每次渡劫失败轻则跌落、重则道消，成功后获得法则碎片。
  - **Transcendence（超脱）**：法则融合完毕，肉身可重塑，能量无限循环，接近不朽。
- 常见变体（AB 类/CD 类）：
  - **元素谱系**：Ignition（点燃）→ Flow（流转）→ Storm（风暴）→ Inferno（炼狱）→ Sun（烈阳），按元素亲和度划分。
  - **血脉谱系**：Mortal Blood → Tainted Blood → Awakened Blood → Royal Blood → Divine Blood，按血脉纯度与传承划分。
  - **科技异能谱系**：Dormant → Latent → Active → Master → Overlord，按脑域开发度与异能强度划分。
- 晋升方式：突破需满足「能量积累 + 心境契合 + 身体承受力」三重条件；通常伴随一次「考验事件」（如极端环境历练、心魔幻境、生死战斗）；突破时消耗大量能量资源（灵石/能量晶/天材地宝），失败轻则重伤、重则核心碎裂；每次突破后需稳固期，否则境界回落。

### 武器与法宝
- 品阶完整谱系（从低到高）：
  - **Common（凡品）**：普通金属/木质武器，无能量传导性。
  - **Attuned（共鸣）**：可传导能量，轻微增幅，需使用者主动灌注。
  - **Empowered（赋能）**：内置微型能量回路，自动增幅 10-30%，有耐久损耗。
  - **Resonant（谐振）**：与持有者核心共振，可随持有者成长微调，具备 1-2 个附魔槽位。
  - **Mythic（神话）**：蕴含法则碎片，可释放领域技/法则技，有自主意识雏形，认主绑定。
  - **Primordial（原初）**：创世遗物，可改写局部法则，持有者需承受巨大精神负担，全流派仅存数件。
- 常见类别（按用途全列）：
  - **攻击类**：如「黎明之刃」（能量刃，可切换斩击/突刺模式）、「碎星锤」（重击破防，附带震荡波）。
  - **防御类**：如「壁障披风」（自动生成能量护盾）、「不动明王盾」（吸收伤害转化为反击）。
  - **辅助类**：如「冥想环」（加速能量恢复）、「感知透镜」（增强灵觉范围）。
  - **空间类**：如「折叠袋」（内藏空间，容量随品阶提升）、「传送锚」（定点传送，需充能）。
  - **契约类**：如「魂契卷轴」（绑定召唤物/伙伴）、「誓约之戒」（双方共享能量池）。
- 变体：科技流派用「装备槽位 + 芯片模块」替代法宝；血脉流派用「本命武器」（随血脉觉醒而生成）替代外置法宝。

### 功法与术法
- 体系分类（按类型全列）：
  - **心法（Meditation Core）**：能量循环路径与积累效率，决定修炼速度与上限。
  - **术法（Combat Arts）**：能量外放技巧，如「裂空斩」「星陨术」。
  - **秘术（Secret Arts）**：特殊用途，如「生命嫁接」（转移伤势）、「记忆编织」（篡改记忆）。
  - **身法（Movement Arts）**：如「影步」「风驰」，提升机动性。
  - **阵法（Formation Arts）**：能量回路布置，如「聚灵阵」「封魔囚笼」。
  - **炼金/锻造（Alchemy/Forging）**：炼制丹药/装备，如「凝神丹」「淬火秘法」。
- 传承方式（全列）：
  - **学院/公会授课**：系统化教学，适合大众，但核心秘法需贡献换取。
  - **师徒口传**：一对一指导，含心法口诀与经验心得，传承完整但效率低。
  - **古籍/遗迹传承**：从古代遗迹或古书中自学，风险高但可能获得失传秘法。
  - **血脉传承**：觉醒时自动获得部分知识，无需学习，但受血脉限制。
  - **系统灌输**：通过外部装置（如神经链接）直接写入，快速但易有副作用。
- 典型功法（每类 1-2 个示例）：
  - 心法：「永夜冥想法」（暗属性，高积累但需定期渡心魔）、「晨星呼吸法」（光属性，平衡型）。
  - 术法：「雷霆贯手」（近战电击）、「寒霜新星」（范围冻结）。
  - 秘术：「命轮逆转」（短时间回溯自身状态）、「灵魂契约」（强制绑定低阶生物）。
  - 身法：「幻影步」（残影迷惑）、「裂空闪」（短距瞬移）。
  - 阵法：「四象守护阵」（攻防一体）、「能量虹吸阵」（抽取环境能量）。

### 血脉与体质
- 血脉等级完整谱系（从低到高）：
  - **Mortal Blood（凡血）**：无特殊能力，修炼效率低，需靠后天努力弥补。
  - **Tainted Blood（杂血）**：微量异种血脉，偶发小幅度属性加成，不稳定。
  - **Awakened Blood（觉醒血）**：主血脉觉醒，获得固定属性加成（如火焰亲和、力量增幅），可传承给后代。
  - **Royal Blood（王血）**：血脉浓度极高，自带威压，可压制低阶血脉，觉醒时伴随异象。
  - **Divine Blood（神血）**：传说级血脉，可触碰法则，觉醒需天时地利人和，全流派仅寥寥数人。
- 特殊体质（至少 5 种）：
  - **空灵体（Void-touched）**：能量亲和度极高，修炼效率翻倍，但易被能量反噬。
  - **金刚体（Adamant Frame）**：肉身强度远超同阶，抗打击能力极强，但能量外放效率低。
  - **双核体（Twin Core）**：可凝聚双核心，能量储备双倍，但突破难度翻倍。
  - **元素失衡体（Elemental Imbalance）**：单一元素亲和度极高，其他元素几乎绝缘，需专精路线。
  - **时间滞留体（Time-stilled）**：修炼时时间感知减慢，可长时间冥想而外界只过片刻，但消耗寿命。
  - **可扩展**：作者可自定义体质，如「吞噬体」「镜像体」「因果体」等，挂入本分节。
- 变体：科技流派以「基因改造/植入体」替代血脉；无血脉设定流派以「天赋技能树」为主，替代体系为「技能点分配 + 职业进阶」。

### 组织与称谓
- 势力类型（全列）：
  - **学院/公会（Academy/Guild）**：培养与认证体系，发布任务，管理资源。
  - **宗门/教派（Order/Sect）**：传承核心功法，有严格等级与戒律。
  - **世家/家族（House/Clan）**：血脉传承，资源垄断，内部联姻与斗争。
  - **国家/王庭（Kingdom/Court）**：行政与军事力量，控制领地与税收。
  - **商会（Trade Consortium）**：资源流通，情报网络，金钱至上。
  - **秘密结社（Secret Society）**：隐藏势力，图谋远古秘宝或颠覆秩序。
  - **探索者协会（Explorer's League）**：专门探索遗迹、收集古籍与秘法。
- 称谓体系（每种组织类型全列）：
  - **学院/公会**：Headmaster（校长）/ Guildmaster（会长）→ Dean（系主任）/ Councilor（理事）→ Professor（教授）/ Senior Member（资深成员）→ Instructor（讲师）/ Full Member（正式成员）→ Apprentice（学徒）。
  - **宗门/教派**：Grandmaster（大宗师）/ Pontiff（教皇）→ Elder（长老）/ Paladin（圣骑士）→ Disciple（真传弟子）/ Acolyte（核心信徒）→ Initiate（内门弟子）/ Devotee（普通信徒）→ Novice（外门弟子/见习者）。
  - **世家/家族**：Patriarch（家主）/ Matriarch（女家主）→ Heir（继承人）/ Elder（族老）→ Scion（嫡系子弟）→ Kin（旁系子弟）→ Servant（家臣）。
  - **国家/王庭**：Monarch（君主）→ Crown Prince（王储）/ Chancellor（宰相）→ Duke（公爵）/ General（将军）→ Baron（男爵）/ Captain（队长）→ Knight（骑士）/ Soldier（士兵）。
  - **商会**：Magnate（大亨）/ Director（董事）→ Manager（经理）/ Factor（代理人）→ Merchant（商人）→ Clerk（职员）→ Courier（信使）。
  - **秘密结社**：Archon（执政官）/ Shadow Lord（影主）→ Hand（执手）/ Vizier（谋士）→ Agent（特工）→ Operative（行动员）→ Recruit（新血）。
  - **探索者协会**：Pathfinder（探路者）→ Surveyor（测绘师）→ Excavator（发掘者）→ Archivist（档案员）→ Guide（向导）。
- 变体：现代背景用「公司 + 部门 + 职级」（CEO → VP → Director → Manager → Associate）；末日背景用「据点 + 军衔」（Commander → Lieutenant → Sergeant → Private）。

### 人文环境
- 社会结构：阶层分明但不僵化——顶层为「超脱者/大组织领袖」，中层为「凝核期以上修炼者 + 富商/贵族」，底层为「凡人 + 低阶修炼者」；势力格局呈多极化，学院/公会与宗门/教派竞争资源，国家与商会在夹缝中博弈；生存法则为「实力 + 人脉 + 资源」三要素，但高阶者不可随意屠戮凡人（有「天规」或「公约」约束）；货币体系为「金币（日常）+ 能量晶（修炼资源）+ 贡献点（组织内部）」。
- 地理与场景（至少 4 个）：
  - **浮空群岛（Sky Archipelago）**：高阶修炼者聚居地，能量浓度高，但环境严酷。
  - **深渊裂谷（The Rift）**：能量暴走区域，适合历练与采集稀有材料，但死亡率极高。
  - **古代遗迹（Ancient Ruins）**：遗留功法/法宝/秘术的宝库，常被探索者协会控制。
  - **边境要塞（Frontier Keep）**：抵御异兽/异界入侵的前线，军功晋升通道。
  - **学院都市（Academy City）**：中立区，各势力在此交易、交流、竞赛。
- 文化与氛围：价值观强调「自律即自由」——修炼如逆水行舟，不进则退；禁忌包括「窥探他人核心」「背叛师门」「屠戮凡人」；时代背景为「大探索时代」，遗迹不断被发现，新势力崛起，旧秩序松动。

### 变体与扩展
- 本流派的 AB 类/CD 类常见变体（2-3 个）：
  - **科技修仙**：能量核心改为「生物机械核心」，突破需「神经同步率」达标，功法改为「程序化修炼模块」。
  - **末日废土修仙**：能量源于「辐射风暴」，境界提升伴随变异风险，组织以「幸存者据点」为主。
  - **西幻骑士修仙**：境界改为「骑士阶位」（Squire → Knight → Paladin → Grandmaster），核心为「圣光/誓言」，突破需「誓约试炼」。
- 允许新增：作者可自定义设定，如「元素亲和体质」「异界血脉」「自定义组织称谓」等；拆书时发现的新设定（如「能量潮汐周期」「遗迹守护者」）可挂入本分节。

### 智能体派生提示
- 本流派生成智能体时：称谓/境界/物品体系参考上述设定，不要套用其他流派的「炼气/筑基」「掌门/长老」等东方修仙体系。
- 组织类实体按「组织与称谓」的称谓派生架构成员；功法类按「力量体系」的境界派生阶段；物品类按「武器与法宝」的品阶派生型号；血脉类按「血脉与体质」的等级派生血脉谱系。
