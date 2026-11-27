---
id: "genre-sci-fi"
name: "科幻"
description: 科技星海 · 科技驱动一切冲突：探索、发现与星际政治博弈，奇观不破已立规则，每个突破带出新限制
whenToUse: 科技驱动一切冲突：探索、发现与星际政治博弈，奇观不破已立规则，每个突破带出新限制
triggers: ["科幻"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 科幻 流派设定

---
name: 科幻
id: sci-fi
category: scifi
language: en
chapterTypes: ["Exploration", "Combat", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: false
eraResearch: true
pacingRule: "Worldbuilding emerges through action, not exposition. Tech reveals tied to plot-critical moments. Political/exploration arcs alternate with action every 2-4 chapters."
satisfactionTypes: ["Discovery", "Tech Breakthrough", "Political Victory", "First Contact", "Mystery Solved", "Survival Against Odds"]
auditDimensions: [1,2,3,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Tech rules changing to serve plot convenience — once physics/tech is established, it must stay consistent
- Technology solving everything — every tech must have limitations; introduce problems tech cannot fix (corruption, emotion, human greed)
- Info-dumping science/tech explanations outside of plot-critical moments
- Ignoring logical consequences of technology — FTL, AI, biotech all have societal implications
- Hand-waving hard-science concepts in hard sci-fi without clear intent to treat science as soft
- Characters behaving as if from present day when story is set centuries ahead — cultural/linguistic adaptation matters

## Tech Consistency Rules

- Every technology must have defined limitations and side effects
- New technologies create new problems — they don't just solve old ones
- If the story uses FTL, hyperdrives, or teleportation, establish rules and stick to them
- Hard sci-fi: explain the science, make it plausible, build consequences. Readers will check
- Space opera: science can be soft, but internal rules must be consistent across the narrative
- Show technology through character interaction, not textbook entries
- Era research required: reference real science correctly, extrapolate plausibly

## Pacing Guidance

- Hard sci-fi: logical problem-solving drives pacing — each chapter should advance understanding or create new constraints
- Space opera: epic scale requires political/interpersonal arcs between action sequences
- Exploration chapters establish wonder and worldbuilding through character experience
- Political complexity: factions with competing interests, diplomacy alongside combat
- Tech reveals at plot-critical moments only — never dump specs for their own sake
- Action scenes grounded in established physics/tech rules — no surprise capabilities
- Settings spanning star systems need clear spatial orientation for readers

{"action": "append_design", "args": {"design": "

## 原始流派参数

```yaml
id: sci-fi
name: 科幻
category: scifi
badge: Tech & Cosmos
summary: Science and technology drive every conflict — exploration, discovery, and political struggle across the stars. Wonder stays consistent with rules; every breakthrough creates new limits.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: wonder and discovery alternating with tension and consequence
innerRatio: 0.2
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
  - Open on a discovery, anomaly, or tech test that raises a question
  - Establish the tech rules and the exploration/political stakes early
  - Show the world through a character's lived experience, not exposition
chapterRecipe:
  - Exploration or problem setup
  - Tech or science reveal tied to plot
  - Complication from the technology's limits
  - Political or exploration arc advancement
  - Payoff or a new constraint
satisfactionPoints:
  - Discovery
  - Tech Breakthrough
  - Political Victory
  - First Contact
  - Mystery Solved
  - Survival Against Odds
antiPatterns:
  - Tech rules changing to serve plot convenience
  - Technology solving everything
  - Info-dumping science outside plot-critical moments
  - Ignoring logical consequences of technology
  - Characters behaving as if from the present day
chapterDirectives:
  - "Give every technology defined limitations and side effects"
  - "Reveal tech only at plot-critical moments, never to dump specs"
  - "Introduce problems technology cannot fix — corruption, emotion, greed"
  - "Keep FTL, AI, and biotech rules consistent once established"
  - "Ground action in established physics and tech rules"
  - "Alternate political/exploration arcs with action every 2-4 chapters"
contractPatch:
  hook: Every tech reveal must create a new constraint or complication
  pacing: Exploration → tech reveal → consequence → political arc
  memoryFocus:
    - established tech rules
    - faction interests
    - exploration status
    - scientific unknowns
    - character capabilities
mixableWith:
  - mecha-scifi
  - kehuan-future
  - tower-climber
representativeWorks:
  - title: Dune
    author: Frank Herbert
    year: "1965"
  - title: Foundation
    author: Isaac Asimov
    year: "1951"
  - title: The Left Hand of Darkness
    author: Ursula K. Le Guin
    year: "1969"
tagParams:
  - third-person limited
  - rhythm wave
  - modern plain
  - 20%
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系:本流派通常不设个人修炼境界,力量来源于科技水平与个人能力进阶。全谱系如下:
  - **文明等级** (卡尔达肖夫指数): 行星文明 (I型) → 恒星文明 (II型) → 星系文明 (III型) → 宇宙文明 (IV型) → 多维文明 (V型)。每级代表对能源与空间的掌控力跃升。
  - **个人能力谱系** (强化/义体/基因改造): 未强化人类 → 基因优化 (感官/体能微调) → 义体化士兵 (机械替代肢体) → 神经链接者 (脑机接口深度接入) → 基因改造者 (跨物种基因融合) → 意识上传者 (数字化存在) → 奇点超越者 (人机融合/量子意识)。每级特征:从物理极限突破到信息态存在。
- 常见变体:
  - **AB类 (异能觉醒)**: 以“灵能/念力/超能力”为力量核心,等级从F级到S级或觉醒者→掌控者→主宰者,科技与异能并行。
  - **CD类 (纯技术流)**: 无个人强化,力量完全依赖外物(武器、机甲、战舰),等级体现为装备型号或军衔/权限等级。
- 晋升方式: 个人能力晋升需通过手术、基因药剂、神经训练或意识迭代,伴随排异反应、伦理代价或人格分裂风险;文明等级晋升依赖能源技术突破(如戴森球建造、反物质掌控)。

### 武器与法宝
- 品阶完整谱系: 常规武器 → 能量武器 → 高斯/电磁武器 → 等离子武器 → 反物质武器 → 奇点武器 → 维度武器。每级破坏力与科技含量递增。另设**个人装备品阶**: 制式装备 → 精工装备 → 原型机 → 定制旗舰级 → 文明遗产/外星科技。
- 常见类别: 按用途全列:
  - **攻击类**: 脉冲步枪、轨道炮、纳米虫群
  - **防御类**: 能量护盾、自适应装甲、偏导场
  - **辅助类**: 智能纳米修复装置、全息战术地图、重力操控器
  - **空间类**: 曲率引擎、星门发生器、空间折叠舱
  - **契约/控制类**: 神经控制芯片、AI共生体、基因锁
- 变体: 常见替换体系为“灵能法器”(将科技武器赋予意识或异能驱动)或“生化武器”(活体武器、基因兽)。

### 功法与术法
- 体系分类: 按类型全列:
  - **科技体系**: 黑客技术 (代码入侵)、工程学 (建造/修复)、生物科技 (基因编辑/医疗)、能量操控 (反应堆/护盾调校)
  - **异能体系** (若存在): 念动力、预知、精神感应、元素操控、时空扭曲
  - **战术体系**: 舰队指挥、单兵作战术、渗透/谍报、外交谈判
  - **生产体系**: 资源采集、制造工艺、能源提炼
- 传承方式: 全列: 军事学院/大学、导师制 (资深者带新人)、数据库/知识库下载、AI教学、实战经验传承、基因记忆遗传 (若存在异能)。
- 典型功法: 黑客技术→“冰墙协议”(入侵防御系统); 舰队指挥→“蜂群战术算法”; 异能→“量子感知术”(预判弹道)。

### 血脉与体质
- 血脉等级完整谱系: 本流派以“基因纯度/改造等级”替代血脉,谱系如下:
  - **自然人类 (基线)**: 无改造,特征为纯天然但脆弱。
  - **基因优化者 (G1-G3)**: 去除遗传病、微调体能/智力,特征为“完美基础”。
  - **义体强化者 (C1-C5)**: 机械替代率0%-90%,特征为力量/速度提升但依赖维护。
  - **基因改造者 (B1-B4)**: 植入动物/植物/外星基因,特征为获得特殊能力但伴随排异或兽化风险。
  - **纳米共生体 (N1-N3)**: 体内纳米机器人,特征为自愈/环境适应,但可能被黑客入侵。
  - **意识数字化 (D1-D2)**: 意识上传至网络,特征为永生但失去肉体感知。
- 特殊体质: 常见特殊体质全列 (至少5种):
  - **量子纠缠体质**: 能瞬间同步远距离信息,但易受量子干扰。
  - **真空适应体**: 无需宇航服在太空生存,但代谢极快。
  - **AI亲和体**: 与人工智能无缝交互,但有被AI操控风险。
  - **时间感知体**: 能感知时间流速异常,但长期处于慢动作世界。
  - **能量导体**: 直接吸收/释放能量,但易过载自毁。
  - 可扩展: 作者可自定义外星基因、病毒变异等新体质。
- 变体: 若流派为“纯科技无强化”,则血脉体系以“社会阶层/基因特权”为主(如基因贵族vs自然贫民),替代上述强化谱系。

### 组织与称谓
- 势力类型: 该流派会出现的**全部**组织类型:
  - **政府/联邦**: 行星政府、星际联邦、帝国
  - **军事组织**: 舰队、特种部队、星际陆战队
  - **企业/公司**: 巨型企业 (如武器制造商、生物科技公司)、商业联盟
  - **科研机构**: 科学院、实验室、智库
  - **地下组织**: 反抗军、黑客集团、走私团伙
  - **宗教/教派**: 科技崇拜教、外星信仰
  - **AI/数字实体**: 超级AI、虚拟国家、数字意识集合体
- 称谓体系: 每种组织类型的完整称谓:
  - **政府/联邦**: 总统/首相、议员、部长、州长、行星总督、星际大使
  - **军事组织**: 元帅、上将、舰队司令、舰长、指挥官、士兵
  - **企业/公司**: CEO、董事会主席、部门主管、项目负责人、研究员、员工
  - **科研机构**: 首席科学家、院士、研究员、实验室主任、助理
  - **地下组织**: 领袖、联络人、黑客、特工、线人
  - **宗教/教派**: 大主教、先知、祭司、信徒
  - **AI/数字实体**: 核心、节点、化身、守护者
- 变体: 常见替代称谓如“执政官、大统领、企业领主、技术贤者”等,可基于政治体制调整。

### 人文环境
- 社会结构: 完整描述:
  - **阶层**: 技术精英 (科学家/工程师) 处于顶端; 企业高管与政治人物并列; 普通劳动者/服务者; 底层“无用阶级” (被AI替代者)。基因/义体强化者可能形成新贵族。
  - **势力格局**: 多极并存——星际联邦与巨型企业争夺资源,地下组织与AI实体暗中博弈,外星文明若存在则构成外部压力。
  - **生存法则**: 知识和技术即权力; 数据是货币; 信息战无处不在; 道德在生存压力下弹性化。
  - **货币与资源体系**: 信用点/数字货币为主流; 稀有资源如反物质、外星矿物、基因样本成为硬通货; 数据权限等级决定社会地位。
- 地理与场景: 典型地点全列 (至少4个):
  - **轨道城市**: 环绕行星的巨型空间站,商业与政治中心。
  - **殖民星球**: 边缘星系的拓荒世界,环境严酷,法律松弛。
  - **地下穹顶城**: 地表被污染或荒芜后,人类移居地下的封闭城市。
  - **巨型企业总部**: 摩天楼或太空工厂,安保严密,内部自成生态。
  - **数据虚空**: 网络空间的虚拟世界,黑客与AI的战场。
- 文化与氛围: 价值观——理性主义与功利主义主导,但怀旧复古文化(如对地球时代的向往)作为暗流; 禁忌——质疑科技至上论、讨论AI权利、提及旧时代宗教; 时代背景——若为近未来,强调气候危机与资源枯竭; 若为远未来,强调星际扩张与身份认同危机。

### 变体与扩展
- 本流派的 AB 类/CD 类常见变体:
  - **AB类 (赛博朋克)**: 近未来、巨型企业统治、义体与黑客文化,氛围压抑。
  - **CD类 (太空歌剧)**: 远未来、星际帝国与外星文明、英雄主义叙事,科技软设定。
  - **额外变体 (后启示录科幻)**: 文明崩溃后科技遗迹探索,强调生存与重建。
- 允许新增: 作者可自定义科技规则、社会制度、外星种族;拆书时发现的新设定(如“时间循环科技”“意识克隆”)可挂入本分节。

### 智能体派生提示
- 本流派生成智能体时: 称谓/等级/物品体系参考上述设定,不要套用其他流派的体系。
- 组织类实体按「组织与称谓」的称谓派生架构成员; 技术/能力类按「力量体系」的等级派生阶段; 物品类按「武器与法宝」的品阶派生型号; 基因/强化类按「血脉与体质」的等级派生改造程度。
