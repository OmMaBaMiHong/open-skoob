/**
 * 步骤产出 → 可读文档(样式 A:层级文档式,非 raw JSON)。
 *
 * 聊天面板显示步骤产出时,结构化字段(大循环/角色/候选书名)格式化为
 * markdown 文档——用户看到可读的卷结构/智能体/书名候选,不是 JSON。
 */
type RecordLike = Readonly<Record<string, unknown>>;

function readString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** 通用对象 → 键值行(不 JSON.stringify)。 */
function kvLines(prefix: string, obj: RecordLike, depth = 0): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim()) {
      lines.push(`${prefix}${key}：${value.trim().slice(0, 300)}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${prefix}${key}：${String(value)}`);
    } else if (Array.isArray(value)) {
      lines.push(`${prefix}${key}：${value.filter((v) => typeof v === "string").join("、")}`);
    } else if (value && typeof value === "object") {
      const nested = kvLines(prefix, value as RecordLike, depth + 1);
      if (nested) lines.push(`${prefix}${key}\n${nested}`);
    }
  }
  return lines.join("\n");
}

/** 通用回退:字符串字段 + 对象键值(非 JSON)。 */
function genericRender(output: RecordLike): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(output)) {
    if (key === "usage" || key === "audit") continue;
    if (typeof value === "string" && value.trim()) {
      parts.push(value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) parts.push(item.trim());
      }
    } else if (value && typeof value === "object") {
      const kv = kvLines("- ", value as RecordLike);
      if (kv) parts.push(`- ${key}：\n${kv}`);
    }
  }
  return parts.join("\n\n");
}

export function renderCreationStepOutput(
  output: Readonly<Record<string, unknown>>,
  stepType: string,
): string {
  // worldview:故事框架 + 世界规则直接文本。
  if (stepType === "worldview") {
    const parts: string[] = [];
    for (const key of ["storyFrame", "bookRules"]) {
      const text = readString(output[key]);
      if (text) parts.push(text);
    }
    return parts.join("\n\n");
  }

  // title_synopsis:候选书名列表 + 简介。
  if (stepType === "title_synopsis") {
    const parts: string[] = [];
    const candidates = Array.isArray(output.candidates) ? output.candidates : [];
    if (candidates.length > 0) {
      parts.push("## 候选书名");
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== "object") continue;
        const c = candidate as RecordLike;
        const title = readString(c.title);
        if (!title) continue;
        const promise = readString(c.corePromise);
        const reason = readString(c.reason);
        parts.push(`### ${title}${promise ? `（${promise}）` : ""}${reason ? `\n- 理由：${reason}` : ""}`);
      }
    }
    const synopsis = readString(output.synopsis);
    if (synopsis) parts.push(`## 简介\n${synopsis}`);
    return parts.join("\n\n");
  }

  // outline:大循环 → 文档式;volumeMap 正文。
  if (stepType === "outline") {
    const parts: string[] = [];
    const bigCycles = Array.isArray(output.bigCycles) ? output.bigCycles : [];
    if (bigCycles.length > 0) {
      parts.push(`## 全书大纲 · ${bigCycles.length} 个循环卷`);
      for (const cycle of bigCycles) {
        if (!cycle || typeof cycle !== "object") continue;
        const c = cycle as RecordLike;
        const id = readString(c.id);
        const title = readString(c.title);
        const range = readString(c.chapterRange);
        const goal = readString(c.goal);
        const header = `### ${id || "循环"} ${title || ""}${range ? `（${range}）` : ""}`;
        const lines: string[] = [header];
        if (goal) lines.push(`- 目标：${goal}`);
        if (c.volume && typeof c.volume === "object") {
          const v = c.volume as RecordLike;
          const name = readString(v.name);
          const region = readString(v.region);
          const factions = readString(v.factions);
          const constraints = readString(v.constraints);
          if (name || region) lines.push(`- 卷·地图：${name}${region ? `（${region}）` : ""}`);
          if (factions) lines.push(`- 势力：${factions}`);
          if (constraints) lines.push(`- 约束：${constraints}`);
        }
        parts.push(lines.join("\n"));
      }
    }
    const volumeMap = readString(output.volumeMap);
    if (volumeMap && bigCycles.length === 0) parts.push(volumeMap);
    return parts.join("\n\n");
  }

  // character:智能体(### 名字(定位) + 内容)。
  if (stepType === "character") {
    const parts: string[] = [];
    const roles = Array.isArray(output.roles) ? output.roles : [];
    for (const role of roles) {
      if (!role || typeof role !== "object") continue;
      const r = role as RecordLike;
      const name = readString(r.name);
      if (!name) continue;
      const tier = r.tier === "major" ? "主角" : "配角";
      const content = readString(r.content);
      parts.push(`### ${name}（${tier}）${content ? `\n${content}` : ""}`);
    }
    return parts.join("\n\n");
  }

  // chapter_plan:卷信息 + 章纲摘要。
  if (stepType === "chapter_plan") {
    const parts: string[] = [];
    if (output.cycle && typeof output.cycle === "object") {
      const cycle = output.cycle as RecordLike;
      const title = readString(cycle.title);
      const range = readString(cycle.chapter_range);
      const goal = readString(cycle.cycle_goal);
      parts.push(`## ${title || "卷"}` + (range ? `（${range}）` : ""));
      if (goal) parts.push(`- 卷目标：${goal}`);
    }
    const chapters = Array.isArray(output.chapters) ? output.chapters : [];
    if (chapters.length > 0) {
      parts.push(`## 章纲（${chapters.length} 章）`);
      for (const chapter of chapters.slice(0, 20)) {
        if (!chapter || typeof chapter !== "object") continue;
        const c = chapter as RecordLike;
        const num = typeof c.chapter_num === "number" ? c.chapter_num : "";
        const title = readString(c.title);
        const summary = readString(c.summary);
        if (title || summary) parts.push(`- 第${num}章 ${title || ""}${summary ? `：${summary.slice(0, 100)}` : ""}`);
      }
    }
    return parts.join("\n\n");
  }

  // 默认:字符串字段 + 对象键值(非 raw JSON)。
  return genericRender(output);
}
