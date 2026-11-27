---
id: "genre-romantasy"
name: "奇幻言情"
description: 魔法恋曲 · 爱与魔法交织：化学反应戏每两三章一场，阶级、种族与阵营制造阻力，感情线驱动主角蜕变
whenToUse: 爱与魔法交织：化学反应戏每两三章一场，阶级、种族与阵营制造阻力，感情线驱动主角蜕变
triggers: ["奇幻言情"]
sessionKinds: ["category:novel","step:worldbuilding","capability:genre"]
promptPacks: []
toolHints: []
contextNeeds: []
---
# 奇幻言情 流派设定

---
name: 奇幻言情
id: romantasy
category: romance
language: en
chapterTypes: ["Romance", "Action", "Setup", "Transition", "Payoff"]
fatigueWords: ["delve", "tapestry", "testament", "intricate", "pivotal", "vibrant", "comprehensive", "nuanced", "embark", "foster", "underscore", "bolstered", "crucial"]
numericalSystem: false
powerScaling: false
eraResearch: false
pacingRule: "Romance beats at every act break. Chemistry scenes every 2-3 chapters. Fantasy romance: consummation at 60-75%. Romantic fantasy: romance resolution aligned with plot resolution."
satisfactionTypes: ["Chemistry Moment", "Vulnerability Shared", "Obstacle Overcome Together", "First Kiss", "Relationship Defined", "HEA/HFN Achieved"]
auditDimensions: [1,2,3,6,7,8,9,10,13,14,15,16,17,18,19,24,25,26]
---

## Genre Prohibitions

- Chemistry that isn't earned — readers must understand why characters care for each other
- Love interest who doesn't drive protagonist's transformation
- Easy romance without real conflict — tension is mandatory
- Fantasy romance without HEA/HFN ending — readers feel betrayed
- Mislabeling heat level — communicate clearly in story setup; readers self-select
- World-building that feels like afterthought to romance — setting must complicate or enable the relationship
- Love triangles dragged out without decisive resolution
- "Tell" emotions instead of showing them — inner feelings shown through action, not declaration

## Romance Rules

- Show attraction subtly: physical detail notices, lingering touches, involuntary reactions (heartbeat, breath catching)
- Banter and wit: clever dialogue showing mutual understanding and intellectual challenge
- Vulnerability moments: characters sharing weakness, fear, secrets, past trauma
- Shared goals reveal compatibility: working together toward a goal shows how the partner handles conflict
- Conflict must be real — external barriers (class, species, faction, magic) or internal barriers (fear, trust, past wounds)
- Fantasy setting complicates romance: magic bonds, soul connections, species differences, political marriages
- Action scenes show relationship dynamics — fighting together reveals trust and compatibility
- Heat level must be consistent throughout — don't escalate or pull back without narrative reason

## Pacing Guidance

- Fantasy romance: heavy romance focus early, building to consummation around 60-75%, resolution after romance established
- Romantic fantasy: romance subplot woven through action plot, key romantic moments at act breaks, romance resolution aligned with plot resolution
- Chemistry scenes every 2-3 chapters minimum — readers came for the relationship
- Sexual tension can heighten during/after action (adrenaline, relief, protective instincts)
- Break up long dialogue-heavy romance scenes with physical action or setting detail
- Enemies-to-lovers needs slow burn: opposition -> forced proximity -> grudging respect -> attraction -> surrender
- Second-chance romance: history adds depth and pain; show how characters have changed

## 原始流派参数

```yaml
id: romantasy
name: 奇幻言情
category: romance
badge: Fantasy Romance
summary: Love and magic intertwine as chemistry scenes land every few chapters, conflict grows from class, species and faction, and the relationship drives the protagonist's transformation toward an HEA/HFN.
perspective: third_person_limited
pacing: rhythm_wave
emotionCurve: rising chemistry with act-break spikes
innerRatio: 0.35
styleProfile:
  languageStyle: lyrical
  rhetoricPreference:
    - sensory_detail
    - contrast
    - foreshadowing
  sentenceLength: varied
  dialogueStyle: banter
  descriptionDensity: rich
  actionDetailLevel: moderate
openingPattern:
  - Show attraction subtly through physical detail and lingering touches, never declaration
  - Establish the barrier early — external (class, species, faction) or internal (fear, past wounds)
  - Seed the slow burn of enemies-to-lovers: opposition, then forced proximity
chapterRecipe:
  - Romance
  - Action
  - Setup
  - Transition
  - Payoff
satisfactionPoints:
  - Chemistry Moment
  - Vulnerability Shared
  - Obstacle Overcome Together
  - First Kiss
  - Relationship Defined
  - HEA/HFN Achieved
antiPatterns:
  - Chemistry that isn't earned — readers must understand why the characters care
  - Love interest who doesn't drive the protagonist's transformation
  - Easy romance without real conflict — tension is mandatory
  - Fantasy romance without HEA/HFN — readers feel betrayed
  - Mislabeling heat level — communicate it clearly and keep it consistent
  - World-building that feels like afterthought — the setting must complicate the relationship
  - Love triangles dragged out without decisive resolution
  - '"Tell" emotions instead of showing them through action'
chapterDirectives:
  - "Open with a charged first interaction that plants the barrier between the pair"
  - "Land a chemistry scene every 2-3 chapters and let action sharpen the tension"
  - "Advance the romance at every act break, not just the subplot's own beats"
  - "Reveal character through how each partner handles conflict, not through declarations"
  - "Keep heat level consistent and align the romance climax with the plot climax"
contractPatch:
  hook: Romance beats must land at every act break and drive the protagonist's transformation
  pacing: Chemistry scenes every 2-3 chapters, HEA/HFN resolution aligned with plot
  memoryFocus:
    - relationship stage
    - barrier/conflict
    - heat level
    - magic bond
    - unresolved tension
mixableWith:
  - xuanhuan
  - isekai
  - romance-sweet
representativeWorks:
  - title: A Court of Thorns and Roses
    author: Sarah J. Maas
    year: "2015"
  - title: Fourth Wing
    author: Rebecca Yarros
    year: "2023"
  - title: From Blood and Ash
    author: Jennifer L. Armentrout
    year: "2020"
tagParams:
  - third-person limited
  - wave pacing
  - lyrical
  - "35%"
```

## 世界基础设定

### 力量体系
- 境界/等级完整谱系：
  - 凡尘阶（无魔力/低魔力，普通人与初醒者）
  - 觉醒阶（魔力首次显现，感知元素或契约初成）
  - 凝核阶（魔力凝聚核心，施法稳定，寿命延长）
  - 辉映阶（魔力外显，领域雏形，可影响周遭环境）
  - 圣临阶（触及法则，领域完整，可短暂改写局部现实）
  - 神眷阶（与神性/本源共鸣，半神之躯，近乎不死）
  - 至高阶（唯一存在，法则化身，世界级威慑）
- 常见变体：
  - AB 类（血统驱动）：凡血→灵血→王血→皇血→神血，觉醒靠血脉浓度与仪式
  - CD 类（契约驱动）：无契约→初级契约→中级契约→高级契约→本源契约→禁忌契约，力量来自与异界/神祇/古兽的绑定深度
- 晋升方式：突破条件通常为「情感锚点」——真爱承诺、牺牲守护、信任跨越；代价多为「记忆剥离」「情感封印」或「寿命献祭」，晋升失败轻则力量倒退，重则丧失所爱之人相关记忆

### 武器与法宝
- 品阶完整谱系：凡器→灵器→宝器→圣器→神器→本源神器（每阶分下/中/上品）
- 常见类别：
  - 攻击类：心刃（情感驱动之剑）、誓约之弓（射程随忠诚度增幅）
  - 防御类：守护之环（吸收伤害转化为情感共鸣）、永恒之盾（绑定生命，主人伤则盾裂）
  - 辅助类：回忆之镜（窥见对方内心）、命运织梭（预演未来分支）
  - 空间类：虚空戒指（随身空间，可藏匿信物）、传送门扉（双人同步传送）
  - 契约类：灵魂锁链（绑定双方，共享感知）、誓言书卷（契约具现化，违约受罚）
- 变体：以「信物」为核心——定情信物/家族遗物/神赐圣物，品阶按「情感浓度」划分（微光→炽热→永恒）

### 功法与术法
- 体系分类：
  - 心法（情感修炼法）：如「共鸣术」「共情诀」，以情感为燃料提升魔力
  - 术法（战斗/辅助）：如「守护咒」「魅惑术」「心灵链接」
  - 秘术（禁忌/牺牲）：如「生命交换」「记忆转移」「永恒誓约」
  - 身法（配合技）：如「双人舞步」「同步瞬移」
  - 阵法（情感阵型）：如「同心阵」「羁绊结界」
  - 炼金/工艺（造物）：如「情感灌注」「记忆淬炼」
- 传承方式：师徒口传（情感纽带）、血脉传承（家族记忆）、契约传承（与神祇/古兽绑定）、系统灌输（异界来客）、古籍遗藏（失落文明）
- 典型功法：心法「心焰诀」（以爱为火，焚尽阻碍）、术法「守护之誓」（以誓言为盾，反弹伤害）、秘术「永恒契约」（绑定灵魂，共享命运）

### 血脉与体质
- 血脉等级完整谱系：
  - 凡血（普通人，无特殊能力）
  - 灵血（魔力亲和，觉醒概率提升）
  - 王血（元素掌控，血脉压制低阶）
  - 皇血（领域雏形，可号令同族）
  - 神血（法则共鸣，半神之躯，觉醒条件为「至爱牺牲」）
  - 本源血（世界根源，唯一存在，觉醒需「世界级危机+真爱献祭」）
- 特殊体质：
  - 心语体（可聆听他人心声，但自身情感易被窥探）
  - 共鸣体（与伴侣力量同步，越亲近越强）
  - 诅咒体（自带厄运，但可转移至敌人）
  - 星辉体（夜中魔力增幅，白日衰弱）
  - 不老体（永葆青春，代价是记忆流失）
  - 可扩展：作者可自定义体质，如「吞噬体」「镜像体」等
- 变体：无血脉设定时，以「契约类型」为主——元素契约/神祇契约/古兽契约/灵魂契约，等级按契约深度划分

### 组织与称谓
- 势力类型：王国/帝国、魔法学院、骑士团、教廷、佣兵公会、刺客组织、精灵/龙族等种族议会、商会、隐世家族、神秘结社
- 称谓体系：
  - 王国/帝国：国王/女王、王子/公主、摄政王、大公、伯爵、骑士、侍从
  - 魔法学院：院长、大导师、导师、首席学员、学员
  - 骑士团：团长、副团长、圣骑士、骑士、见习骑士
  - 教廷：教皇、红衣主教、主教、神父、圣女/圣子
  - 佣兵公会：会长、副会长、S级佣兵、A级佣兵、普通佣兵
  - 刺客组织：影主、暗刃、行者、新影
  - 种族议会：大长老、长老、族裔代表、使者
  - 隐世家族：家主、嫡系、旁系、客卿
- 变体：可替换为「宗门体系」（掌门/长老/真传/内门/外门）或「公司体系」（CEO/董事/主管/专员），视世界观基调而定

### 人文环境
- 社会结构：阶层分明但存在流动性（平民可通过觉醒/联姻晋升）；势力格局为多极制衡（王国、教廷、学院、种族议会互相牵制）；生存法则为「实力+人脉」，货币为金币/魔晶，资源包括魔力矿石、稀有草药、古籍
- 地理与场景：
  - 王都（政治中心，权力博弈场）
  - 魔法学院（学习与邂逅之地，禁忌恋情高发区）
  - 边境要塞（战争前线，生死考验）
  - 精灵森林（神秘之地，种族隔阂与交融）
  - 遗迹秘境（探险之地，命运转折点）
  - 地下黑市（灰色地带，情报与禁忌交易）
- 文化与氛围：价值观强调「爱情至上但需责任」，禁忌包括跨种族婚姻（部分区域）、同性之爱（视世界观）、背叛誓言；时代背景多为「魔法与剑共存的中世纪+文艺复兴」

### 变体与扩展
- AB 类（宫廷权谋+爱情）：爱情受政治联姻/王位争夺制约，HEA 需打破制度
- CD 类（现代穿越+魔法）：现代人穿越异界，自带系统/知识，爱情线为「文化碰撞+成长」
- EF 类（神魔对立）：爱情跨越种族/阵营，需调和神魔矛盾才能HEA
- 允许新增：作者可自定义血脉/体质/功法，拆书时发现的新设定（如「灵魂伴侣标记」「命运预言」）可挂入本分节

### 智能体派生提示
- 本流派生成智能体时：称谓/境界/物品体系参考上述设定，不要套用其他流派的体系
- 组织类实体按「组织与称谓」的称谓派生架构成员（如学院→导师/学员）；功法类按「力量体系」的境界派生阶段（如觉醒→凝核→辉映）；物品类按「武器与法宝」的品阶派生型号（如凡器→灵器→宝器）；血脉类按「血脉与体质」的等级派生觉醒（如灵血→王血→皇血）
- 特殊注意：情感锚点是本流派核心，所有设定需为「关系发展」服务——力量提升/物品获取/组织冲突都应推动主角情感线
