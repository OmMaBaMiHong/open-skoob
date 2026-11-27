---
id: "genre-tower-climber"
name: "爬塔流"
description: 逐层登塔 · 一层一个独立世界：过试炼、获能力、逐层登顶，层间难度可见升级、赌注透明
whenToUse: 一层一个独立世界：过试炼、获能力、逐层登顶，层间难度可见升级、赌注透明
triggers: ["爬塔流"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 爬塔流 流派设定

---
name: 爬塔流
id: tower-climber
category: fantasy
language: en
chapterTypes: ["Floor Challenge", "Progression", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: true
eraResearch: false
pacingRule: "Each floor arc spans 3-8 chapters: introduction, exploration, confrontation, advancement. Difficulty must escalate visibly between floors."
satisfactionTypes: ["Floor Cleared", "Boss Defeated", "New Ability Gained", "Floor Secret Discovered", "Rival Surpassed", "Summit Progress"]
auditDimensions: [1,2,3,4,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Floors that are cosmetic reskins of each other — each floor must present materially different challenges
- Floor difficulty that doesn't escalate predictably — readers must understand power requirements
- No clear summit goal — readers need to know what success at the top looks like
- Horizontal progression (going sideways) instead of vertical climbing
- Skipping floors without earned justification
- Boss fights that are won through deus ex machina instead of preparation and growth

## Floor Design Rules

- Each floor must introduce a distinct biome, challenge type, or rule set
- Floor transitions are natural progression checkpoints — use them for stat gains, ability unlocks, or narrative reveals
- Environmental detail matters: readers experience each floor as a new world
- Floor bosses or trials must test something the climber learned on that floor
- Difficulty tiers should be transparent to readers — they should anticipate what the next floor demands
- Allow brief rest/preparation between floors for character moments and strategic planning

## Pacing Guidance

- Floor introduction: establish new environment, threats, and rules (1-2 chapters)
- Exploration and problem-solving: MC adapts to floor's unique challenges (1-3 chapters)
- Confrontation: floor boss, puzzle, or trial that tests everything learned (1-2 chapters)
- Advancement: reward, brief respite, foreshadowing of next floor (0.5-1 chapter)
- Early floors move fast (2-3 chapters each) to hook readers with progression
- Later floors slow down (5-8 chapters) as complexity and stakes increase
- The summit should feel like a destination worth the climb — seed hints about what awaits throughout

## 原始流派参数

```yaml
id: tower-climber
name: 爬塔流
category: fantasy
badge: Ascend the Tower
summary: Each floor is a distinct world with escalating difficulty; the climber conquers trials, gains new abilities and rises toward a summit destination with visible, transparent stakes.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: escalating tension with climactic floor transitions
innerRatio: 0.2
styleProfile:
  languageStyle: vivid
  rhetoricPreference:
    - sensory_detail
    - foreshadowing
    - escalation
  sentenceLength: medium
  dialogueStyle: natural
  descriptionDensity: rich
  actionDetailLevel: detailed
openingPattern:
  - Enter the tower through its gate and establish the new floor's biome, threats and rules
  - Make difficulty tiers transparent so readers can anticipate what the next floor demands
  - Seed hints about the summit so the climb feels like a destination worth reaching
chapterRecipe:
  - Floor Challenge
  - Progression
  - Setup
  - Transition
  - Payoff
satisfactionPoints:
  - Floor Cleared
  - Boss Defeated
  - New Ability Gained
  - Floor Secret Discovered
  - Rival Surpassed
  - Summit Progress
antiPatterns:
  - Floors that are cosmetic reskins of each other — each must present materially different challenges
  - Floor difficulty that doesn't escalate predictably
  - No clear summit goal — readers need to know what success at the top looks like
  - Horizontal progression instead of vertical climbing
  - Skipping floors without earned justification
  - Boss fights won through deus ex machina instead of preparation and growth
chapterDirectives:
  - "Spend 1-2 chapters establishing the floor, then escalate to a confrontation that tests what was learned"
  - "Use each floor transition for stat gains, ability unlocks, or narrative reveals"
  - "Keep early floors fast (2-3 chapters) and slow later floors (5-8) as complexity rises"
  - "Give brief rest between floors for character moments and strategic planning"
  - "Make the floor boss or trial test something learned on that specific floor"
contractPatch:
  hook: Every floor must escalate visibly and give a distinct challenge
  pacing: Floor arcs of 3-8 chapters — introduction, exploration, confrontation, advancement
  memoryFocus:
    - current floor and rank
    - abilities unlocked
    - floor rules
    - summit clues
    - rival progress
mixableWith:
  - litrpg
  - progression
  - dungeon-core
  - horror
representativeWorks:
  - title: Tower of God
    author: SIU
    year: "2010"
  - title: Solo Leveling
    author: Chugong
    year: "2016"
  - title: Is It Wrong to Try to Pick Up Girls in a Dungeon?
    author: Fujino Omori
    year: "2013"
tagParams:
  - third-person limited
  - wave pacing
  - vivid
  - "20%"
```

## 世界基础设定

### 力量体系
- **境界/等级完整谱系**（楼层阶梯制）：每层塔赋予攀登者对应「阶位」，以塔内生态能量淬炼身心。从低到高全列：
  - **第1阶·凡足**：初入塔者，仅能承受第一层环境压力，身体强化有限，感知略微敏锐。
  - **第2阶·铁躯**：肌肉密度与骨骼强度显著提升，可抵御普通刀剑与极端温度，初步适应二层生态。
  - **第3阶·灵觉**：开启第六感，能感知塔内能量流动与隐藏陷阱，对危险有预判，可驾驭简单环境元素。
  - **第4阶·驭能**：可吸收塔内生态能量（如火焰、寒冰、雷电）转化为自身攻击或防御，开始形成个人战斗风格。
  - **第5阶·领域**：展开半径数米的个人领域，领域内规则由攀登者定义（如重力加倍、时间减缓），可压制低阶对手。
  - **第6阶·破界**：领域扩展至百米，可短暂撕裂塔内空间进行位移或召唤，开始触及塔的「规则层」。
  - **第7阶·规则编织**：理解并局部修改塔内物理法则（如改变重力方向、冻结火焰燃烧条件），战斗方式从能量对抗转为规则博弈。
  - **第8阶·塔心共鸣**：与塔的核心意识产生共鸣，可调动整层塔的生态力量为己用，几乎为层内无敌存在。
  - **第9阶·半神之躯**：身体半能量化，常规物理攻击无效，可短暂脱离塔的束缚在塔外活动，寿命大幅延长。
  - **第10阶·塔主/登顶者**：完全掌控整座塔的规则与能量，可决定塔的开放与封闭，拥有创造新楼层的能力，被视为行走的天灾。
- **常见变体**：
  - **AB类（层数限定）**：塔有固定层数（如99层、108层），阶位与层数一一对应，登顶即巅峰；若塔有隐藏层（如第0层、负层），则存在「超越塔主」的隐藏阶位。
  - **CD类（星级制）**：每层塔内部再分星级（1星~5星），攀登者需在层内完成特定试炼集满星数才能晋升下一阶，同阶位内实力差距极大。
- **晋升方式**：每层塔的「守关试炼」（Boss战、谜题、生存时限）通过后，塔自动灌注能量淬体，完成阶位跃迁；若失败可重试，但每次失败会留下「塔痕」（身体或精神上的永久损伤，累积过多将无法晋升）。部分楼层提供「跳阶挑战」（高风险高回报），但失败代价为阶位倒退。

### 武器与法宝
- **品阶完整谱系**（从低到高全列）：
  - **凡器**：塔外普通金属打造的武器，对低阶攀登者有效，进入3阶以上战斗几乎无用。
  - **层铸器**：以塔内特定层数的生态材料铸造（如火鳞铁、冰晶石），自带一层生态属性（火焰、寒冰、毒素等），是攀登者主流装备。
  - **塔灵器**：由塔的「灵性碎片」注入武器而成，拥有微弱自我意识，可随持有者阶位提升而成长（形态变化、属性增强）。
  - **规则器**：蕴含着某一层塔的「规则片段」（如重力规则、时间流速规则），激活后可在小范围内改写物理法则，极其稀有，通常为高阶攀登者（6阶以上）的底牌。
  - **塔心器**：与塔的核心能量直接相连的武器，可调动整层塔的生态力量（如召唤整层火焰风暴），全塔仅存数件，是塔主级强者的象征。
  - **超塔神器**：不属于任何塔的产物，可能是远古文明遗物或塔外世界的神器，拥有独立于塔体系的规则，能对塔主造成威胁，传说级存在。
- **常见类别**（按用途全列）：
  - **攻击类**：斩塔刃（层铸器，可吸收层内能量强化斩击）、规则矛（规则器，投掷后小范围冻结时间）。
  - **防御类**：层壁盾（层铸器，展开后形成生态能量护盾）、塔心甲（塔心器，可短暂免疫层内规则伤害）。
  - **辅助类**：塔图罗盘（层铸器，显示当前层的地图与Boss位置）、阶位增幅戒（塔灵器，战斗时短暂提升一阶实力，有冷却时间）。
  - **空间类**：层跃符（凡器，在已通关的楼层间传送）、塔门钥匙（规则器，可开启隐藏楼层或跳过一层，每塔仅一把）。
  - **契约类**：塔兽契约环（层铸器，与层内生态生物签订契约，可召唤助战）、规则契约书（规则器，与塔本身签订临时协议，获得特定层内的增益）。
- **变体**：部分塔以「科技武器」替代——如外骨骼装甲（对应层铸器）、能量炮（对应塔灵器）、纳米修复系统（对应辅助类）；部分塔以「生物共生体」替代——如寄生兽、共生植物，品阶对应共生体的进化阶段。

### 功法与术法
- **体系分类**（按类型全列）：
  - **心法类**：塔内冥想与呼吸法，用于吸收生态能量淬体、稳定阶位、恢复体力（如「层息术」「塔脉冥想」）。
  - **术法类**：基于生态能量的攻击/防御技能，每层塔的生态属性决定可学习的术法类型（如火层学火焰术、冰层学冰霜术）。
  - **秘术类**：消耗大量能量或生命力换取爆发力（如「燃阶秘术」——短暂提升两阶但战后虚弱一周）。
  - **身法类**：塔内移动技巧，用于规避陷阱、追击敌人（如「层影步」——在楼层阴影间瞬移）。
  - **阵法类**：利用塔内能量节点布置阵图，用于防御、困敌或增幅（如「聚能阵」「困兽阵」）。
  - **锻造/炼金类**：制作层铸器、药剂、陷阱（如「层火淬炼术」「塔兽药剂学」）。
  - **契约类**：与塔兽或塔灵签订契约的仪式与运用（如「塔兽共鸣术」）。
- **传承方式**（全列）：
  - **塔内石碑**：每层塔的隐藏区域刻有功法，需完成解谜或击败隐藏Boss解锁。
  - **师徒口传**：高阶攀登者收徒，一对一传授经验与功法，需拜师仪式。
  - **塔灵灌输**：通过塔的「灵性碎片」直接注入知识，但可能造成精神过载。
  - **战利品记录**：击败Boss或敌对攀登者后，从其遗物中获取功法卷轴或记忆碎片。
  - **塔外学院**：塔外世界设有攀登者学院，教授基础功法与塔内生存知识，但高阶功法仍需塔内获取。
  - **系统灌输**：部分攀登者拥有「系统面板」，可完成任务或消耗点数直接学习功法（变体设定）。
- **典型功法**：
  - 心法类：「层息术」（每层塔的呼吸节奏不同，需重新适应）、「塔脉冥想」（与塔的能量脉动同步，加速恢复）。
  - 术法类：「火层爆炎」（火属性范围攻击）、「冰层霜缚」（冰属性控制技能）。
  - 秘术类：「燃阶秘术」（燃烧阶位换取力量）、「塔痕逆转」（将塔痕转化为临时能量）。
  - 身法类：「层影步」（阴影间瞬移）、「塔壁行者」（在垂直墙面奔跑）。
  - 阵法类：「聚能阵」（聚集层内能量）、「困兽阵」（限制Boss移动）。

### 血脉与体质
- **血脉等级完整谱系**（从低到高全列，至少5级，每级特征与觉醒条件）：
  - **凡血**：普通人类血脉，无特殊能力，觉醒条件为无（所有攀登者起点）。
  - **塔裔血**：祖先曾登顶过塔，血脉中残留塔的印记，觉醒条件为首次进入塔内时自动激活，特征为对塔内能量亲和度略高，恢复速度+10%。
  - **层兽血**：祖先与塔兽混血，觉醒条件为在特定楼层（如兽层）受到致命伤后幸存，特征为获得该层兽类的部分形态（如利爪、鳞片、夜视），可随阶位提升强化。
  - **规则血**：祖先曾掌握某层规则并刻入血脉，觉醒条件为在对应规则层（如重力层）承受极限压力，特征为天生对该规则免疫并可小范围操控（如重力血——可改变自身重力方向）。
  - **塔灵血**：祖先与塔的核心灵性融合，觉醒条件为在塔心层（第8层以上）与塔灵共鸣，特征为可与塔进行心灵沟通，调用塔的生态能量，甚至短暂控制塔兽。
  - **神塔血**：传说中塔主与塔完全融合后的后代，觉醒条件为在登顶成功后接受塔的「最终洗礼」，特征为半能量化体质、寿命大幅延长、可创造微型塔领域，全塔仅存一脉。
- **特殊体质**（至少5种，每种一句特征，注明可扩展）：
  - **无痕体**：不会留下塔痕，可无限次挑战失败，但晋升速度较慢（可扩展：部分无痕体可吸收他人塔痕）。
  - **层语者**：天生能听懂塔兽语言，可与塔兽交流甚至结盟（可扩展：可解读塔内石碑的隐藏文字）。
  - **能量虹吸体**：战斗中可吸收敌方术法能量转化为自身体力（可扩展：吸收过量可能能量暴走）。
  - **塔图记忆体**：过目不忘塔内地图与陷阱位置，可绘制精确塔图（可扩展：可预知隐藏楼层入口）。
  - **双生体**：拥有两个灵魂（或人格），可同时修炼两种心法，战斗时切换形态（可扩展：双生体可分裂为两个实体）。
- **变体**：若塔设定为「科技流」——以「基因改造」替代血脉（凡体/强化体/改造体/半机械体/完全体），以「义体植入」替代体质（如光学义眼、动力臂）；若塔设定为「纯技巧流」——无血脉体系，以「天赋技能」替代（如战斗直觉、空间感知），体质类改为「技能树分支」。

### 组织与称谓
- **势力类型**（该流派会出现的全部组织类型）：
  - **攀登者公会**：塔外最大组织，负责登记攀登者、发布任务、维护塔外秩序。
  - **塔内势力**：在特定楼层扎根的团体，控制该层的资源与安全区（如「火层议会」「冰层猎团」）。
  - **学院**：塔外或塔内设立的培训机构，培养新人攀登者。
  - **家族**：以血脉或阶位传承的攀登者家族，控制部分楼层资源。
  - **教派**：崇拜塔或塔主的宗教团体，拥有独特仪式与禁忌。
  - **商会**：经营塔内物资交易、层铸器买卖的组织。
  - **探险队**：临时或长期的攀登者小队，以攻略特定楼层为目标。
  - **塔主卫队**：登顶者直属武装力量，维护塔的秩序。
  - **隐藏组织**：如「塔痕收集者」（以收集他人塔痕为乐的邪恶组织）、「塔外解放阵线」（试图摧毁塔的组织）。
- **称谓体系**（每种组织类型的完整称谓）：
  - **攀登者公会**：会长→副会长→长老→执事→分会长→公会骑士→普通成员→新人。
  - **塔内势力**：领主（控制该层）→副领主→守卫长→精英守卫→守卫→依附者。
  - **学院**：院长→副院长→教授→讲师→导师→高级学员→学员→预备生。
  - **家族**：家主→长老→嫡系子弟→旁系子弟→客卿→家臣→仆从。
  - **教派**：大主教→主教→祭司→护法→圣女/圣子→信徒。
  - **商会**：总会长→分会长→主管→商人→学徒。
  - **探险队**：队长→副队长→主力队员→后勤队员→临时队员。
  - **塔主卫队**：卫队长→副卫队长→精英卫士→卫士。
  - **隐藏组织**：首领→核心成员→外围成员→线人。
- **变体**：若塔设定为「竞技流」——以「战队」替代探险队（队长/副队长/核心选手/替补），以「联赛联盟」替代公会；若塔设定为「国家流」——以「王国」替代公会（国王/贵族/骑士/平民），塔内楼层视为领地。

### 人文环境
- **社会结构**：
  - **阶层划分**：塔外世界以「阶位」为尊，高阶层攀登者享有特权（如免税、优先进入塔的通道）；塔内则以「楼层控制权」划分势力，控制高层的势力拥有话语权。
  - **势力格局**：攀登者公会维持塔外秩序，塔内势力各自为政，家族与教派争夺资源，隐藏组织暗中活动。
  - **生存法则**：塔内弱肉强食，但禁止在安全区（每层设有安全区）内战斗；塔外有法律约束，但高阶层者可通过「决斗」解决争端。
  - **货币与资源体系**：塔外使用通用货币（金币），塔内使用「层晶」（每层塔产出的能量结晶，可用于锻造、修炼、交易）；高阶层攀登者可兑换「塔灵币」（塔灵认可的货币，用于购买稀有功法）。
- **地理与场景**（至少4个，每个一句）：
  - **塔外之城**：围绕塔基建立的巨型城市，是攀登者的起点与补给站，充满酒馆、拍卖行与公会大厅。
  - **塔门广场**：塔的入口，每日有大量攀登者聚集，塔门会按阶位开放不同层数的入口。
  - **安全区**：每层塔内设有安全区，是攀登者休息、交易、组队的唯一安全地点，通常由该层势力控制。
  - **层间裂缝**：楼层之间的连接通道，充满空间乱流，是伏击与遭遇战的高发区。
  - **隐藏楼层**：不在常规塔图上的楼层，通常藏有稀有功法或神器，但极度危险。
  - **塔顶神殿**：登顶者才能进入的圣地，据传是塔的核心意识所在地，也是最终试炼的舞台。
- **文化与氛围**：
  - **价值观**：崇尚「攀登精神」——勇气、毅力、智慧被视为最高美德；鄙视「塔外安逸」——不攀登者被视为懦弱。
  - **禁忌**：禁止在塔内杀害非敌对攀登者（会被塔标记为「罪人」，受到塔兽追杀）；禁止破坏塔的结构（会被塔直接驱逐）。
  - **时代背景**：塔的存在已千年，塔外世界依赖塔的产出（层晶、功法、神器）维持文明，但塔的来历成谜——是远古文明的遗产？还是外星入侵的通道？或是某种试炼场？这一谜团是故事的核心悬念之一。

### 变体与扩展
- **本流派的AB类/CD类常见变体**（2-3个，各一句差异）：
  - **AB类·无限塔**：塔的层数无限，登顶者从未出现，攀登者追求的是「尽可能深入」，每层难度指数级上升，适合长篇连载。
  - **CD类·塔内时间流速不同**：每层塔的时间流速不同（如第1层1天=塔外1天，第10层1天=塔外1年），攀登者需权衡时间成本，适合时间管理型剧情。
  - **CD类·塔是活的**：塔是一个有自我意识的生物，楼层会自行演化，攀登者的行为会影响塔的「情绪」，适合探索与解谜型剧情。
- **允许新增**：作者可自定义设定——如塔的来历、登顶后的世界、塔内隐藏的文明等；拆书时发现的新设定（如塔兽的种族体系、塔内NPC势力）可挂入本分节。

### 智能体派生提示
- **本流派生成智能体时**：称谓/境界/物品体系参考上述设定，不要套用其他流派的体系。
- **组织类实体**：按「组织与称谓」的称谓派生架构成员——如公会会长、火层领主、学院教授。
- **功法类**：按「力量体系」的境界派生阶段——如「第3阶·灵觉」对应的功法为「灵觉层术法」。
- **物品类**：按「武器与法宝」的品阶派生型号——如「层铸器·火鳞剑」「规则器·重力环」。
- **血脉类**：按「血脉与体质」的等级派生血脉——如「塔裔血·火层亲和」「规则血·重力操控」。
