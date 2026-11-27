---
id: "genre-litrpg"
name: "游戏数据流"
description: 数值进阶 · 系统面板统管成长：数值可追踪、升级与掉落守读者可预期的规则，爽点高频有节奏
whenToUse: 系统面板统管成长：数值可追踪、升级与掉落守读者可预期的规则，爽点高频有节奏
triggers: ["游戏数据流"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 游戏数据流 流派设定

---
name: 游戏数据流
id: litrpg
category: game
language: en
chapterTypes: ["Progression", "Setup", "Transition", "Payoff", "Combat"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: true
powerScaling: true
eraResearch: false
pacingRule: "Every 1-3 chapters early: level-up or stat gain. Mid-story every 5-10 chapters. Late story: tier transitions spaced far apart."
satisfactionTypes: ["Level Up", "Skill Unlock", "Loot Drop", "Boss Kill", "Tier Breakthrough", "System Secret Revealed"]
auditDimensions: [1,2,3,4,5,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- System rules changing arbitrarily after being established — readers track every number
- Unexplained power jumps — growth must follow established system logic
- "Blue Box Madness" — stat dumps every chapter or pages-long stat sheets
- Instant mastery — acquiring a skill and immediately excelling at it
- Overpowered MC from the start — removes all tension
- System message overload interrupting action scenes
- Female characters reduced to "perfect girlfriend" or "sickly daughter" tropes

## System Design Rules

- Once stats, skills, and system rules are established, they cannot be contradicted
- Stat blocks punctuate achievement moments, not routine actions
- Derivative stats (HP, Mana) must depend logically on primary stats
- Skill unlocks must feel earned — tied to risk, sacrifice, or problem-solving
- Same-type resource absorption must show diminishing returns, not flat gains
- System UI (blue boxes) appears after action/revelation, never mid-combat
- Give the system a consistent voice/personality — formal, archaic, playful, or clinical

## Pacing Guidance

- Chapter length sweet spot: 2.8k-3.5k words depending on stat density
- Chapter structure: Hook/recap -> Action/exploration -> System interaction/stat gain -> Cliffhanger
- Early chapters: frequent level-ups to hook readers (every 1-3 chapters)
- Mid-story: harder gains, every 5-10 chapters; narrative tension rises
- Late story: tier/rank transitions are rare and climactic
- Test pacing: Book 3 MC decisively defeats Book 1 version, but challenges never feel trivial
- Describe stats in narration first (audiobook-friendly), then include stat sheet for detail readers

## 原始流派参数

```yaml
id: litrpg
name: 游戏数据流
category: game
badge: System Progression
summary: Level up, unlock skills and loot while an interconnected system governs growth; every number is tracked and power gains must follow rules the reader can anticipate.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: steady escalation with frequent early rewards
innerRatio: 0.15
styleProfile:
  languageStyle: clinical
  rhetoricPreference:
    - foreshadowing
    - escalation
    - contrast
  sentenceLength: short
  dialogueStyle: natural
  descriptionDensity: moderate
  actionDetailLevel: detailed
openingPattern:
  - Establish the system's rules early so every later number can be checked
  - Hook the reader with a frequent early level-up or stat gain
  - Give the system a consistent voice — formal, archaic, playful, or clinical
chapterRecipe:
  - Progression
  - Setup
  - Transition
  - Payoff
  - Combat
satisfactionPoints:
  - Level Up
  - Skill Unlock
  - Loot Drop
  - Boss Kill
  - Tier Breakthrough
  - System Secret Revealed
antiPatterns:
  - System rules changing arbitrarily after being established — readers track every number
  - Unexplained power jumps — growth must follow established system logic
  - '"Blue Box Madness" — stat dumps every chapter or pages-long stat sheets'
  - Instant mastery — acquiring a skill and immediately excelling at it
  - Overpowered MC from the start — removes all tension
  - System messages interrupting action scenes
  - Female characters reduced to "perfect girlfriend" or "sickly daughter" tropes
chapterDirectives:
  - "Structure chapters as hook/recap, action, system interaction, then cliffhanger"
  - "Punctuate achievement moments with stat blocks, never routine actions"
  - "Make every skill feel earned through risk, sacrifice, or problem-solving"
  - "Show diminishing returns on repeated resource absorption instead of flat gains"
  - "Describe stats in narration first, then give the sheet for detail readers"
contractPatch:
  hook: Every power gain must trace back to the established system logic
  pacing: Early level-ups every 1-3 chapters, rarer but climactic tier transitions late
  memoryFocus:
    - current level and stats
    - unlocked skills
    - loot and gear tier
    - active quests
    - system rules
mixableWith:
  - progression
  - tower-climber
  - dungeon-core
  - game-esports
representativeWorks:
  - title: Dungeon Crawler Carl
    author: Matt Dinniman
    year: "2020"
  - title: Awaken Online
    author: Travis Bagwell
    year: "2016"
  - title: Ready Player One
    author: Ernest Cline
    year: "2011"
tagParams:
  - third-person limited
  - wave pacing
  - clinical
  - "15%"
```

## 世界基础设定

### 力量体系
- **境界/等级完整谱系**:
  - **玩家等级 (Lv.1–Lv.100)**: 每10级为一次「转职门槛」,跨过后进入新职业阶层。具体阶层为:初阶冒险者 (Lv.1-10) → 中阶职业者 (Lv.11-20) → 高阶精英 (Lv.21-30) → 大师级 (Lv.31-40) → 史诗级 (Lv.41-50) → 传奇级 (Lv.51-60) → 神话级 (Lv.61-70) → 半神级 (Lv.71-80) → 神祇级 (Lv.81-90) → 超脱级 (Lv.91-100)。每阶层解锁新技能槽位、属性上限提升、职业专精深化。
  - **职业阶位**: 独立于等级,按职业系划分。如战士系:见习战士 → 正式战士 → 精锐战士 → 战士长 → 战争领主 → 战场主宰 → 战神化身;法师系:魔法学徒 → 初级法师 → 中级法师 → 高级法师 → 大法师 → 魔导师 → 法神。每阶位需完成专属职业任务或击败特定阶位Boss。
  - **属性体系**: 基础属性 (力量/敏捷/智力/体质/精神/幸运) + 衍生属性 (生命值/法力值/耐力/暴击率/闪避率/抗性),衍生属性由基础属性按固定公式计算,不可直接加点。
  - **技能等级**: F → E → D → C → B → A → S → SS → SSS,技能升级需使用次数、完成熟练度挑战或消耗技能点。
- **常见变体**:
  - **AB类 (无限流/副本流)**: 等级体系弱化,改为「副本通关数+综合评价」决定实力;玩家通过完成不同难度副本获得积分,兑换属性或技能。
  - **CD类 (种田/经营流)**: 等级体系保留但核心转为「领地等级/经济等级/科技等级」,玩家通过建设、贸易、研究解锁新功能,战斗等级仅作辅助。
- **晋升方式**: 等级提升需积累经验值 (击杀怪物/完成任务/达成成就);转职需完成「转职试炼」— 通常是击败同阶精英怪、完成特定任务链或通过试炼之塔;职业阶位提升需达成职业贡献度 (如战士需在战场上击杀足够多敌人) 并挑战职业导师;技能等级提升需反复使用、完成技能挑战任务或使用稀有技能石。

### 武器与法宝
- **品阶完整谱系**: 普通 (白) → 优秀 (绿) → 精良 (蓝) → 稀有 (紫) → 史诗 (橙) → 传说 (红) → 神话 (金) → 神器 (彩虹)。每阶有基础属性加成,高阶武器附带特殊词条 (如吸血、破甲、元素伤害)。
- **常见类别**:
  - **攻击类**: 「碎星剑」(传说级单手剑,附带星辰斩击)、「炎龙法杖」(史诗级,召唤火龙)
  - **防御类**: 「不灭盾」(精良级,格挡时恢复生命)、「虚空披风」(稀有级,概率闪避)
  - **辅助类**: 「治愈指环」(优秀级,提升治疗量)、「疾风之靴」(精良级,移动速度+20%)
  - **空间类**: 「储物戒指」(普通级,10格空间)、「传送门卷轴」(稀有级,可标记传送点)
  - **契约类**: 「灵魂契约书」(史诗级,可契约一只怪物为宠物)、「召唤石」(稀有级,召唤元素精灵)
- **变体**: 部分作品以「科技武器」替代,品阶变为 Mk.I ~ Mk.X;或以「封印物」替代,品阶为 S ~ E 级,每件封印物有代价与副作用。

### 功法与术法
- **体系分类**:
  - **职业技能**: 每个职业专属技能树,如战士的「冲锋」「旋风斩」,法师的「火球术」「冰墙」;技能有冷却时间、法力消耗、施法时间
  - **通用技能**: 所有玩家可学,如「潜行」「侦查」「采集」「锻造」「烹饪」「钓鱼」
  - **生活技能**: 生产类技能,如炼金术、附魔、裁缝、铁匠、木工、建筑、农业
  - **被动技能**: 常驻效果,如「战斗直觉」「坚韧体魄」「魔力亲和」
  - **终极技能**: 每个职业 1-2 个,需高等级+特殊任务解锁,冷却极长 (如 24 小时),威力巨大
  - **系统技能**: 由系统直接赋予,如「鉴定术」「传送术」「复活术」(有次数限制)
- **传承方式**: 技能导师 (NPC) 教授 → 技能书 (怪物掉落/商店购买/任务奖励) → 系统自动解锁 (升级/转职) → 血脉传承 (特殊种族限定) → 技能融合 (将多个技能合成新技能) → 神启 (完成神级任务获得)
- **典型功法**: 「裂天斩」(战士系终极技)、「九重冰封」(法师系禁咒)、「影遁」(刺客系潜行强化)、「生命之息」(牧师系群体治疗)、「锻造大师」(生活系顶级)

### 血脉与体质
- **血脉等级完整谱系**:
  - **凡血**: 普通人类,无特殊能力,属性成长均衡
  - **灵血**: 觉醒元素亲和 (火/水/风/土等),属性成长偏向某系
  - **王血**: 天生领袖气质,统率类技能效果翻倍,属性上限高于凡血
  - **皇血**: 可契约高阶生物,元素亲和全系,属性成长速度 +50%
  - **神血**: 神明后裔,可短暂进入「神降」状态 (全属性 +300%,持续 10 秒),但每 7 天仅限一次
  - **混沌血**: 禁忌血脉,可吸收他人技能为己用,但会被系统标记为「天罚者」,全服通缉
  - **觉醒条件**: 灵血需在元素浓郁地 (如火山口/深海) 经历生死危机;王血需完成「王者试炼」;皇血需获得神祇认可;神血需击杀同血脉者或完成神级任务;混沌血需吞噬 100 个技能核心。
- **特殊体质**:
  - **元素亲和体**: 某系技能伤害 +50%,法力消耗 -30%
  - **不死之身**: 生命值归零后 3 秒内以 1 HP 复活,每 24 小时限一次
  - **魔力无限体**: 法力值恢复速度 +200%,但生命值上限 -20%
  - **幸运之星**: 暴击率 +10%,掉落率 +20%,但防御力 -15%
  - **时间感知体**: 自身时间流速减慢 10% (相当于子弹时间),但体力消耗 +30%
  - **灵魂共鸣体**: 可契约多只宠物 (上限 5 只),但每只属性 -20%
  - **可扩展**: 作者可自定义新体质,需注明触发条件与代价。
- **变体**: 若流派以「科技强化」为主,则以「基因改造等级」替代血脉:凡体 → 强化体 → 改造体 → 生化体 → 机械体 → 量子体,每级需注射血清或植入芯片。

### 组织与称谓
- **势力类型**:
  - **冒险者公会**: 发布任务、评定等级、提供补给
  - **职业公会**: 按职业分 (战士公会/法师公会/盗贼公会),提供职业技能训练
  - **王国/帝国**: 统治领土、颁布法律、征收税赋
  - **商会**: 控制经济、垄断贸易、发布商业任务
  - **宗教教派**: 信仰神祇、提供祝福、发动圣战
  - **玩家公会**: 玩家自发组织,争夺领地、参与攻城战
  - **地下势力**: 盗贼窝点、暗杀组织、黑市交易
  - **学院/研究院**: 研究系统规则、开发新技能、培养精英
  - **系统管理委员会**: 维护系统规则、处理违规玩家、发布系统公告
- **称谓体系**:
  - **冒险者公会**: 会长 → 副会长 → 长老 → 高级干事 → 干事 → 接待员 → 冒险者 (按等级)
  - **职业公会**: 大导师 → 导师 → 高级教官 → 教官 → 学徒
  - **王国**: 国王 → 王后 → 王子/公主 → 公爵 → 侯爵 → 伯爵 → 子爵 → 男爵 → 骑士 → 平民
  - **商会**: 会长 → 副会长 → 首席财务官 → 区域主管 → 店铺掌柜 → 店员
  - **宗教教派**: 教皇 → 红衣主教 → 主教 → 神父 → 修女 → 信徒
  - **玩家公会**: 会长 → 副会长 → 团长 → 精英成员 → 普通成员 → 预备成员
  - **地下势力**: 首领 → 副首领 → 堂主 → 香主 → 杀手/盗贼
  - **学院**: 院长 → 副院长 → 系主任 → 教授 → 讲师 → 学生 (按年级)
  - **系统管理委员会**: 管理员 → 仲裁者 → 监察者 → 执行者
- **变体**: 部分作品以「企业制」替代,玩家公会 CEO/董事/主管/员工;或以「宗门制」替代,掌门/长老/真传/内门/外门。

### 人文环境
- **社会结构**: 玩家与NPC共存。NPC构成底层社会 (农民/铁匠/商人),玩家通过冒险提升地位。等级与职业决定社会阶层,高等级玩家享有特权 (免税、优先接取高级任务)。系统作为「神」存在,制定规则并惩罚违规者。货币体系:铜币 → 银币 → 金币 → 水晶币 → 系统点 (1系统点=1000金币)。
- **地理与场景**:
  - **新手村**: 玩家出生地,安全区,NPC提供基础引导
  - **主城**: 各王国首都,有公会总部、拍卖行、竞技场
  - **副本入口**: 分布在野外,如「幽暗森林」「熔火洞穴」「冰封王座」
  - **野外区域**: 按怪物等级划分,如「低级草原」(Lv.1-10)、「中级山脉」(Lv.20-30)、「高级深渊」(Lv.50+)
  - **系统空间**: 玩家个人空间,可存放物品、布置家园
  - **竞技场**: PvP区域,有排位赛、团队战
  - **黑市**: 非法交易场所,出售违禁品、禁术
  - **神域**: 高级玩家挑战神祇的最终区域
- **文化与氛围**: 玩家文化崇尚「变强」,等级与装备是身份象征。禁忌:不得在安全区攻击NPC、不得使用外挂/利用BUG、不得恶意PK (红名惩罚)。时代背景:系统降临后 100 年,人类已适应新秩序,形成「玩家至上」的社会价值观。

### 变体与扩展
- **AB类 (无限流/副本流)**: 世界由无数副本构成,玩家需通关副本获得积分,积分可兑换一切;主世界是「休息区」,副本是「冒险区」,无固定等级,实力取决于通关副本的难度与数量。
- **CD类 (种田/经营流)**: 玩家拥有领地,需建设、招募NPC、发展经济;战斗只是资源获取手段,核心是「领地繁荣度」;等级体系简化为「领地等级」,每级解锁新建筑与功能。
- **EF类 (系统觉醒流)**: 系统不是全民公开,而是少数人「觉醒」;觉醒者隐藏身份,在普通社会中暗中对抗;等级体系仅觉醒者可见,普通人不知情。
- **允许新增**: 作者可自定义系统规则 (如时间流速、死亡惩罚、装备绑定),可新增职业、种族、地图、Boss;拆书时发现的新设定 (如「隐藏任务」「隐藏职业」「系统商店刷新机制」) 可挂入本分节。

### 智能体派生提示
- 本流派生成智能体时:称谓/等级/物品体系参考上述设定,不要套用其他流派的体系。
- 组织类实体按「组织与称谓」的称谓派生架构成员 (如公会会长/副会长/团长/精英成员);功法类按「力量体系」的境界派生阶段 (如 Lv.1-10 初阶冒险者,技能 F 级);物品类按「武器与法宝」的品阶派生型号 (如精良级武器,稀有级防具);血脉类按「血脉与体质」的等级派生 (如灵血/王血/皇血)。
- 智能体对话与行为需遵守「系统规则」,如死亡惩罚、技能冷却、属性计算;系统消息以「蓝框」形式呈现,但不可打断战斗动作。
