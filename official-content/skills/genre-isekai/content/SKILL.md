---
id: "genre-isekai"
name: "异世界穿越"
description: 异界求生 · 穿越者用旧世界知识在新世界立足：文化冲击供笑点也供危机，3章内立好世界规则
whenToUse: 穿越者用旧世界知识在新世界立足：文化冲击供笑点也供危机，3章内立好世界规则
triggers: ["异世界穿越"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 异世界穿越 流派设定

---
name: 异世界穿越
id: isekai
category: fantasy
language: en
chapterTypes: ["Exploration", "Adaptation", "Setup", "Transition", "Payoff", "Combat"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: true
eraResearch: false
pacingRule: "Establish new world rules by chapter 3. Cultural adaptation and fish-out-of-water moments every 2-3 chapters early. Skip tutorial-town syndrome — no 50 pages hitting rats."
satisfactionTypes: ["World Rule Discovered", "Cultural Clash Resolved", "Real-World Skill Applied", "New Ability Gained", "Relationship Formed", "Identity Established in New World"]
auditDimensions: [1,2,3,4,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- "Tutorial town" syndrome — 50+ pages of killing rats or low-stakes grinding before the real story starts
- New world that feels identical to Earth with a fantasy skin
- MC treating new world's culture as quaint or inferior without narrative consequence
- No real consequences for cultural misunderstandings — fish-out-of-water must have stakes
- Pacing too slow in the "culture learning" phase — drip-feed rules through action, not lectures
- MC's origin world becoming irrelevant after chapter 3 — the contrast is the genre's engine
- Isekai truck or summoning ritual with zero personality — make the transportation event matter

## World Transition Rules

- Transportation event (summoning, reincarnation, portal) must be distinct and memorable
- Brief real-world grounding: who was MC before? What skills, knowledge, relationships do they carry?
- Arrival scene: disorientation is real — sensory overload, language barriers, physical discomfort
- First guide/NPC explains world basics through interaction, not monologue
- By chapter 3, readers must understand the new world's basic operating system
- MC's real-world knowledge creates both advantages and dangerous blind spots
- New world must feel real: consistent geography, politics, cultures, economics — not a game lobby

## Pacing Guidance

- Opening: transportation event -> brief real-world grounding -> arrival and disorientation -> first guide -> first concrete goal
- Early chapters: cultural fish-out-of-water drives comedy and drama (every 2-3 chapters)
- MC bringing real-world skills that apply in surprising ways is a core satisfaction — seed these early
- Learning the new world's magic/power system should feel like genuine discovery, not tutorial text
- Relationship building with new world characters grounds the MC emotionally
- Clash between home culture and new world values creates natural conflict without needing a villain
- Mid-to-late story: MC's identity shifts from "outsider" to "participant" — track this arc explicitly

## 原始流派参数

```yaml
id: isekai
name: 异世界穿越
category: fantasy
badge: Other World
summary: Transported into a new world, the hero adapts, applies old-world knowledge, and grows into it. Culture shock and genuine discovery drive both comedy and stakes.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: disorientation and wonder growing into belonging
innerRatio: 0.2
styleProfile:
  languageStyle: modern_plain
  rhetoricPreference:
    - contrast
    - foreshadowing
    - imagery
  sentenceLength: mixed
  dialogueStyle: natural
  descriptionDensity: moderate
  actionDetailLevel: detailed
openingPattern:
  - Make the transportation event (summoning, reincarnation, portal) distinct and memorable
  - Give brief real-world grounding: who was the MC before?
  - Land with real disorientation — sensory overload, language barriers, discomfort
chapterRecipe:
  - Transportation event
  - Brief real-world grounding
  - Arrival and disorientation
  - First guide explains world basics through interaction
  - First concrete goal
satisfactionPoints:
  - World Rule Discovered
  - Cultural Clash Resolved
  - Real-World Skill Applied
  - New Ability Gained
  - Relationship Formed
  - Identity Established in New World
antiPatterns:
  - Tutorial-town syndrome — pages of rat-killing before the real story
  - A new world identical to Earth with a fantasy skin
  - MC treating the new culture as quaint without consequence
  - No real stakes for cultural misunderstandings
  - Pacing too slow in the culture-learning phase
  - MC's origin world becoming irrelevant after chapter 3
  - An isekai truck or summoning ritual with zero personality
chapterDirectives:
  - "Establish the new world's rules by chapter 3"
  - "Drip-feed worldbuilding through action, not lectures"
  - "Make real-world knowledge both an advantage and a blind spot"
  - "Seed surprises from applying old-world skills early"
  - "Ground the MC emotionally through new relationships"
  - "Track the shift from outsider to participant explicitly"
contractPatch:
  hook: Each discovery must change how the MC acts or is seen
  pacing: Transportation → disorientation → first goal → adaptation
  memoryFocus:
    - world rules
    - cultural differences
    - translatable skills
    - new relationships
    - identity shift
mixableWith:
  - litrpg
  - system-flow
  - tower-climber
  - romantasy
representativeWorks:
  - title: Mushoku Tensei
    author: Rifujin na Magonote
    year: ""
  - title: Overlord
    author: Kugane Maruyama
    year: "2012"
  - title: The Wandering Inn
    author: pirateaba
    year: "2016"
tagParams:
  - third-person limited
  - rhythm wave
  - modern plain
  - 20%
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系(以异世界本土通用魔力等级为基准):
  - **无魔力 (Null)** — 无法感知魔力,多为平民或异世界来客初始状态
  - **初窥 (Initiate)** — 能感知魔力存在,可进行最基础的精神冥想,无法外放
  - **学徒 (Acolyte)** — 能引导微量魔力,施展戏法级法术(如点火、净化),需魔杖或法阵辅助
  - **见习 (Novice)** — 魔力可稳定外放,掌握1-2个正式法术,可独立完成低级委托
  - **正式 (Adept)** — 魔力循环自洽,可无咒施法低阶法术,能抵抗普通物理攻击
  - **专家 (Expert)** — 领域初步形成,法术威力质变,可影响小范围战场局势
  - **大师 (Master)** — 领域稳固,可构建临时结界,寿命延长,能开宗立派
  - **贤者 (Sage)** — 魔力与自然法则共鸣,可施展禁咒级法术,需付出代价
  - **传奇 (Legend)** — 半神之躯,可短暂改写局部规则,被国家视为战略威慑
  - **神域 (Divine)** — 触及世界底层代码,可创造小世界或规则碎片,通常被世界意志排斥

- 常见变体:
  - **AB类(职业等级制)**: 以职业阶位划分(如勇者等级1~99,魔物讨伐数决定),等级与技能点挂钩,更游戏化
  - **CD类(血脉觉醒制)**: 以血脉纯度划分(如凡人/觉醒者/贵族血脉/王族血脉/神裔),力量由血统决定,外来者常因无血脉而受限

- 晋升方式:
  - 常规: 冥想积累 + 战斗感悟 + 魔药辅助(突破时需稳定心境)
  - 代价: 大师以上晋升需经历「心魔试炼」或「世界考验」,失败则魔力反噬
  - 异世界来客特殊通道: 可将地球知识/技能「概念化」为魔力结晶,完成「认知升华」直接突破(如理解热力学原理可觉醒火焰系禁咒)

### 武器与法宝
- 品阶完整谱系(从低到高):
  - **凡品 (Common)** — 铁匠铺量产,无魔力附加
  - **精制 (Fine)** — 优质材料+基础附魔,冒险者标配
  - **魔力 (Magic)** — 核心镶嵌魔晶,可储存/增幅法术
  - **祝福 (Blessed)** — 由教会或精灵祝福,对特定种族有特效
  - **传承 (Legacy)** — 历代主人注入魔力,有自主意识萌芽
  - **神器 (Artifact)** — 世界诞生时遗留,规则碎片具象化,认主条件苛刻
  - **禁忌 (Forbidden)** — 被世界意志封印的武器,使用即污染持有者

- 常见类别(按用途全列):
  - **攻击类**: 斩魔刃(对魔物特攻)、破甲枪(无视物理防御)、元素法杖(增幅元素法术)
  - **防御类**: 守护盾(自动触发屏障)、避魔斗篷(削弱魔法伤害)、圣像护符(免疫一次致命伤)
  - **辅助类**: 空间戒指(储物)、传送石(定向传送)、记忆水晶(记录/回放场景)
  - **契约类**: 召唤书(绑定魔物/异界生物)、誓约之环(建立主仆/平等契约)
  - **探索类**: 地图罗盘(显示附近魔力节点)、探测眼镜(识别生物等级)、翻译耳环(自动翻译语言)

- 变体:
  - 科技侧: 以「魔导科技」替代,武器为魔力驱动枪械/机甲,品阶按能量等级划分
  - 无武器流: 以「身体强化」为主,武器仅作辅助,品阶体系退化

### 功法与术法
- 体系分类(按类型全列):
  - **元素魔法**: 火/水/风/土/雷/光/暗,基础且普及,学院派主流
  - **精神魔法**: 幻术、读心、精神控制,被多数国家列为禁术
  - **空间魔法**: 传送、次元斩、空间封锁,极稀有,需天赋
  - **时间魔法**: 加速/减速/回溯,仅传说存在,使用者被世界排斥
  - **召唤术**: 契约异界生物、魔物、元素精灵,需签订契约
  - **神圣术**: 治疗、净化、祝福,教会体系专属
  - **死灵术**: 操控亡灵、诅咒,被大陆联合禁止
  - **体术/战气**: 强化身体,战士/骑士体系,无需魔力天赋
  - **炼金术**: 物质转化、魔药制作、人造物创造
  - **世界法则术**: 直接操纵规则(因果/命运),仅神域者或外来者「认知升华」后掌握

- 传承方式(全列):
  - 学院制: 魔法学院分系教学,毕业获资格证
  - 师徒制: 大师收徒,口传心授,附带试炼
  - 血脉传承: 种族记忆,觉醒时自动获得知识
  - 古遗物/遗迹: 探索遗迹获得失传法术
  - 系统灌输: 异世界来客自带「系统」,完成任务直接解锁
  - 实验室/研究: 炼金术士、学者通过实验发现新术式
  - 契约交换: 与高位存在(神明/魔王)交易获得力量

- 典型功法示例:
  - 元素魔法: 烈焰风暴(火系高阶)、冰霜结界(水系防御)
  - 空间魔法: 次元跃迁(瞬移)、空间切割(无视物理防御)
  - 神圣术: 圣光普照(大范围治疗)、净化之焰(驱散诅咒)
  - 体术: 龙鳞战气(全身硬化)、疾风步(超高速移动)

### 血脉与体质
- 血脉等级完整谱系(从低到高,至少5级):
  - **凡血 (Mortal Blood)** — 无特殊能力,人类/普通亚人默认,无觉醒可能
  - **灵血 (Awakened Blood)** — 因环境/魔药/契约刺激觉醒,获得单一元素亲和或基础身体强化
  - **王血 (Noble Blood)** — 古代英雄或高阶魔物后裔,觉醒时获得种族天赋(如精灵的魔力亲和、兽人的战斗直觉)
  - **皇血 (Royal Blood)** — 世界守护者或远古龙族血脉,可压制低阶血脉,自带领域雏形
  - **神血 (Divine Blood)** — 神明直系或世界意志化身,可短暂改写规则,觉醒条件为「世界危机」或「献祭」
  - **异界血 (Outsider Blood)** — 异世界来客独有,无固定形态,随「认知升华」不断进化,最终可模拟任何血脉特性

- 特殊体质(至少5种):
  - **魔力黑洞**: 吸收周围魔力,无法常规施法,但可储存并一次性释放
  - **元素紊乱体**: 元素魔法对其效果减半,但自身施法会随机附加额外元素
  - **时间迟滞体**: 自身时间流速慢于外界,反应极快,但寿命消耗加速
  - **契约亲和体**: 与任何生物签订契约成功率100%,可同时维持多个契约
  - **世界回响体**: 每到一个新地点,自动获得该地历史记忆(可能被记忆冲击)
  - **纯魔免疫体**: 完全免疫魔法伤害,但无法接受任何治疗魔法(可扩展)

- 变体:
  - 无血脉流派: 以「职业/技能树」为主,血脉仅作背景板,替代体系为「天赋技能」随机觉醒
  - 科技侧: 以「基因改造/义体强化」替代血脉,等级对应改造程度

### 组织与称谓
- 势力类型(该流派会出现的全部组织类型):
  - **国家/皇朝**: 大陆主要政治实体,有完整行政体系
  - **王国/公国**: 附属或独立小国,受大国庇护或牵制
  - **冒险者公会**: 发布委托、评定等级、管理冒险者
  - **魔法学院**: 培养魔法人才,有独立司法权
  - **教会/神殿**: 信仰体系,掌握神圣术,有武装力量
  - **佣兵团/骑士团**: 军事化组织,受雇于国家或贵族
  - **商会**: 跨国贸易,掌握经济命脉,有私人武装
  - **地下组织**: 盗贼公会、暗杀组织、情报网
  - **种族聚居地**: 精灵森林、矮人山脉、兽人部落,自治或半自治
  - **异世界来客组织**: 穿越者互助会、探索者联盟(非本土,但常见)

- 称谓体系(每种组织类型的完整称谓):
  - **国家/皇朝**: 皇帝→皇太子/亲王→大臣(宰相/将军/尚书)→地方总督→城主→村长
  - **冒险者公会**: 会长→副会长→常任理事→资深冒险者→冒险者(按等级S/A/B/C/D/E/F)
  - **魔法学院**: 院长→副院长→系主任→教授→讲师→助教→高级学员→学员
  - **教会**: 教皇→红衣主教→主教→祭司→神官→修女/修士→信徒
  - **佣兵团**: 团长→副团长→队长→精英佣兵→佣兵
  - **商会**: 总会长→地区分会长→掌柜→管事→伙计
  - **地下组织**: 影主→长老→执事→刺客/盗贼(按代号)

- 变体:
  - 以「公司/企业」替代: CEO→董事→部门总监→主管→员工
  - 以「系统/网络」替代: 管理员→版主→高级用户→普通用户

### 人文环境
- 社会结构:
  - 阶层: 贵族(皇室/大贵族/小贵族)→平民→奴隶(部分地区存在),异世界来客初始无身份,需通过冒险者注册或贵族赏识获得地位
  - 势力格局: 多国并立,教会与皇权互相制衡,冒险者公会中立,地下组织渗透各方
  - 生存法则: 实力至上,但政治手腕和文化适应同样重要;异世界来客需在「外来者」与「融入者」间找到平衡
  - 货币与资源: 金币/银币/铜币(通用),魔晶为高价值资源,稀有材料(龙鳞/精灵泪)以物易物

- 地理与场景(至少4个):
  - **王都**: 政治经济中心,冒险者公会总部、魔法学院、皇宫所在地,人口密集,信息流通快
  - **边境小镇**: 新手冒险者起点,靠近魔物出没区域,有公会分部和简单任务
  - **精灵森林**: 精灵族聚居地,魔力浓郁,有古老结界,外人需获许可进入
  - **地下城/遗迹**: 远古文明遗留,内有宝藏和危险,是冒险者主要探索地,深度对应危险等级
  - **教会大圣堂**: 信仰中心,可接受治疗和祝福,但需遵守教规

- 文化与氛围:
  - 价值观: 荣誉感(骑士精神)、信仰虔诚、家族荣耀;异世界来客带来「效率主义」「个人主义」,与文化冲突
  - 禁忌: 亵渎神明、背叛誓言、在精灵森林使用火系魔法;外来者需学习
  - 时代背景: 中世纪末期到文艺复兴早期,魔法与科技并存,社会正经历变革(魔导技术兴起)

### 变体与扩展
- 本流派的AB类/CD类常见变体:
  - **AB类(游戏系统化)**: 世界规则明确,有等级/技能/任务面板,异世界来客可查看,本土居民不可见,带来信息差优势
  - **CD类(政治权谋向)**: 力量体系弱化,重点在异世界宫廷/贵族间的文化冲突与外交博弈,力量仅作背景
  - **DE类(反向传送)**: 异世界生物/角色来到地球,世界设定颠倒,重点在「反向文化冲击」

- 允许新增:
  - 作者可自定义世界规则(如魔法消耗寿命、无魔法世界、现代科技异世界)
  - 拆书时发现的新设定(如「系统」变体「面板」、异世界有地球文明遗迹)可挂入本分节

### 智能体派生提示
- 本流派生成智能体时: 称谓/境界/物品体系参考上述设定,不要套用其他流派的体系
- 组织类实体按「组织与称谓」的称谓派生架构成员;功法类按「力量体系」的境界派生阶段;物品类按「武器与法宝」的品阶派生型号;血脉类按「血脉与体质」的等级派生
- 特别提示: 异世界来客的「地球知识/技能」是核心资产,生成智能体时需明确其「可转化技能列表」,并设置「文化冲突风险点」,确保「现实世界技能应用」和「文化适应」成为剧情驱动引擎,而非单纯战斗升级
