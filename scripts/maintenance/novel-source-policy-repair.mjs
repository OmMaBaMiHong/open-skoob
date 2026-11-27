// One-time data repair only. Never imported by the Agent or runtime loaders.
const generatedProcessLines = new Set([
  "- 不要预设参考模式。用户只说'用这本小说创作'时，先问一个问题：想做同人、魔改还是续写？选中两本及以上小说 Skill 时才可增加混改。",
  "- 同人：先确认进入原世界的人物和剧情节点；缺失时问：想让谁进入这个世界，从哪个剧情节点开始？",
  "- 魔改：先确认要替换的原设定和目标设定；缺失时问：想把哪些设定魔改成什么？",
  "- 续写：先确认原作截止点、时间跨度和是否使用天衍推演；缺失时问：准备从哪个结局或时间点续写？",
  "- 混改至少需要两本已选择的小说 Skill；先确认每本分别参考世界、剧情、人物还是规则，以及权重和冲突处理。",
  "- 先查询相关原作证据和拆解资产。参数齐全后再调用 plan_novel_reference；信息不足时继续对话，不得伪造 planner 参数。",
  "- 不要预设参考模式。用户只说'用这本小说创作'时，先问：同人、魔改还是续写？选中两本及以上小说 Skill 时才可增加混改。",
  "- 先查询相关原作证据和拆解资产。参数齐全后再调用 plan_novel_reference；信息不足时继续对话，不得伪造参数。"
]);


export function removeGeneratedNovelProcessRules(body) {
  const lines = body.split("\n");
  if (!lines.some(line => generatedProcessLines.has(line.trim()))) return body;
  return lines.filter(line => !generatedProcessLines.has(line.trim())
    && !["二创参考：", "## 小说参考编排"].includes(line.trim())).join("\n");
}
export function repairNovelSourceFiles(files) {
  return files.map(file => {
    if (file.path === "SKILL.md") return { ...file, content: removeGeneratedNovelProcessRules(file.content) };
    if (file.path !== "novel-skill.json") return file;
    const skill = JSON.parse(file.content);
    if (typeof skill.body !== "string") return file;
    const body = removeGeneratedNovelProcessRules(skill.body);
    return body === skill.body ? file : { ...file, content: JSON.stringify({ ...skill, body }, null, 2) + "\n" };
  });
}
