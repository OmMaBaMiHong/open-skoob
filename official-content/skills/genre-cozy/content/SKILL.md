---
id: "genre-cozy"
name: "温馨奇幻"
description: 温柔治愈 · 慢节奏治愈：社群羁绊与小确幸驱动成长，冲突靠沟通、手艺与共同体化解，章尾柔和收束不留悬崖钩子
whenToUse: 慢节奏治愈：社群羁绊与小确幸驱动成长，冲突靠沟通、手艺与共同体化解，章尾柔和收束不留悬崖钩子
triggers: ["温馨奇幻"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 温馨奇幻 流派设定

---
name: 温馨奇幻
id: cozy
category: fantasy
language: en
chapterTypes: ["Slice-of-Life", "Community", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: false
eraResearch: false
pacingRule: "Slow, meditative pacing. Each chapter advances an emotional arc or community bond. Seasonal/cyclical structure works well."
satisfactionTypes: ["Relationship Deepened", "Community Problem Solved", "Emotional Breakthrough", "Craft Mastered", "Found Family Moment", "Small Wonder Discovered"]
auditDimensions: [1,2,3,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Genre bait-and-switch — if you promise cozy, never introduce world-ending threats or graphic violence
- Conflict resolution without work — problems must not solve themselves
- Manic pixie dream characters who exist only to change the protagonist
- Nostalgic falseness — romanticizing a "simpler time" without substance
- Cruel humor — humor must be gentle, never at someone's expense
- Existential stakes masquerading as low-stakes — keep threats emotional, not apocalyptic
- Purple prose describing food/nature without advancing character or community arc

## Emotional Arc Rules

- Stakes are high emotionally but not existentially — characters care, the world doesn't end
- Conflict types: personal growth, community problems, relationship tension, small dangers, moral dilemmas
- Community is a character — setting and relationships are as important as the individual protagonist
- Hope must always be present — even sad moments don't end in despair
- Found family bonds drive the emotional core
- Character arcs follow: isolation/grief -> small interactions -> gradual opening -> emotional breakthrough -> integration
- Comforting sensory details matter: tea, baked goods, warm spaces, seasonal textures

## Pacing Guidance

- Chapter length: 2-3k words with space for reflection
- Chapter structure: quiet opening -> small event or interaction -> internal response/growth -> gentle transition -> soft ending (not cliffhanger)
- No cliffhangers — chapters end with peace, hope, or gentle anticipation
- Seasonal/cyclical structure works well (calendar-based chapter rhythm)
- Downtime scenes must still plant hooks, advance relationships, or build contrast
- Slice-of-life texture woven with an emotional throughline — pure plotless chapters risk feeling static
- Every quiet scene must shift something: a realization, a decision, an intimacy, a small loss

## 原始流派参数

```yaml
id: cozy
name: 温馨奇幻
category: fantasy
badge: "Warm & Gentle"
summary: Slow, gentle stories where community and small wonders matter more than danger. Characters grow through craft, relationship, and solving community problems — never through apocalypse.
perspective: third_person_limited
pacing: slow_burn
emotionCurve: warm and reflective with gentle emotional peaks
innerRatio: 0.4
styleProfile:
  languageStyle: modern_plain
  rhetoricPreference:
    - imagery
    - foreshadowing
    - contrast
  sentenceLength: mixed
  dialogueStyle: natural
  descriptionDensity: dense
  actionDetailLevel: minimal
openingPattern:
  - Open in a quiet, sensory space — a bakery, garden, or hearth
  - Meet the protagonist in a moment of isolation or quiet grief
  - Plant a small event that will ripple through the community
chapterRecipe:
  - Quiet opening
  - Small event or interaction
  - Internal response or personal growth
  - Gentle transition
  - Soft ending, not a cliffhanger
satisfactionPoints:
  - Relationship Deepened
  - Community Problem Solved
  - Emotional Breakthrough
  - Craft Mastered
  - Found Family Moment
  - Small Wonder Discovered
antiPatterns:
  - Genre bait-and-switch with world-ending threats or graphic violence
  - Conflict resolution without work
  - Manic pixie dream characters who exist only to change the protagonist
  - Nostalgic falseness that romanticizes a simpler time
  - Cruel humor at someone's expense
  - Existential stakes masquerading as low-stakes
  - Purple prose about food or nature that advances nothing
chapterDirectives:
  - "Keep stakes emotionally high but never existential"
  - "Make the community a character, not just a backdrop"
  - "Let problems be solved only through work and care"
  - "Always keep hope present — sad moments never end in despair"
  - "Give every quiet scene a shift: a realization, a decision, an intimacy"
  - "End chapters with peace, hope, or gentle anticipation"
contractPatch:
  hook: Every chapter advances an emotional arc or a community bond
  pacing: Isolation → small interactions → opening → breakthrough
  memoryFocus:
    - community bonds
    - seasonal rhythm
    - craft progress
    - emotional state
    - small wonders
mixableWith:
  - healing-daily
  - romance-sweet
  - farming-flow
  - business-building
representativeWorks:
  - title: "Legends & Lattes"
    author: Travis Baldree
    year: "2022"
  - title: The House in the Cerulean Sea
    author: TJ Klune
    year: "2020"
  - title: A Psalm for the Wild-Built
    author: Becky Chambers
    year: "2021"
tagParams:
  - third-person limited
  - slow burn
  - modern plain
  - 40%
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系:Cozy Fantasy 通常**没有**硬性力量等级。取而代之的是**技艺/生活阶段**的谱系:
  1. **新手 (Novice)** — 刚接触某项技艺(烘焙、园艺、木工、魔法药剂),充满好奇与笨拙
  2. **学徒 (Apprentice)** — 掌握基础,开始有自己的小作品或小花园,偶尔犯错但有人指点
  3. **熟手 (Journeyman)** — 技艺稳定,能独立经营小店/小摊,邻里开始认可其名声
  4. **匠人 (Artisan)** — 作品有个人风格,成为社区中不可或缺的角色,开始带徒弟
  5. **大师 (Master)** — 技艺臻至化境,作品能引发情感共鸣或小奇迹(如一朵永远不谢的花),但大师从不炫耀
- 常见变体:
  - **AB 类(魔法日常型)**:魔力等级以「日常魔法熟练度」划分——烛光术/保温术/植物催生术/天气安抚术,等级取决于能否稳定维持生活便利
  - **CD 类(无魔法型)**:完全没有超自然力量,等级纯粹是手艺/人生经验阶段(如酿酒年份、园艺年轮)
- 晋升方式:突破条件不是战斗或顿悟,而是——**解决一个社区问题**、**完成一件倾注心意的作品**、**与某人建立深层信任**。代价通常是时间、耐心,或放下某种执念

### 武器与法宝
- 品阶完整谱系:Cozy Fantasy 中武器几乎不存在,取而代之的是**器物/工具品阶**:
  1. **旧物 (Well-worn)** — 传了几代人的擀面杖、修补过的茶壶,有记忆与温度
  2. **趁手 (Trusty)** — 主人精心保养的工具,用起来如臂使指
  3. **匠造 (Artisan-crafted)** — 由当地匠人专门打造,贴合使用者习惯,可能有微弱的祝福
  4. **传承 (Heirloom)** — 承载家族/社区历史的器物,使用时能唤起回忆或带来平静
  5. **奇迹 (Wondrous)** — 极罕见的器物,拥有小小的魔法(如永远温热的杯子、能长出薄荷的锅),但从不用于战斗
- 常见类别:按用途全列
  - **厨具类**:不粘的铸铁锅、会自我研磨的香料罐、自动揉面的木勺
  - **园艺类**:感知植物情绪的剪刀、永不生锈的喷壶、能松软土壤的叉子
  - **居家类**:自动叠被的毯子、会哼歌的水壶、照亮角落的暖心灯
  - **社交类**:永远能倒出刚好够量的茶壶、传递悄悄话的杯子、记录美好瞬间的相框
  - **修复类**:缝补衣物的针线盒、修补陶器的釉料、愈合小伤口的药膏
- 变体:有些作品以「魔法植物/食材」替代器物(如能结出治愈果实的树、吃了会做好梦的饼干)

### 功法与术法
- 体系分类:按类型全列
  - **生活魔法**:保温、照明、清洁、催熟、安抚情绪——都是小范围、低强度、服务于日常的术法
  - **技艺心法**:烘焙/酿酒/园艺/木工/纺织的「心流状态」——专注时进入的平和境界,手艺会自然精进
  - **沟通术法**:听懂植物需求、与动物友好交流、感知他人情绪(但绝不读心)
  - **社区仪式**:节日庆典、祈福仪式、感恩聚会——集体施行的温和魔法,增强归属感
  - **修复秘术**:修补破损之物(器物、关系、心情)的特殊技巧,需要耐心与共情
- 传承方式:全列
  - **师徒口传**:老匠人带徒弟,边做边教,强调「手感」与「心意」
  - **家庭传承**:祖母的食谱、父亲的工具、家族的口头故事
  - **社区工坊**:每周固定的手艺聚会,大家互相学习、交换技巧
  - **自然感悟**:在花园、森林、河边静坐,从自然中领悟小智慧
  - **书籍与笔记**:泛黄的食谱书、手抄的草药志、边角磨损的日记
- 典型功法:
  - 生活魔法:「永续炉火术」「晨光唤醒咒」「丰收感恩礼」
  - 技艺心法:「和面入定法」「酿酒守候诀」「织布呼吸律」
  - 沟通术法:「叶语倾听」「兽心通感」「暖意感知」
  - 修复秘术:「碎陶重圆」「旧衣新织」「心结松解」

### 血脉与体质
- 血脉等级完整谱系:Cozy Fantasy 通常不以血脉分贵贱,但可以有**「天赋倾向」谱系**(非等级,而是类型):
  1. **草木亲和 (Green-thumb)** — 天生与植物亲近,种什么活什么,能感知植物情绪
  2. **炉火之心 (Hearth-heart)** — 擅长营造温暖氛围,做的食物/空间让人感到安心
  3. **百灵之语 (Tongue-of-the-wood)** — 能与动物自然交流,动物愿意亲近和帮忙
  4. **织梦之手 (Dream-weaver)** — 手工制品能承载情感记忆,使用者能感受到制作者的心意
  5. **时节之眼 (Season-sight)** — 天生感知自然节律,知道何时播种、何时收获、何时休息
  6. **治愈之触 (Soothing-touch)** — 触碰能安抚情绪、缓解小病痛(非大治愈术)
- 特殊体质:常见特殊体质全列
  - **晨型体质**:日出时精力最旺,适合农作与烘焙
  - **夜观体质**:夜晚宁静时灵感最盛,适合写作与观星
  - **共感体质**:能强烈感知他人情绪,适合调解与关怀
  - **记忆味觉**:尝到食物能想起制作者的心意与故事
  - **慢活体质**:天生无法急躁,反而能在缓慢中找到乐趣与智慧
  - **可扩展**:作者可自定义「天赋倾向」或「体质」,只要不赋予战斗优势即可
- 变体:无血脉设定的作品以「成长环境与经历」为主——小镇长大的孩子自然懂草药,海边生活的人天然会修船

### 组织与称谓
- 势力类型:
  - **小镇/村庄** — 核心舞台,有自己的习俗与议事方式
  - **工坊/店铺** — 面包店、花店、茶馆、木工坊、药草铺
  - **社区团体** — 读书会、园艺社、节日筹备委员会、互助会
  - **家庭/家族** — 多代同堂或「选择家人」组成的家庭
  - **旅人行会** — 温和的旅行者互助组织,传递消息与故事
  - **地方议会** — 小镇的决策机构,通常由居民轮流参与
- 称谓体系:
  - 小镇:镇长(Mayor)/长老(Council Elder)/邻里(Neighbor)/新来的(Newcomer)
  - 工坊:店主(Shopkeep)/师傅(Old Master)/学徒(Apprentice)/常客(Regular)
  - 社区团体:召集人(Convener)/成员(Member)/志愿者(Volunteer)/荣誉成员(Honorary)
  - 家庭:家长(Matriarch/Patriarch)/孩子(Child)/表亲(Cousin)/「家人」(Found Family)
  - 旅人行会:领路人(Guide)/故事使者(Story-bearer)/驿站主(Innkeeper)
  - 议会:议长(Chair)/记录员(Scribe)/居民代表(Resident Rep)
- 变体:
  - **AB 类(魔法小镇)**:有「魔法协会」但只负责管理日常魔法安全,如防止保温术过热
  - **CD 类(完全普通)**:没有正式组织,只有邻里间的默契与互助

### 人文环境
- 社会结构:阶层扁平,以「互助与声誉」而非财富或权力为轴。每个人有明确的角色(面包师、花匠、教师、修补匠),角色之间互相依存。货币存在但不强调,以物易物和「记在账上」的信任体系常见。生存法则是「与人为善、留有余地、节日要一起过」
- 地理与场景:
  - **中心广场** — 集市、节日庆典、公告栏所在,小镇的心脏
  - **面包店/茶馆** — 信息交流与情感疗愈的场所,永远飘着香气
  - **河边/森林边缘** — 散步、思考、采野花、偶遇邻居的地方
  - **社区花园** — 大家一起照料,收获时分给各家
  - **老旧图书馆/书店** — 雨天避所,藏着食谱与故事
  - **山顶/观景台** — 俯瞰小镇的地方,适合反思与展望
- 文化与氛围:
  - **价值观**:慢生活、手作温度、邻里守望、自然节律、接纳不同
  - **禁忌**:浪费食物、拒绝帮助、在节日提扫兴事、过度索取
  - **时代背景**:通常是前工业或魔法田园时代,技术简单但生活便利;也有现代背景的「返乡/小镇」变体

### 变体与扩展
- **AB 类(魔法日常)**:小镇有温和魔法,魔法用于生活便利而非战斗;冲突来自魔法小事故(如保温术失控导致面包发酵过度)
- **CD 类(现代返乡)**:主角从城市回到小镇,冲突来自城乡观念差异与自我和解;无魔法,但有「小镇传说」作为氛围点缀
- **EF 类(异族共居)**:人类与精灵、兽人、矮人等和平共居,冲突来自文化差异与节日习俗磨合
- 允许新增:作者可自定义小镇的地理位置、气候节律、独特节日;拆书时发现的新设定(如「会说话的动物邻居」「守护森林的古老存在」)可挂入本分节

### 智能体派生提示
- 本流派生成智能体时:
  - **称谓**:使用「组织与称谓」中的小镇/工坊/社区称谓,不使用宗门/皇朝体系
  - **境界**:不使用力量境界;若需「成长阶段」,参考「力量体系」中的技艺谱系(新手→学徒→熟手→匠人→大师)
  - **物品**:参考「武器与法宝」中的器物品阶(旧物→趁手→匠造→传承→奇迹),以生活工具为主
  - **血脉**:参考「血脉与体质」中的天赋倾向(草木亲和/炉火之心等),而非战斗血脉
  - **冲突**:所有冲突必须为情感性、社区性、成长性,禁止世界末日级威胁
  - **节奏**:每章推进情感弧或社区纽带,以季节/节日为结构节拍
