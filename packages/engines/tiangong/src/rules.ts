/**
 * 去 AI 味规则库 — 56 条检测规则 + 112 条词汇替换
 *
 * 参考 avoid-ai-writing (56 条规则 + 112 词汇替换)
 * 分为 6 大类：内容模式、语言模式、结构模式、沟通模式、元模式、AI 工具指纹
 */

// ============================================================================
// 类型定义
// ============================================================================

export type DeAiSeverity = "high" | "medium" | "low";
export type DeAiCategory =
  | "content"      // 内容模式
  | "language"     // 语言模式
  | "structure"    // 结构模式
  | "communication" // 沟通模式
  | "meta"         // 元模式
  | "ai-fingerprint" // AI 工具指纹
  | "vocabulary";  // 词汇替换

/**
 * 规则适用文体。
 *
 * 这套规则原本是照 avoid-ai-writing 抄的，那份清单针对的是 **AI 助手答复 /
 * 文档**：「事实上」「实际上」「总之」「可能是」在那种语境里确实是填充与
 * 推测腔。但**小说正文里这些是正常汉语**，尤其在对白里——人物张口就说
 * 「总之，我怀疑这个空间就和打开基因锁有关」。
 *
 * 实测：拿《无限恐怖》《狗在初生魔门》《红楼梦》三部人写小说切 90 块跑检测，
 * 不分文体时 **90 块全部判不通过**，均分 20–39 分。误伤到这个程度，分数就没有
 * 任何参考价值了。所以规则要标文体：
 *   - `prose` 小说正文
 *   - `doc`   助手答复 / 文档 / 说明文
 * 不写 = 两种文体都适用。
 */
export type DeAiScope = "prose" | "doc";

export interface DeAiRule {
  readonly id: string;
  readonly category: DeAiCategory;
  readonly name: string;
  readonly description: string;
  readonly pattern: RegExp;
  readonly suggestion: string;
  readonly severity: DeAiSeverity;
  readonly languages: ReadonlyArray<"zh" | "en">;
  /** 适用文体；省略 = 通用。见 {@link DeAiScope}。 */
  readonly scopes?: ReadonlyArray<DeAiScope>;
}

export interface VocabularyReplacement {
  readonly tier: 1 | 2 | 3;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly language: "zh" | "en";
}

// ============================================================================
// 56 条检测规则
// ============================================================================

export const DE_AI_RULES: ReadonlyArray<DeAiRule> = [
  // ===== 内容模式 (Content Patterns) =====
  {
    id: "content-1",
    category: "content",
    name: "significance-inflation",
    description: "意义膨胀 — 使用过度夸张的词语描述普通事件",
    pattern: /这是一个(?:具有)?(?:重大|深远|历史性|里程碑式|划时代)的(?:时刻|事件|转折点|突破)/,
    suggestion: "用具体事实替代夸张描述",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "content-2",
    category: "content",
    name: "notability-name-dropping",
    description: "名人/权威堆砌 — 连续引用多个权威来源",
    pattern: /(?:据|根据)(?:《[^》]+》|[^，。]{2,8}(?:出版社|大学|研究所|机构))(?:和|、|以及)(?:《[^》]+》|[^，。]{2,8}(?:出版社|大学|研究所|机构))/,
    suggestion: "具体引用一个最相关的来源",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "content-3",
    category: "content",
    name: "superficial-analysis",
    description: "肤浅分析 — 使用「象征着」「反映了」「彰显了」等空泛表达",
    pattern: /(?:象征着|反映了|彰显了|体现了|代表了|意味着)[^。]{3,30}(?:，|。)(?:这|它|这种|这些)/,
    suggestion: "用具体行为或细节替代抽象分析",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "content-4",
    category: "content",
    name: "promotional-language",
    description: "宣传语言 — 使用广告式修饰语",
    pattern: /(?:令人?[惊叹震撼]|引人入胜|扣人心弦|跌宕起伏|精彩纷呈|美轮美奂|无与伦比|独一无二)/,
    suggestion: "用具体描写替代宣传式修饰",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "content-5",
    category: "content",
    name: "vague-attribution",
    description: "模糊归因 — 使用「据说」「有人认为」「众所周知」等模糊来源",
    pattern: /(?:据说|有人认为|众所周知|有观点认为|有学者指出|有报道称|有消息透露)/,
    suggestion: "提供具体来源或删除模糊归因",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "content-6",
    category: "content",
    name: "formulaic-challenge",
    description: "公式化挑战 — 使用「尽管……仍然……」的固定句式",
    pattern: /尽管[^，]{2,20}(?:困难|挑战|问题|障碍|阻碍)[^，]{0,10}(?:仍然|依然|还是|依旧)/,
    suggestion: "具体描述挑战和应对方式",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "content-7",
    category: "content",
    name: "novelty-inflation",
    description: "新颖性膨胀 — 使用「前所未有」「开创性」「颠覆性」",
    pattern: /(?:前所未有|开创性|颠覆性|革命性|突破性|里程碑)/,
    suggestion: "用具体的新特征替代夸张描述",
    severity: "medium",
    languages: ["zh"],
  },

  // ===== 语言模式 (Language Patterns) =====
  {
    id: "language-1",
    category: "language",
    name: "copula-avoidance",
    description: "系动词回避 — 使用「作为」「成为」「处于」替代「是」",
    pattern: /(?:作为|成为|处于|位于|处于)(?:一个|一种|一名|一位|一家|一处|一片|一场)/,
    suggestion: "直接用「是」或具体动词替代",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "language-2",
    category: "language",
    name: "synonym-cycling",
    description: "同义词循环 — 连续使用同义词避免重复",
    pattern: /(?:他|她|它)[^，。]{1,10}(?:此人|该人|这位|这名|该角色|此角色)/,
    suggestion: "适当重复名词，避免过度变换",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "language-3",
    category: "language",
    name: "template-phrases",
    description: "模板短语 — 使用固定搭配的短语",
    pattern: /(?:在某种程度上|在一定程度上|从某种意义上说|不可否认的是|毋庸置疑的是)/,
    suggestion: "删除或替换为更自然的表达",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "language-4",
    category: "language",
    name: "filler-phrases",
    description: "填充短语 — 使用无实质内容的填充词",
    pattern: /(?:事实上|实际上|说实话|老实说|坦白说|平心而论|毋庸置疑|不言而喻)/,
    suggestion: "删除填充词，直接表达核心意思",
    severity: "medium",
    languages: ["zh"],
    // 仅文档文体：「事实上」「实际上」「说实话」在人物对白与叙述里是正常汉语。
    scopes: ["doc"],
  },
  {
    id: "language-5",
    category: "language",
    name: "false-range",
    description: "虚假范围 — 使用「从……到……」的宽泛范围",
    pattern: /从(?:古至今|过去到现在|开始到结束|始至终|始至终|无到有|一到十)/,
    suggestion: "用具体的范围或例子替代",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "language-6",
    category: "language",
    name: "parenthetical-hedging",
    description: "括号对冲 — 使用括号补充说明来弱化论点",
    pattern: /(?:（|\()(?:[^）)]{2,20}(?:可能|也许|大概|应该|似乎))(?:）|\))/,
    suggestion: "删除括号内容或将其融入正文",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "language-7",
    category: "language",
    name: "word-replacement-tier1",
    description: "Tier 1 词汇 — 高频 AI 标记词",
    pattern: /(?:深入探讨|全面分析|系统研究|综合运用|有效实施|积极推进|深入推进|大力推动)/,
    suggestion: "用更具体的动词替代",
    severity: "high",
    languages: ["zh"],
  },

  // ===== 结构模式 (Structure Patterns) =====
  {
    id: "structure-1",
    category: "structure",
    name: "formatting-issues",
    description: "格式问题 — 过度使用加粗、列表、emoji",
    // `·` 是间隔号（外国人名、书名分隔），是合法中文标点，不是格式修饰——
    // 原来把它列进来，《无限恐怖》30 块文本被误报 61 次。已移出字符集。
    pattern: /(?:[•◆◇■□▲△●○★☆✨⚡❓❗🔔💡🎯📌🔑💪]|\*\*[^*]+\*\*)/,
    suggestion: "减少格式修饰，使用自然段落",
    severity: "medium",
    languages: ["zh", "en"],
  },
  {
    id: "structure-2",
    category: "structure",
    name: "sentence-structure-uniformity",
    description: "句式单一 — 连续使用相同句式",
    pattern: /(?:[^。！？]{3,8}(?:，|。)){3,5}(?:[^。！？]{3,8}(?:，|。)){3}/,
    suggestion: "变换句式结构，增加节奏变化",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "structure-3",
    category: "structure",
    name: "structural-issues",
    description: "结构问题 — 段落长度过于均匀",
    pattern: /.{80,120}[。！？]\n.{80,120}[。！？]\n.{80,120}[。！？]/,
    suggestion: "增加段落长度变化",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "structure-4",
    category: "structure",
    name: "transition-phrases",
    description: "过渡短语 — 使用公式化过渡词",
    pattern: /(?:首先|其次|再次|最后|综上所述|总而言之|归根结底|简而言之)[，：:]/,
    suggestion: "用情节自然过渡替代公式化过渡",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "structure-5",
    category: "structure",
    name: "inline-header-lists",
    description: "内联标题列表 — 使用「标题: 内容」的列表格式",
    pattern: /(?:^|\n)[一-九]、[^：:]+[：:][^\n]{2,30}/m,
    suggestion: "将列表转换为自然段落",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "structure-6",
    category: "structure",
    name: "title-case-headings",
    description: "标题大小写 — 使用不必要的大写标题",
    pattern: /(?:^|\n)#{1,3}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){2,5}/m,
    suggestion: "使用更自然的标题格式",
    severity: "low",
    languages: ["en"],
  },
  {
    id: "structure-7",
    category: "structure",
    name: "numbered-list-inflation",
    description: "数字列表膨胀 — 使用过多数字列表",
    pattern: /(?:^|\n)(?:\d+[.、)][^\n]+\n){3,}/m,
    suggestion: "将列表转换为叙事段落",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "structure-8",
    category: "structure",
    name: "false-concession",
    description: "虚假让步 — 使用「虽然……但是……」的固定句式",
    pattern: /虽然[^，]{2,15}(?:但是|但|然而|不过|可是|却)/,
    suggestion: "用更自然的转折替代固定句式",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "structure-9",
    category: "structure",
    name: "rhetorical-question-openers",
    description: "反问开头 — 使用反问句开头",
    pattern: /(?:^|\n)(?:难道|怎么|哪里|何必|何不|谁|什么)[^?？]{2,20}[?？]/m,
    suggestion: "用陈述句或行动开头替代反问",
    severity: "low",
    languages: ["zh"],
  },

  // ===== 沟通模式 (Communication Patterns) =====
  {
    id: "communication-1",
    category: "communication",
    name: "chatbot-artifacts",
    description: "聊天机器人痕迹 — 使用「希望这对你有帮助」「如果你有任何问题」",
    pattern: /(?:希望(?:这|以上)(?:对你有帮助|能帮到你|能解答你的疑问)|如果你(?:有任何|还有)(?:问题|疑问|想法)|请随时(?:告诉我|联系我|提问))/,
    suggestion: "删除聊天机器人式结尾",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "communication-2",
    category: "communication",
    name: "let-constructions",
    description: "「让我们」结构 — 使用「让我们……」的邀请式表达",
    pattern: /(?:让我们|我们一起|我们来)(?:看看|探讨|分析|思考|回顾|了解)/,
    suggestion: "直接陈述，删除邀请式表达",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "communication-3",
    category: "communication",
    name: "cutoff-disclaimers",
    description: "免责声明 — 使用「需要注意的是」「值得注意的是」",
    pattern: /(?:需要(?:注意|指出|强调)的是|值得(?:注意|关注)的是|有必要(?:指出|说明)的是)/,
    suggestion: "直接陈述重要信息，删除免责声明",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "communication-4",
    category: "communication",
    name: "generic-conclusions",
    description: "通用结尾 — 使用「总之」「综上所述」「归根结底」",
    pattern: /(?:总之|综上所述|归根结底|简而言之|一言以蔽之)[，：:][^。]{10,50}[。！]/,
    suggestion: "用具体结论替代通用结尾",
    severity: "medium",
    languages: ["zh"],
    // 仅文档文体：「总之，…」在对白里极常见（《无限恐怖》30 块命中 4 次全是台词）。
    scopes: ["doc"],
  },
  {
    id: "communication-5",
    category: "communication",
    name: "emotional-flatline",
    description: "情感扁平 — 使用「令人惊讶的是」「有趣的是」",
    pattern: /(?:令人(?:惊讶|意外|震惊|欣慰|感动|惋惜)的是|有趣(?:的|之)处在于|值得注意的是)/,
    suggestion: "用具体情感描写替代抽象评价",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "communication-6",
    category: "communication",
    name: "reasoning-chain-artifacts",
    description: "推理链痕迹 — 使用「首先……其次……最后……」",
    pattern: /(?:首先|第一|一方面)[^。]{5,30}(?:其次|第二|另一方面)[^。]{5,30}(?:最后|第三|最终)/,
    suggestion: "用叙事节奏替代推理链",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "communication-7",
    category: "communication",
    name: "sycophantic-tone",
    description: "谄媚语气 — 使用「非常好的问题」「你说得对」",
    pattern: /(?:非常好的问题|你说得对|你说得很对|你的理解是正确的|这是一个很好的观察)/,
    suggestion: "删除谄媚表达，直接回应",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "communication-8",
    category: "communication",
    name: "acknowledgment-loops",
    description: "确认循环 — 使用「关于你的问题」「针对你的疑问」",
    pattern: /(?:关于|针对)(?:你的|您)(?:问题|疑问|提问|咨询)[，：:]/,
    suggestion: "直接回答问题，删除确认前缀",
    severity: "medium",
    languages: ["zh"],
  },

  // ===== 元模式 (Meta Patterns) =====
  {
    id: "meta-1",
    category: "meta",
    name: "excessive-structure",
    description: "过度结构化 — 使用过多标题和子标题",
    pattern: /(?:^|\n)#{1,4}\s+[^\n]+\n(?:#{1,4}\s+[^\n]+\n){3,}/m,
    suggestion: "减少标题层级，使用自然段落",
    severity: "medium",
    languages: ["zh", "en"],
  },
  {
    id: "meta-2",
    category: "meta",
    name: "rhythm-uniformity",
    description: "节奏均匀 — 句子长度变化过小",
    pattern: /(?:[^。！？]{10,20}[。！？]){5,}/,
    suggestion: "增加句子长度变化，创造节奏感",
    severity: "medium",
    languages: ["zh"],
  },
  /**
   * meta-3「过度抛光」已删除，不要再加回来。
   *
   * 原正则 `[^。！？]*[，,][^。！？]*[，,][^。！？]*[。！？]` 匹配的是
   * 「任何带两个以上逗号的句子」——这是正常汉语，不是抛光痕迹。实测在人写小说上
   * 每 2300 字命中约 19 次，比在我们生成的正文上（约 11 次）**还高**，
   * 是个与目标反相关的指标。
   *
   * 「过度抛光」真正该测的是节奏是否过于齐整，现在由文体计量的
   * `clause-count-cv`（分句节奏）+ `trigram-diversity`（三字组多样度）承担，
   * 见 stylometry.ts。
   */
  {
    id: "meta-4",
    category: "meta",
    name: "rewrite-threshold",
    description: "改写阈值 — 连续多行以「首先/其次/最后」这类列表脚手架起头",
    // 必须**行首**才算列表脚手架。原来只要一行里任何位置出现就算，
    // 小说对白里的「总之，我怀疑…」「最后一类免疫力强度」全被判成高危。
    pattern: /(?:^|\n)[ \t　]*(?:首先|其次|再次|最后|总之|综上所述)[^\n]*\n[ \t　]*(?:首先|其次|再次|最后|总之|综上所述)[^\n]*/m,
    suggestion: "需要全面改写，非局部修改",
    severity: "high",
    languages: ["zh"],
  },

  // ===== AI 工具指纹 (AI Tool Fingerprints) =====
  {
    id: "ai-fingerprint-1",
    category: "ai-fingerprint",
    name: "unfilled-placeholders",
    description: "未填充占位符 — 使用「[你的名字]」「[此处插入]」",
    pattern: /(?:\[(?:你的名字|此处插入|待补充|XXX|xxx|待填写)\]|【(?:你的名字|此处插入|待补充)】)/,
    suggestion: "填充占位符或删除",
    severity: "high",
    languages: ["zh"],
  },
  {
    id: "ai-fingerprint-2",
    category: "ai-fingerprint",
    name: "chatbot-citation-markup",
    description: "聊天机器人引用标记 — 使用「据资料显示」「根据相关数据」",
    pattern: /(?:据(?:相关|有关)(?:资料|数据|信息|报道)(?:显示|表明|指出)|根据(?:相关|有关)(?:资料|数据|研究))/,
    suggestion: "提供具体来源或删除模糊引用",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "ai-fingerprint-3",
    category: "ai-fingerprint",
    name: "speculative-gap-filling",
    description: "推测性填补 — 使用「可能」「也许」「大概」填补信息空白",
    pattern: /(?:可能|也许|大概|或许|应该)(?:是|在|有|已经|会|可以|需要|想要)/,
    suggestion: "查找具体信息或承认不知道",
    severity: "medium",
    languages: ["zh"],
    // 仅文档文体：小说叙述里「或许是」「可能是」是正常的限知视角措辞，不是填补空白。
    scopes: ["doc"],
  },
  {
    id: "ai-fingerprint-4",
    category: "ai-fingerprint",
    name: "hyphenated-modifier-stacking",
    description: "连字符修饰语堆叠 — 使用多个连字符修饰语",
    pattern: /(?:[a-z]+-[a-z]+,\s*){2,}[a-z]+-[a-z]+/i,
    suggestion: "减少修饰语，使用更简洁的表达",
    severity: "low",
    languages: ["en"],
  },
  {
    id: "ai-fingerprint-5",
    category: "ai-fingerprint",
    name: "infomercial-engagement-hooks",
    description: "信息式参与钩子 — 使用「你知道吗？」「值得注意的是」",
    pattern: /(?:你知道吗|值得注意的是|你可能会好奇|你是否有想过|你有没有想过)/,
    suggestion: "用具体内容替代参与钩子",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "ai-fingerprint-6",
    category: "ai-fingerprint",
    name: "vocabulary-diversity-low",
    description: "词汇多样性低 — 重复使用相同词汇",
    pattern: /(.{2,4})\1{3,}/,
    suggestion: "使用同义词或变换表达",
    severity: "low",
    languages: ["zh"],
  },
  {
    id: "ai-fingerprint-7",
    category: "ai-fingerprint",
    name: "self-labeling-significance",
    description: "自我标签化重要性 — 使用「这是关键」「这是核心」",
    pattern: /(?:这是(?:关键|核心|重点|要点|精髓|本质)|这一点(?:至关重要|尤为重要|不容忽视))/,
    suggestion: "用具体内容展示重要性，而非声明",
    severity: "medium",
    languages: ["zh"],
  },
  {
    id: "ai-fingerprint-8",
    category: "ai-fingerprint",
    name: "list-label-periods",
    description: "列表标签句号 — 使用「- 标签. 内容」格式",
    pattern: /(?:^|\n)-\s+[A-Za-z\u4e00-\u9fa5]+[.][^\n]+/m,
    suggestion: "使用冒号替代句号",
    severity: "low",
    languages: ["zh", "en"],
  },
  {
    id: "ai-fingerprint-9",
    category: "ai-fingerprint",
    name: "future-narrative-closers",
    description: "未来叙事结尾 — 使用「未来将会」「前景广阔」",
    pattern: /(?:未来(?:将会|一定|必然|有望|充满)|前景(?:广阔|光明|看好)|未来可期)/,
    suggestion: "用具体展望替代空泛的未来叙事",
    severity: "medium",
    languages: ["zh"],
  },

  // ===== 英文规则 (English Rules) =====
  {
    id: "en-content-1",
    category: "content",
    name: "en-significance-inflation",
    description: "Significance inflation",
    pattern: /(?:watershed moment|pivotal moment|groundbreaking|revolutionary|unprecedented|landmark)/i,
    suggestion: "Use specific facts instead of inflated descriptions",
    severity: "high",
    languages: ["en"],
  },
  {
    id: "en-content-2",
    category: "content",
    name: "en-promotional-language",
    description: "Promotional language",
    pattern: /(?:vibrant|thriving|breathtaking|seamless|robust|innovative|cutting-edge|state-of-the-art)/i,
    suggestion: "Use concrete descriptions instead of promotional modifiers",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-language-1",
    category: "language",
    name: "en-copula-avoidance",
    description: "Copula avoidance",
    pattern: /(?:serves as|features|boasts|presents|offers|provides)\b/i,
    suggestion: "Use 'is' or specific verbs",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-communication-1",
    category: "communication",
    name: "en-chatbot-artifacts",
    description: "Chatbot artifacts",
    pattern: /(?:I hope this helps|Let me know if you have any questions|Feel free to reach out|If you need further assistance)/i,
    suggestion: "Remove chatbot-style closings",
    severity: "high",
    languages: ["en"],
  },
  {
    id: "en-communication-2",
    category: "communication",
    name: "en-let-constructions",
    description: "Let constructions",
    pattern: /(?:Let's explore|Let's break this down|Let's dive into|Let's take a look)/i,
    suggestion: "State directly without invitation",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-structure-1",
    category: "structure",
    name: "en-transition-phrases",
    description: "Formulaic transitions",
    pattern: /(?:Moreover|Furthermore|In addition|Additionally|Nevertheless|Nonetheless|Consequently|Therefore)[,]/gi,
    suggestion: "Use action or timing for transitions",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-meta-1",
    category: "meta",
    name: "en-excessive-structure",
    description: "Excessive structure",
    pattern: /(?:^|\n)#{1,3}\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,4}/gm,
    suggestion: "Reduce heading levels, use natural paragraphs",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-1",
    category: "ai-fingerprint",
    name: "en-unfilled-placeholders",
    description: "Unfilled placeholders",
    pattern: /(?:\[Your Name\]|\[INSERT|XXX|TODO|TBD)/i,
    suggestion: "Fill in placeholders or remove",
    severity: "high",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-2",
    category: "ai-fingerprint",
    name: "en-infomercial-hooks",
    description: "Infomercial engagement hooks",
    pattern: /(?:The catch\?|The kicker\?|Here's the thing|Here's the kicker|What if I told you)/i,
    suggestion: "State the thing directly",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-3",
    category: "ai-fingerprint",
    name: "en-self-labeling",
    description: "Self-labeling significance",
    pattern: /(?:This is the (?:key|crux|heart|core|essence)|This is the interesting part|This is what matters)/i,
    suggestion: "Show importance through content, not declaration",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-4",
    category: "ai-fingerprint",
    name: "en-future-narrative",
    description: "Future narrative closers",
    pattern: /(?:The future looks bright|Only time will tell|This is just the beginning|Exciting times ahead)/i,
    suggestion: "Use specific outlook instead of generic future narrative",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-5",
    category: "ai-fingerprint",
    name: "en-vocabulary-diversity",
    description: "Low vocabulary diversity",
    // 第一个词用捕获组，\1 反向引用它（原写法全是非捕获组，\1 无的放矢）
    pattern: /\b(\w+)\b(?:\s+\b\w+\b){0,3}\s+\b\1\b(?:\s+\b\w+\b){0,3}\s+\b\1\b/i,
    suggestion: "Use synonyms or vary expression",
    severity: "low",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-6",
    category: "ai-fingerprint",
    name: "en-speculative-gap",
    description: "Speculative gap-filling",
    pattern: /(?:maintains a low profile|likely began|probably started|is said to|is believed to)/i,
    suggestion: "Find specific information or admit uncertainty",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-7",
    category: "ai-fingerprint",
    name: "en-hedge-stacking",
    description: "Hedge stacking",
    pattern: /(?:could potentially|may eventually|might possibly|could eventually|may potentially)/i,
    suggestion: "Use single hedge or state directly",
    severity: "medium",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-8",
    category: "ai-fingerprint",
    name: "en-narrated-candor",
    description: "Narrated candor",
    pattern: /(?:I want to be upfront|I'd rather flag|Two caveats|I should mention|Full disclosure)/i,
    suggestion: "State caveats directly without frame",
    severity: "low",
    languages: ["en"],
  },
  {
    id: "en-ai-fingerprint-9",
    category: "ai-fingerprint",
    name: "en-lingering-attention",
    description: "Lingering attention claims",
    pattern: /(?:I keep coming back to|I can't stop thinking about|This has been rattling around|The line I keep coming back to)/i,
    suggestion: "Open on the thing itself",
    severity: "low",
    languages: ["en"],
  },
];

// ============================================================================
// 112 条词汇替换（3 层级）
// ============================================================================

export const VOCABULARY_REPLACEMENTS: ReadonlyArray<VocabularyReplacement> = [
  // ===== Tier 1：高频 AI 标记词（始终标记）=====
  { tier: 1, from: "深入探讨", to: "探讨", reason: "频率标记", language: "zh" },
  { tier: 1, from: "全面分析", to: "分析", reason: "频率标记", language: "zh" },
  { tier: 1, from: "系统研究", to: "研究", reason: "频率标记", language: "zh" },
  { tier: 1, from: "综合运用", to: "运用", reason: "频率标记", language: "zh" },
  { tier: 1, from: "有效实施", to: "实施", reason: "频率标记", language: "zh" },
  { tier: 1, from: "积极推进", to: "推进", reason: "频率标记", language: "zh" },
  { tier: 1, from: "深入推进", to: "推进", reason: "频率标记", language: "zh" },
  { tier: 1, from: "大力推动", to: "推动", reason: "频率标记", language: "zh" },
  { tier: 1, from: "具有重要意义", to: "重要", reason: "频率标记", language: "zh" },
  { tier: 1, from: "发挥着重要作用", to: "很重要", reason: "频率标记", language: "zh" },
  { tier: 1, from: "值得深入研究", to: "值得研究", reason: "频率标记", language: "zh" },
  { tier: 1, from: "不容忽视", to: "重要", reason: "频率标记", language: "zh" },
  { tier: 1, from: "至关重要", to: "重要", reason: "频率标记", language: "zh" },
  { tier: 1, from: "不可或缺", to: "必要", reason: "频率标记", language: "zh" },
  { tier: 1, from: "具有重大意义", to: "有意义", reason: "频率标记", language: "zh" },

  // ===== Tier 1 英文 =====
  { tier: 1, from: "delve", to: "explore", reason: "频率标记", language: "en" },
  { tier: 1, from: "tapestry", to: "web", reason: "频率标记", language: "en" },
  { tier: 1, from: "leverage", to: "use", reason: "频率标记", language: "en" },
  { tier: 1, from: "utilize", to: "use", reason: "频率标记", language: "en" },
  { tier: 1, from: "commence", to: "start", reason: "频率标记", language: "en" },
  { tier: 1, from: "endeavor", to: "try", reason: "频率标记", language: "en" },
  { tier: 1, from: "furthermore", to: "also", reason: "频率标记", language: "en" },
  { tier: 1, from: "moreover", to: "also", reason: "频率标记", language: "en" },
  { tier: 1, from: "nevertheless", to: "but", reason: "频率标记", language: "en" },
  { tier: 1, from: "consequently", to: "so", reason: "频率标记", language: "en" },
  { tier: 1, from: "subsequently", to: "then", reason: "频率标记", language: "en" },
  { tier: 1, from: "in order to", to: "to", reason: "清晰度编辑", language: "en" },
  { tier: 1, from: "due to the fact that", to: "because", reason: "清晰度编辑", language: "en" },
  { tier: 1, from: "at this point in time", to: "now", reason: "清晰度编辑", language: "en" },
  { tier: 1, from: "in the event that", to: "if", reason: "清晰度编辑", language: "en" },

  // ===== Tier 2：上下文标记（聚集时标记）=====
  { tier: 2, from: "某种程度上", to: "有些", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "一定程度上", to: "部分", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "从某种意义上", to: "其实", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "不可否认", to: "确实", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "毋庸置疑", to: "当然", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "不言而喻", to: "自然", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "众所周知", to: "大家都知道", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "据我所知", to: "我知道", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "不难发现", to: "可以看到", reason: "上下文标记", language: "zh" },
  { tier: 2, from: "显而易见", to: "明显", reason: "上下文标记", language: "zh" },

  // ===== Tier 2 英文 =====
  { tier: 2, from: "robust", to: "reliable", reason: "上下文标记", language: "en" },
  { tier: 2, from: "seamless", to: "smooth", reason: "上下文标记", language: "en" },
  { tier: 2, from: "cutting-edge", to: "advanced", reason: "上下文标记", language: "en" },
  { tier: 2, from: "state-of-the-art", to: "advanced", reason: "上下文标记", language: "en" },
  { tier: 2, from: "innovative", to: "new", reason: "上下文标记", language: "en" },
  { tier: 2, from: "groundbreaking", to: "new", reason: "上下文标记", language: "en" },
  { tier: 2, from: "revolutionary", to: "new", reason: "上下文标记", language: "en" },
  { tier: 2, from: "unprecedented", to: "new", reason: "上下文标记", language: "en" },
  { tier: 2, from: "comprehensive", to: "full", reason: "上下文标记", language: "en" },
  { tier: 2, from: "holistic", to: "full", reason: "上下文标记", language: "en" },

  // ===== Tier 3：短语级标记（高密度时标记）=====
  { tier: 3, from: "随着……的发展", to: "……发展了", reason: "短语级标记", language: "zh" },
  { tier: 3, from: "在……的背景下", to: "在……下", reason: "短语级标记", language: "zh" },
  { tier: 3, from: "基于……的考虑", to: "考虑到……", reason: "短语级标记", language: "zh" },
  { tier: 3, from: "从……的角度出发", to: "从……看", reason: "短语级标记", language: "zh" },
  { tier: 3, from: "in order to", to: "to", reason: "短语级标记", language: "en" },
  { tier: 3, from: "it is worth noting that", to: "note that", reason: "短语级标记", language: "en" },
  { tier: 3, from: "it should be noted that", to: "note that", reason: "短语级标记", language: "en" },
  { tier: 3, from: "it is important to note that", to: "importantly", reason: "短语级标记", language: "en" },
  { tier: 3, from: "as a matter of fact", to: "in fact", reason: "短语级标记", language: "en" },
  { tier: 3, from: "for the purpose of", to: "to", reason: "短语级标记", language: "en" },
  { tier: 3, from: "with regard to", to: "about", reason: "短语级标记", language: "en" },
  { tier: 3, from: "in terms of", to: "for", reason: "短语级标记", language: "en" },
  { tier: 3, from: "on the other hand", to: "but", reason: "短语级标记", language: "en" },
  { tier: 3, from: "in addition to", to: "besides", reason: "短语级标记", language: "en" },
  { tier: 3, from: "as a result of", to: "because of", reason: "短语级标记", language: "en" },
];

// ============================================================================
// 辅助函数
// ============================================================================

export function getRulesByCategory(category: DeAiCategory): ReadonlyArray<DeAiRule> {
  return DE_AI_RULES.filter((r) => r.category === category);
}

export function getRulesByLanguage(language: "zh" | "en"): ReadonlyArray<DeAiRule> {
  return DE_AI_RULES.filter((r) => r.languages.includes(language));
}

export function getRulesBySeverity(severity: DeAiSeverity): ReadonlyArray<DeAiRule> {
  return DE_AI_RULES.filter((r) => r.severity === severity);
}

export function getVocabularyByTier(tier: 1 | 2 | 3): ReadonlyArray<VocabularyReplacement> {
  return VOCABULARY_REPLACEMENTS.filter((v) => v.tier === tier);
}

export function getVocabularyByLanguage(language: "zh" | "en"): ReadonlyArray<VocabularyReplacement> {
  return VOCABULARY_REPLACEMENTS.filter((v) => v.language === language);
}
