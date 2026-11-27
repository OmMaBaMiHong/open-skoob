---
id: "genre-system-apocalypse"
name: "系统末世"
description: 系统求生 · 系统降临末世：升级、占地盘、重建秩序三线推进，威胁随等级不断升级
whenToUse: 系统降临末世：升级、占地盘、重建秩序三线推进，威胁随等级不断升级
triggers: ["系统末世"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 系统末世 流派设定

---
name: 系统末世
id: system-apocalypse
category: scifi
language: en
chapterTypes: ["Survival", "Combat", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: true
powerScaling: true
eraResearch: false
pacingRule: "Early (ch 1-15): survival pressure every chapter. Mid (ch 15-50): power-up + faction politics every 3-5 chapters. Late: expansion and existential threats."
satisfactionTypes: ["Survival Against Odds", "Level Up", "Territory Claimed", "Faction Victory", "System Secret Revealed", "Societal Rebuild Milestone"]
auditDimensions: [1,2,3,4,5,6,7,8,9,10,11,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Day Zero that doesn't permanently change the world — no reverting to normal
- Early chapters without genuine survival danger — readers demand real stakes from page one
- System arrival with no in-world explanation (even a vague one)
- Ignoring real-world geography and consequences when set on Earth
- Factions that are binary good/evil — competing interests, not cartoon villainy
- MC becoming unstoppable too fast — power fantasy must be earned through survival
- Tech usage without addressing fuel, ammo, and infrastructure collapse

## World Rules

- Day Zero must establish in chapters 1-3: how a normal person reacts, first death or near-death, and that old rules are gone
- Infrastructure failure is real: food, water, electricity, medicine stop working
- Resource scarcity drives conflict: water, ammunition, medical supplies, safe shelter
- Factions form quickly: government remnants, criminal networks, cults, survival communities, warlords
- Real-world grounding: name real locations, acknowledge real infrastructure, maintain daylight cycles and weather
- System mechanics integrate logically — show why old-world tech fails or doesn't in a magical world

## Pacing Guidance

- Early (ch 1-15): Survival, confusion, learning system. MC is weak, struggles with low-tier threats. Shorter chapters (2-3k words)
- Mid (ch 15-50): Growing stronger, claiming territory, faction politics. Power fantasy increases; survival becomes strategic
- Late: Expansion, faction wars, world-scale threats. MC powerful but not unstoppable; challenges are existential/political
- Introduce new threat types as MC grows — defeating zombies leads to intelligent predators, rival factions, interdimensional invasions
- Balance survival pressure with power progression — desperation early, strategy mid, leadership late

## 原始流派参数

```yaml
id: system-apocalypse
name: 系统末世
category: scifi
badge: System Survival
summary: Day Zero ends the old world and a game-like system arrives. Survivors level up, claim territory, and rebuild while facing ever-escalating threats on a changed Earth.
perspective: third_person_limited
pacing: escalating
emotionCurve: desperation to strategy to leadership
innerRatio: 0.2
styleProfile:
  languageStyle: modern_plain
  rhetoricPreference:
    - contrast
    - foreshadowing
    - hyperbole
  sentenceLength: mixed
  dialogueStyle: natural
  descriptionDensity: moderate
  actionDetailLevel: detailed
openingPattern:
  - Depict Day Zero through a normal person's reaction and a first death or near-death
  - Show that old rules are gone — infrastructure, law, and safety collapse
  - Activate the system with at least a vague in-world explanation
chapterRecipe:
  - Survival pressure and resource scarcity
  - New threat or system challenge
  - Combat or a hard-won escape
  - Level-up or system reward
  - Faction clash or rebuild milestone
satisfactionPoints:
  - Survival Against Odds
  - Level Up
  - Territory Claimed
  - Faction Victory
  - System Secret Revealed
  - Societal Rebuild Milestone
antiPatterns:
  - Day Zero that doesn't permanently change the world
  - Early chapters without genuine survival danger
  - System arrival with no in-world explanation
  - Factions that are binary good and evil
  - MC becoming unstoppable too fast
  - Tech usage without addressing fuel, ammo, and infrastructure
chapterDirectives:
  - "Establish Day Zero within chapters 1-3"
  - "Keep infrastructure failure real — food, water, power, medicine"
  - "Drive conflict through scarcity of water, ammo, medicine, shelter"
  - "Form factions quickly and give them competing interests"
  - "Ground the story in real geography, daylight, and weather"
  - "Balance survival pressure with earned power progression"
contractPatch:
  hook: Survival danger must be real from page one
  pacing: Survival → learning system → territory → expansion
  memoryFocus:
    - resource stocks
    - system stats and skills
    - faction standing
    - territory status
    - threat escalation
mixableWith:
  - litrpg
  - apocalypse-survival
  - system-flow
  - farming-flow
representativeWorks:
  - title: System Apocalypse
    author: Tao Wong
    year: "2016"
  - title: The Legend of Randidly Ghosthound
    author: Noret Flood
    year: ""
  - title: Defiance of the Fall
    author: JF Brink
    year: ""
tagParams:
  - third-person limited
  - escalating
  - modern plain
  - 20%
```

## 世界基础设定

### 力量体系
- **境界/等级完整谱系**:
  - **Lv. 1-10 (Awakened)**: 系统降临后，普通人被强制激活个人面板。基础属性（力量/敏捷/智力/体质）初步显现，技能栏开启。此阶段生存本能为主，多数人死于初期怪物或资源争夺。
  - **Lv. 11-25 (Initiate)**: 属性显著提升，可掌握1-2个主动技能（如火球术、基础格挡）。开始能独立猎杀低阶怪物，但面对成群的变异生物或武装人类仍脆弱。
  - **Lv. 26-50 (Adept)**: 技能树分化（战斗/生存/制造/领导），解锁被动技能和装备栏扩展。能建立小型据点，具备初步领导力。此阶段开始接触系统任务（如“清理周边区域”）。
  - **Lv. 51-80 (Expert)**: 属性质变，可学习高阶技能（如AOE法术、战术指挥）。能对抗中等威胁（如精英怪物、小型掠夺者团伙）。系统开放“领地建设”模块。
  - **Lv. 81-120 (Master)**: 领域级能力（如“火焰领域”），可影响小范围环境。能单挑大型怪物或对抗小型军队。开始接触系统深层秘密（如“管理员权限”）。
  - **Lv. 121+ (Transcendent)**: 半神级存在，技能可永久改变地形或天气。能影响区域政治格局。此阶段威胁转为世界级（如系统入侵、维度裂缝）。
- **常见变体**:
  - **AB类（等级+职业）**: 等级决定基础属性，职业（战士/法师/游侠/工匠）决定技能树和装备倾向。
  - **CD类（阶位+天赋）**: 阶位（一阶~九阶）为主，天赋（如“双倍经验”“技能融合”）为随机或血脉赋予，无固定技能树。
- **晋升方式**: 击杀怪物/完成任务获得经验值，达到阈值自动升级或需“突破任务”（如击杀同阶精英）。高等级晋升需“系统试炼”（独立副本）或“世界事件”（如天降陨石）。

### 武器与法宝
- **品阶完整谱系**:
  - **Common (白色)**: 基础武器（铁剑、木弓），耐久低，无附加效果。
  - **Uncommon (绿色)**: 强化材料（钢制、合金），微属性加成（+1力量）。
  - **Rare (蓝色)**: 特殊设计（火焰剑刃、自动瞄准），附带1个技能（如“灼烧”）。
  - **Epic (紫色)**: 稀有材料（龙鳞、秘银），2-3个技能或被动效果，需特定职业/等级装备。
  - **Legendary (橙色)**: 唯一或限产（如“末日裁决者”），领域级技能，可成长（通过吸收材料升级）。
  - **Mythic (红色)**: 系统核心产物（如“世界树碎片”），改变规则（如“无视防御”），通常绑定特定事件或BOSS掉落。
- **常见类别**:
  - **攻击类**: 近战（“碎星锤”）、远程（“电磁狙击枪”）、法术（“烈焰法杖”）。
  - **防御类**: 护甲（“纳米战甲”）、盾牌（“虚空壁垒”）。
  - **辅助类**: 治疗（“生命药水”）、增益（“勇气号角”）、探测（“雷达眼镜”）。
  - **空间类**: 储物（“次元背包”）、传送（“瞬移符文”）。
  - **契约类**: 召唤（“恶魔契约书”）、绑定（“灵魂锁链”）。
- **变体**: 科技武器（高斯步枪、等离子炮）与魔法装备（附魔剑、符文盾）共存，或纯系统生成（无实体，技能化）。

### 功法与术法
- **体系分类**:
  - **战斗技能**: 主动攻击（“烈焰风暴”）、防御（“铁壁”）、位移（“影步”）。
  - **生存技能**: 采集（“快速剥皮”）、烹饪（“防腐料理”）、建造（“简易堡垒”）。
  - **制造技能**: 锻造（“合金熔炼”）、制药（“高效治疗剂”）、编程（“系统漏洞利用”）。
  - **领导技能**: 指挥（“士气鼓舞”）、管理（“资源分配优化”）。
  - **特殊技能**: 系统权限（“数据窥视”）、领域（“时间减速”）。
- **传承方式**:
  - 系统自动解锁（升级奖励）。
  - 技能书掉落（怪物/任务奖励）。
  - 导师传授（NPC或高阶玩家）。
  - 血脉觉醒（特定种族/天赋）。
  - 实验室研发（科技流）。
- **典型功法**: “基础剑术”、“城市求生指南”、“战术撤退术”、“系统破解手册”。

### 血脉与体质
- **血脉等级完整谱系**:
  - **凡血**: 普通人类，无特殊能力。觉醒条件：系统降临后自动激活。
  - **灵血**: 轻微强化（恢复速度+10%）。觉醒条件：接触系统能量或特殊事件（如“能量风暴”）。
  - **王血**: 属性+20%，解锁1个种族技能（如“夜视”）。觉醒条件：击杀特定BOSS或完成血脉任务。
  - **皇血**: 属性+50%，领域雏形（如“火焰亲和”）。觉醒条件：融合系统核心碎片。
  - **神血**: 属性翻倍，可短时间进入“神化”状态（全属性+200%，持续1分钟）。觉醒条件：世界事件（如“系统入侵”胜利）。
- **特殊体质**:
  - **系统亲和体**: 经验获取+30%，技能升级加速。
  - **能量抗性体**: 对魔法/能量伤害减免50%。
  - **再生体**: 每秒恢复1%生命值，断肢可重生。
  - **空间感知体**: 能感知传送门和隐藏区域。
  - **精神强韧体**: 免疫精神控制，意志力+50%。
  - **可扩展**: 作者可添加如“时间紊乱体”“病毒免疫体”等。
- **变体**: 无血脉设定的流派以“天赋系统”为主（随机或选择），替代血脉等级。

### 组织与称谓
- **势力类型**:
  - **政府残部**: 军队、警察、科研机构。
  - **生存社区**: 平民自发组织，以防御和资源共享为主。
  - **掠夺者帮派**: 以暴力获取资源，无长期规划。
  - **邪教团体**: 崇拜系统或末日神，有极端仪式。
  - **商业公司**: 垄断资源生产（武器/药品），雇佣保镖。
  - **军事军阀**: 控制区域，征收税费，有正规武装。
  - **系统阵营**: NPC组织（如“守护者议会”），发布任务。
- **称谓体系**:
  - **政府残部**: 总统/总理、将军、部长、指挥官、士兵。
  - **生存社区**: 长老、管理员、巡逻队长、平民。
  - **掠夺者帮派**: 首领、副手、打手、情报员。
  - **邪教团体**: 教主、大祭司、护法、信徒。
  - **商业公司**: CEO、董事、部门主管、研究员、保安。
  - **军事军阀**: 将军、上校、少校、尉官、士兵。
  - **系统阵营**: 系统管理员、任务发布者、守卫者。
- **变体**: 替代称谓如“城主”“议长”“指挥官”“导师”。

### 人文环境
- **社会结构**: 旧秩序崩溃，新秩序未定。阶层分化为：顶层（强者/资源垄断者）、中层（技能者/生产者）、底层（难民/弱者）。生存法则为“实力即话语权”，但合作仍必要（如社区防御）。货币体系崩溃，以物易物或系统积分（“系统币”）为主。
- **地理与场景**:
  - **城市废墟**: 高楼坍塌，街道被怪物占据，物资丰富但危险。
  - **安全区**: 政府或社区建立的堡垒，有电力、医疗，但人口拥挤。
  - **荒野**: 变异动植物、资源点（如矿脉）、隐藏副本入口。
  - **系统副本**: 独立空间（如“地下城”），有明确目标和奖励。
  - **科研基地**: 前实验室，藏有科技/系统数据，常被争夺。
- **文化与氛围**: 价值观从“金钱至上”转向“生存与成长”，禁忌包括背叛、浪费资源、杀害同伴。时代背景为“末日后的重建期”，科技与魔法共存。

### 变体与扩展
- **AB类（科技+系统）**: 系统强化科技（如“智能武器”），但依赖能源和维修。
- **CD类（纯魔法）**: 系统以魔法形式呈现（“魔法书”），无科技元素。
- **EF类（社会模拟）**: 系统重视社会管理（“政策”“外交”），战斗弱化。
- **允许新增**: 作者可自定义系统规则（如“无等级，仅技能”）、新怪物种类、新势力类型。拆书时发现的新设定可挂入本分节。

### 智能体派生提示
- 本流派生成智能体时：称谓/境界/物品体系参考上述设定，不要套用其他流派的体系。
- 组织类实体按「组织与称谓」的称谓派生架构成员；功法类按「力量体系」的境界派生阶段；物品类按「武器与法宝」的品阶派生型号；血脉类按「血脉与体质」的等级派生。
