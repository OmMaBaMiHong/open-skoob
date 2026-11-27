---
id: "genre-dungeon-core"
name: "地城核心"
description: 地城营造 · 扮演地城本体逐屋扩张：陷阱魔物皆是战略抉择，地城视角与冒险者视角交替推进
whenToUse: 扮演地城本体逐屋扩张：陷阱魔物皆是战略抉择，地城视角与冒险者视角交替推进
triggers: ["地城核心"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 地城核心 流派设定

---
name: 地城核心
id: dungeon-core
category: fantasy
language: en
chapterTypes: ["Strategy", "Adventurer POV", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: true
powerScaling: false
eraResearch: false
pacingRule: "Alternate dungeon POV (planning/building) with adventurer POV (exploration/combat) every 1-2 chapters. Expansion milestone every 5-8 chapters."
satisfactionTypes: ["Trap Success", "Floor Expansion", "Minion Evolution", "Adventurer Defeated", "Resource Milestone", "Core Upgrade"]
auditDimensions: [1,2,3,4,5,6,7,8,9,10,11,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Dungeon leaving its location — immobility is the core constraint, not a bug
- No consequence for poor trap design or weak minions — adventurers must punish strategic failure
- Overemphasis on adventurer POV (>70%) — this is dungeon core, not dungeon crawl
- Lone-wolf dungeon with zero NPC dialogue or relationships
- Resource management without scarcity — dungeon must make meaningful choices between defense, expansion, and treasure
- Dungeon core invulnerable or never at risk — core vulnerability is the central tension

## Non-Human POV Rules

- Establish dungeon's sensory and cognitive limitations clearly — it "feels" through mana flows, vibrations, minion senses
- Split POV works best: dungeon core chapters (strategic, omniscient within dungeon) alternating with adventurer/NPC chapters (ground-level human perspective)
- Dungeon may think differently: slower consciousness, different time perception, alien emotional range
- Dungeon learns about the outside world through adventurers, scouts, or other filtered means
- Show the dungeon learning and adapting: "Adventurers bypassed arrow trap by..." leads to next iteration improvements

## Pacing Guidance

- Early: Simple dungeon (3-4 rooms, basic traps, weak monsters). Dungeon learns the system
- Mid: Expanding territory, specialized rooms, sophisticated trap combinations, creature breeding
- Late: Sprawling complex, hundreds of minions, political relationships with other dungeons/factions, regional economic impact
- Dungeon POV chapters (2-3k words): internal monologue, planning, resource management, strategy
- Adventurer POV chapters (2-3k words): exploration, discovery, combat, adaptation
- End dungeon chapters on suspense (adventurers approaching); end adventurer chapters revealing dungeon's plan
- Each room/trap/creature must feel purposeful — readers enjoy creative dungeon design with clear strategic reasoning

## 原始流派参数

```yaml
id: dungeon-core
name: 地城核心
category: fantasy
badge: Dungeon Builder
summary: A sentient, immobile dungeon grows room by room, balancing defense, expansion and treasure against adventurers, so every trap and minion is a strategic choice with real consequences.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: alternating strategic build-up and adventurer tension
innerRatio: 0.4
styleProfile:
  languageStyle: strategic
  rhetoricPreference:
    - foreshadowing
    - contrast
    - dramatic_irony
  sentenceLength: medium
  dialogueStyle: terse
  descriptionDensity: moderate
  actionDetailLevel: detailed
openingPattern:
  - Establish the dungeon's sensory limits — it feels through mana flows, vibrations and minion senses
  - Open with a nascent core learning the system, scarce and unable to move
  - Frame immobility as the core constraint, never a bug to be fixed
chapterRecipe:
  - Strategy
  - Adventurer POV
  - Setup
  - Transition
  - Payoff
satisfactionPoints:
  - Trap Success
  - Floor Expansion
  - Minion Evolution
  - Adventurer Defeated
  - Resource Milestone
  - Core Upgrade
antiPatterns:
  - Dungeon leaving its location — immobility is the core constraint
  - No consequence for poor trap design or weak minions
  - Overemphasis on adventurer POV above 70% — this is dungeon core, not dungeon crawl
  - Lone-wolf dungeon with zero dialogue or relationships
  - Resource management without scarcity
  - Dungeon core invulnerable or never at risk — core vulnerability is the central tension
chapterDirectives:
  - "Alternate dungeon POV (planning/building) with adventurer POV (exploration/combat) every 1-2 chapters"
  - "End dungeon chapters on suspense and adventurer chapters revealing the dungeon's plan"
  - "Show the dungeon learning and adapting after each adventurer tactic"
  - "Make each room, trap and creature feel purposeful with clear strategic reasoning"
  - "Force meaningful choices between defense, expansion and treasure"
contractPatch:
  hook: Every trap and minion is a strategic choice with real consequences
  pacing: Alternate dungeon and adventurer POV every 1-2 chapters, expansion milestone every 5-8
  memoryFocus:
    - core level
    - room layout
    - minion roster
    - resource stockpile
    - rival adventurers
mixableWith:
  - litrpg
  - tower-climber
  - progression
  - horror
representativeWorks:
  - title: Dungeon Born
    author: Dakota Krout
    year: "2012"
  - title: Slime Dungeon
    author: Jeffrey Falcon Logue
    year: "2015"
  - title: Dungeon Core Online
    author: Jonathan Smidt
    year: "2019"
tagParams:
  - third-person limited
  - wave pacing
  - strategic
  - "40%"
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系：**核心等级**（从低到高）：  
  1. **初生核心（Nascent Core）**——刚觉醒，仅能感知自身洞穴，资源匮乏，无法移动。  
  2. **稳固核心（Stable Core）**——能量稳定，可扩展至10间房间，解锁基础陷阱与2-3种低级仆从。  
  3. **扩张核心（Expanding Core）**——可挖掘多层，解锁元素房间（火/水/土/风），仆从可进化。  
  4. **领域核心（Domain Core）**——半径1公里内可影响地形，拥有独立生态循环，能与其他核心建立弱连接。  
  5. **霸主核心（Overlord Core）**——可容纳小型城市，仆从具备智能指挥链，可操控天象。  
  6. **神话核心（Mythic Core）**——近乎半神，可扭曲空间，仆从个体拥有传说级战力，但仍受“锚定法则”限制不可移动。  
- 常见变体：  
  - **AB类（吞噬型）**：核心通过吞噬其他核心或冒险者灵魂升级，等级为“吞噬次数/质量”而非固定阶位。  
  - **CD类（信仰型）**：核心通过信徒祈祷或恐惧情绪积累“神性”，等级对应教会阶位（微光/晨星/烈日/神临）。  
- 晋升方式：  
  - 消耗资源（矿石、生物精华、冒险者掉落物）进行“核心觉醒仪式”。  
  - 突破需“试炼事件”——如抵御一波高强度进攻或完成特定陷阱击杀。  
  - 失败代价：核心退化一级，或永久失去一个房间/仆从种类。

### 武器与法宝
- 品阶完整谱系（从低到高）：  
  - **凡物（Mundane）**——普通铁器，无附魔。  
  - **精制（Fine）**——基础附魔，如锋利或坚固。  
  - **魔法（Magical）**——单一属性附加（火焰、冰霜等），由核心生成或冒险者携带。  
  - **稀有（Rare）**——双重属性或特殊效果（如吸血、破甲）。  
  - **史诗（Epic）**——具备主动技能，可影响地形或召唤元素。  
  - **传说（Legendary）**——绑定核心意志，能自主攻击或防御。  
  - **神话（Mythic）**——唯一性，改变区域规则（如“永不熄灭的火焰”）。  
- 常见类别（按用途全列）：  
  - **攻击类**：陷阱武器（如“穿刺之矛”、“火焰喷射器”）、仆从爪牙强化（“裂齿刃”）。  
  - **防御类**：核心护盾（“晶壁屏障”）、房间结界（“迷宫回廊”）。  
  - **辅助类**：资源采集器（“灵魂汲管”）、情报装置（“窥视之眼”）。  
  - **空间类**：传送阵（“跃迁门”）、扩展袋（“无尽储藏室”）。  
  - **契约类**：仆从召唤书（“契约之章”）、核心链接器（“共鸣锁链”）。  
- 变体：  
  - 科技流：以“模块化装置”替代法宝，品阶为“T1-T6”，如“自动弩炮”、“能量护盾发生器”。  
  - 生物流：以“活体武器”替代，如“寄生藤蔓”、“共生甲壳”，品阶为“幼体/成体/完全体”。

### 功法与术法
- 体系分类（按类型全列）：  
  - **核心术法**：直接操控房间、陷阱、仆从的技能（如“房间变形”、“陷阱充能”）。  
  - **环境术法**：改变地形、气候、光照（如“沼泽化”、“黑暗降临”）。  
  - **仆从强化**：进化、变异、指挥技能（如“狂暴指令”、“甲壳硬化”）。  
  - **资源术法**：提炼、合成、储存（如“矿石精炼”、“灵魂压缩”）。  
  - **防御术法**：核心保护、幻术欺骗（如“镜像核心”、“死亡迷宫”）。  
- 传承方式：  
  - **核心本能**：初始自带基础术法，随等级解锁。  
  - **吞噬学习**：通过击败冒险者或吞噬其他核心，吸收其术法碎片。  
  - **系统灌输**：世界意志定期给予“知识脉冲”，提供新术法选择。  
  - **外部交易**：与外部势力（如法师公会）交换术法卷轴。  
- 典型功法：  
  - 核心术法：“房间重铸”（改变房间布局）、“陷阱连锁”（串联多个陷阱）。  
  - 环境术法：“永恒迷雾”（降低能见度）、“重力反转”（改变移动方向）。  
  - 仆从强化：“血怒进化”（临时提升等级）、“元素融合”（赋予属性攻击）。

### 血脉与体质
- 血脉等级完整谱系（从低到高，至少5级）：  
  1. **凡血（Mortal Blood）**——普通人类/生物，无特殊能力，是主要冒险者来源。  
  2. **灵血（Awakened Blood）**——微量魔力亲和，能感知陷阱或微弱魔法波动。  
  3. **王血（Noble Blood）**——天生对低级仆从有威压，可短暂抵抗核心控制。  
  4. **皇血（Royal Blood）**——能直视核心而不被迷惑，免疫部分幻术陷阱。  
  5. **神血（Divine Blood）**——传说级冒险者，可短暂破坏核心规则（如移动房间）。  
- 特殊体质（至少5种，每种一句特征）：  
  - **无感者（Null Body）**——对魔法陷阱完全免疫，但无法使用任何术法。  
  - **元素亲和（Elemental Attunement）**——单属性伤害减半，对应属性陷阱效果增强。  
  - **再生体（Regenerator）**——重伤后快速恢复，但会被“净化陷阱”克制。  
  - **灵魂脆弱（Soul Fragile）**——对灵魂攻击易感，但能看见核心真实位置。  
  - **幸运星（Luck-Blessed）**——小概率规避致命陷阱，但核心可设计“必中”陷阱针对。  
- 变体：  
  - 无血脉流派：以“职业系统”替代（如战士/法师/盗贼），体质差异由职业技能体现。

### 组织与称谓
- 势力类型：  
  - **冒险者公会（Adventurer Guild）**——管理冒险者注册、任务发布、情报交易。  
  - **王国/帝国（Kingdom/Empire）**——控制地表领土，对地下城发布“讨伐令”或“合作条约”。  
  - **教派（Cult）**——崇拜或畏惧核心，可能献祭冒险者或提供资源。  
  - **其他核心联盟（Core Alliance）**——多个核心结盟，共享资源或联合防御。  
  - **商人协会（Merchant Consortium）**——收购核心产出的稀有材料，出售补给品。  
- 称谓体系：  
  - **冒险者公会**：会长/副会长/任务管理员/资深冒险者/新手冒险者。  
  - **王国**：国王/王后/大臣/将军/骑士团长/平民。  
  - **教派**：教主/大祭司/祭司/信徒/狂信者。  
  - **核心联盟**：盟主/长老核心/成员核心/使节（由仆从担任）。  
  - **商人协会**：首席商人/贸易代表/行商/收购员。  
- 变体：  
  - 替代称谓：公会可称“探险者协会”，王国可称“联邦议会”，教派可称“深渊教团”。

### 人文环境
- 社会结构：  
  - 阶层：地表文明（王国/公会）与地下文明（核心/仆从）对立共存，冒险者作为中间阶层。  
  - 势力格局：核心间存在竞争与合作，地表势力对核心有“威胁-利用”双重态度。  
  - 生存法则：核心必须权衡“防御”与“扩张”，冒险者则追求“财富”与“荣耀”。  
  - 货币与资源：通用货币为“金币”，核心资源为“魔力结晶”和“生物精华”，地表资源为“矿石”和“粮食”。  
- 地理与场景：  
  - **入口洞穴**——冒险者进入的第一层，常有伪装陷阱。  
  - **元素走廊**——每层对应一种元素主题，如火焰熔岩层、冰霜隧道。  
  - **核心密室**——最深处，核心所在，防御最严密。  
  - **地表城镇**——冒险者集结地，提供补给和情报。  
  - **废弃矿井**——连接其他核心或地下生态的通道。  
- 文化与氛围：  
  - 价值观：核心追求“永恒与进化”，冒险者追求“勇气与财富”。  
  - 禁忌：核心不可主动离开领地，冒险者不可破坏核心（否则触发世界惩罚）。  
  - 时代背景：世界处于“地下城繁荣期”，新核心不断觉醒，老核心争夺资源。

### 变体与扩展
- 常见变体：  
  - **AB类（竞技型）**：核心之间定期进行“攻防战”，胜利者获得资源。  
  - **CD类（外交型）**：核心与地表国家签署协议，共同开发资源，核心获得“合法地位”。  
  - **EF类（生态型）**：核心专注于创造独特生态系统，吸引冒险者作为“生态旅游”。  
- 允许新增：作者可自定义“核心规则”（如核心可移动但速度极慢），或新增“仆从种族”（如机械傀儡、元素精灵）。

### 智能体派生提示
- 本流派生成智能体时：称谓/境界/物品体系参考上述设定，不要套用其他流派的体系。  
- 组织类实体按「组织与称谓」的称谓派生架构成员；功法类按「力量体系」的境界派生阶段；物品类按「武器与法宝」的品阶派生型号；血脉类按「血脉与体质」的等级派生。
