import { z } from "zod";
import { retrieveNarrativeMemory } from "@skoob/memory/narrative-retrieval";
import { AgentCardSchema, normalizeAgentRecord, type AgentProfileChange } from "./agent-sync.js";
import { RuntimeStateDeltaSchema, CurrentStateStateSchema, HooksStateSchema, ChapterSummariesStateSchema, type RuntimeStateDelta } from "../models/runtime-state.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { closeModelJsonObject, parseModelJson } from "../utils/model-json.js";
import { parseCurrentStateFacts, parsePendingHooksMarkdown, parseChapterSummariesMarkdown } from "../utils/story-markdown.js";
import { splitChapterAgentCards } from "../utils/length-metrics.js";

const ProfileFields = AgentCardSchema.pick({ name:true,kind:true,type:true,tier:true,plot_weight:true,flow_tags:true,persona:true,bio:true,appearance:true,goal:true,conflict:true,abilities:true,relationships:true,growth:true }).partial();
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export interface ChapterChanges {
  readonly present: boolean;
  readonly runtimeStateDelta?: RuntimeStateDelta;
  readonly profileChanges: ReadonlyArray<AgentProfileChange>;
  readonly warnings: ReadonlyArray<string>;
  readonly profileWarnings?: ReadonlyArray<string>;
  readonly relations?: ReadonlyArray<Readonly<Record<string,unknown>>>;
}

/** A literal format example carries no changes. Other malformed blocks remain available for repair. */
export function inspectChapterChangesSyntax(raw: string) {
  const valid: string[] = [], invalid: string[] = [], errors: string[] = [];
  const content = raw.replace(/<CHAPTER_CHANGES_JSON>([\s\S]*?)(<\/CHAPTER_CHANGES_JSON>|$)/giu, (block, json: string, closing: string) => {
    if (json.trim() === "...") return "";
    try {
      parseModelJson(json);
      if (!closing) {
        const repaired = `${block}</CHAPTER_CHANGES_JSON>`;
        valid.push(repaired);
        return repaired;
      }
      valid.push(block);
    } catch (error) {
      const recovered = closing ? closeModelJsonObject(json) : undefined;
      if (recovered !== undefined) {
        const opening = block.slice(0, block.length - json.length - closing.length);
        const repaired = opening + recovered + closing;
        valid.push(repaired);
        return repaired;
      }
      invalid.push(block);
      errors.push(error instanceof Error ? error.message : String(error));
    }
    return block;
  });
  if (content !== raw && !valid.length && !invalid.length) {
    errors.push("本章变化块仅包含占位符，需要补齐实际变化。");
  }
  return { content, valid, invalid, errors };
}

/** Formatting/reference checks only; this does not claim to prove semantic truth. */
export function chapterQuoteMatches(prose: string, quote: string): boolean {
  const compact = (text: string) => text.normalize("NFKC").replace(/\s+/gu, "");
  const source = compact(prose), exact = compact(quote);
  if (!exact) return false;
  if (source.includes(exact)) return true;
  const spans = quote.split(/…+|\.{3,}/u).map(compact).filter(Boolean);
  if (spans.length < 2) return false;
  let offset = 0;
  for (const span of spans) {
    const index = source.indexOf(span, offset);
    if (index < 0) return false;
    offset = index + span.length;
  }
  return true;
}

/** Bad fields stay visible while independent valid fields remain usable. */
export function parseChapterChanges(raw: string, options: { chapterNumber: number; profiles: ReadonlyArray<Record<string, unknown>>; hookIds?: ReadonlyArray<string> }): ChapterChanges {
  const profileWarnings:string[]=[];
  const warnings: string[] = [], profileChanges: AgentProfileChange[] = [],relations:Record<string,unknown>[]=[];
  const warnProfile=(message:string)=>{warnings.push(message);profileWarnings.push(message);};
  let relationsProvided=false;
  const prose = splitChapterAgentCards(raw).prose;
  let runtimeStateDelta: RuntimeStateDelta | undefined;
  const blocks = [...raw.matchAll(/<CHAPTER_CHANGES_JSON>\s*([\s\S]*?)\s*<\/CHAPTER_CHANGES_JSON>/giu)];
  if (!blocks.length) return { present:false, profileChanges, profileWarnings:["本章档案字段变化未返回，旧档案保持原样。"], warnings:["本章变化块缺失或未完整返回；正文已保留，旧记录保持原样。"] };
  for (const block of blocks) {
    let data: Record<string, unknown> | undefined;
    try { data = record(parseModelJson(block[1]!)); } catch { /* Keep later independent blocks. */ }
    if (!data) { warnings.push("本章变化块格式无效，原始响应已保留。"); continue; }
    const delta = record(data.runtimeStateDelta);
    const profileItems = Array.isArray(data.profiles) ? data.profiles : delta?.profiles;
    const relationItems = Array.isArray(data.relations) ? data.relations : delta?.relations;
    if (delta) {
      const clean: Record<string, unknown> = { chapter:options.chapterNumber };
      if (delta.chapter !== undefined && delta.chapter !== options.chapterNumber) warnings.push("章变化编号已按当前章规范化。");
      for (const [key, value] of Object.entries(delta)) {
        if (key === "chapter") continue;
        // Only relocate arrays when no canonical list was supplied. Validate their contents below.
        if (Array.isArray(value) && (key === "profiles" && value === profileItems || key === "relations" && value === relationItems)) continue;
        const schema = RuntimeStateDeltaSchema.shape[key as keyof typeof RuntimeStateDeltaSchema.shape];
        if (!schema) { warnings.push(`未知章变化字段 ${key} 已保留待核对。`); continue; }
        if (key === "currentStatePatch" && record(value)) {
          const patch: Record<string, unknown> = {};
          const shape = RuntimeStateDeltaSchema.shape.currentStatePatch.unwrap().shape;
          for (const [field, fieldValue] of Object.entries(record(value)!)) {
            const fieldSchema = shape[field as keyof typeof shape];
            const parsed = fieldSchema?.safeParse(fieldValue);
            if (parsed?.success) patch[field] = parsed.data;
            else warnings.push(`状态字段 ${field} 格式无效，原字段保留。`);
          }
          clean[key] = patch;
        } else if (key === "hookOps" && record(value)) {
          const ops: Record<string, unknown> = {};
          const shape = RuntimeStateDeltaSchema.shape.hookOps.removeDefault().shape;
          for (const [kind, values] of Object.entries(record(value)!)) {
            const opSchema = shape[kind as keyof typeof shape];
            if (!opSchema || !Array.isArray(values)) { warnings.push(`伏笔操作 ${kind} 格式无效。`); continue; }
            ops[kind] = values.flatMap(item => {
              const parsed = opSchema.removeDefault().element.safeParse(item);
              if (!parsed.success) { warnings.push(`伏笔操作 ${kind} 有无效项，旧记录保留。`); return []; }
              const id = typeof parsed.data === "string" ? parsed.data : parsed.data.hookId;
              if (options.hookIds && !options.hookIds.includes(id)) { warnings.push(`伏笔引用 ${id} 不在本章提供的旧伏笔中；新伏笔请使用候选。`); return []; }
              return [parsed.data];
            });
          }
          clean[key] = ops;
        } else if (Array.isArray(value)) {
          const arraySchema = schema instanceof z.ZodDefault ? schema.removeDefault() : schema;
          clean[key] = arraySchema instanceof z.ZodArray ? value.flatMap(item => {
            const parsed = arraySchema.element.safeParse(item);
            if (parsed.success) return [parsed.data];
            warnings.push(`章变化 ${key} 有无效项，其余项保留。`); return [];
          }) : value;
        } else {
          const normalized = key === "chapterSummary" && record(value) ? { ...record(value),chapter:options.chapterNumber } : value;
          const parsed = schema.safeParse(normalized);
          if (parsed.success) clean[key] = parsed.data;
          else warnings.push(`章变化 ${key} 格式无效，旧记录保留。`);
        }
      }
      const next = RuntimeStateDeltaSchema.parse(clean);
      runtimeStateDelta = runtimeStateDelta ? {
        ...runtimeStateDelta, ...next,
        currentStatePatch:{...runtimeStateDelta.currentStatePatch,...next.currentStatePatch},
        hookOps:{upsert:[...runtimeStateDelta.hookOps.upsert,...next.hookOps.upsert],mention:[...runtimeStateDelta.hookOps.mention,...next.hookOps.mention],resolve:[...runtimeStateDelta.hookOps.resolve,...next.hookOps.resolve],defer:[...runtimeStateDelta.hookOps.defer,...next.hookOps.defer]},
        newHookCandidates:[...runtimeStateDelta.newHookCandidates,...next.newHookCandidates],
        chapterSummary:next.chapterSummary??runtimeStateDelta.chapterSummary,
        subplotOps:[...runtimeStateDelta.subplotOps,...next.subplotOps],
        emotionalArcOps:[...runtimeStateDelta.emotionalArcOps,...next.emotionalArcOps],
        characterMatrixOps:[...runtimeStateDelta.characterMatrixOps,...next.characterMatrixOps],
        notes:[...runtimeStateDelta.notes,...next.notes],
      } : next;
    } else warnings.push("本章状态变化缺失，旧状态与伏笔保持原样。");
    if(Array.isArray(relationItems)) {relationsProvided=true;for(const item of relationItems) {
      const relation=record(item);
      if(!relation||typeof relation.from!=="string"||!relation.from.trim()||typeof relation.to!=="string"||!relation.to.trim()||typeof relation.type!=="string"||!relation.type.trim()) {warnings.push('本章关系有无效的起点、终点或类型，其余关系保留。');continue;}
      relations.push({...relation,from:relation.from.trim(),to:relation.to.trim(),type:relation.type.trim()});
    }} else warnings.push('本章关系变化未提供，既有关系保持原样。');
    if (!Array.isArray(profileItems)) { warnProfile("本章档案字段变化缺失，旧档案保持原样。"); continue; }
    for (const item of profileItems) {
      const change = record(item), fields = record(change?.fields);
      if (!change || !fields || typeof change.ref !== "string") { warnProfile("档案变化缺少字段或身份引用，原项保留待补。"); continue; }
      const byUid = change.ref.startsWith("profile:");
      const id = byUid ? change.ref.slice(8) : undefined;
      const name = change.ref.startsWith("new:") ? change.ref.slice(4).trim() : undefined;
      const matches = options.profiles.filter(profile => byUid ? (profile.uid ?? profile.agent_uid) === id : profile.name === name);
      if (matches.length > 1 || byUid && matches.length !== 1 || !byUid && !name) { warnProfile(`档案身份 ${change.ref} 无法唯一对应本章资料，未认领身份。`); continue; }
      const selected = matches[0], normalized = selected ? { ...selected,...normalizeAgentRecord(selected) } : undefined;
      const evidence = Array.isArray(change.evidence) ? change.evidence.map(record).filter((entry): entry is Record<string,unknown> => !!entry) : [];
      const accepted: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(fields)) {
        const schema = ProfileFields.shape[field as keyof typeof ProfileFields.shape];
        const parsed = schema?.safeParse(value);
        if (!parsed?.success || parsed.data === undefined) { warnProfile(`档案 ${change.ref} 字段 ${field} 格式无效，旧字段保留。`); continue; }
        if (!evidence.some(item => item.field === field && typeof item.quote === "string" && chapterQuoteMatches(prose,item.quote))) { warnProfile(`档案 ${change.ref} 字段 ${field} 缺少可对应的正文引用，旧字段保留。`); continue; }
        accepted[field] = parsed.data;
      }
      if (!Object.keys(accepted).length) continue;
      profileChanges.push({ ...(selected && typeof (selected.uid ?? selected.agent_uid) === "string" ? {uid:String(selected.uid ?? selected.agent_uid)} : {}),
        name:String(selected?.name ?? name), fields:accepted, evidence,
        // An unseen existing profile must not be overwritten as though its old fields were supplied.
        before:Object.fromEntries(Object.keys(accepted).map(field => [field,normalized?.[field] ?? null])) });
    }
  }
  return { present:true, runtimeStateDelta, profileChanges, profileWarnings, ...(relationsProvided?{relations}:{}), warnings };
}

/** Reuse Composer's narrative selector with authority files only, never a paid derived-memory decision. */
export async function prepareChapterChangeContext(options: { bookId:string;chapterNumber:number;goal:string;profiles:ReadonlyArray<Record<string,unknown>> }) {
  const persistence = getBookPersistence();
  const paths = ["story/state/current_state.json","story/state/hooks.json","story/state/chapter_summaries.json","story/current_state.md","story/pending_hooks.md","story/chapter_summaries.md"];
  const unavailable:string[]=[];
  const entries = await Promise.all(paths.map(async path => {
    try {return [path,await persistence.readFile(options.bookId,path)] as const;}
    catch {unavailable.push(path);return [path,null] as const;}
  }));
  const files = Object.fromEntries(entries);
  const json = <S extends z.ZodTypeAny>(path:string,schema:S):z.output<S>|undefined => { try { return schema.parse(JSON.parse(files[path] ?? "")); } catch { return undefined; } };
  const facts = json("story/state/current_state.json",CurrentStateStateSchema)?.facts ?? parseCurrentStateFacts(files["story/current_state.md"] ?? "",Math.max(0,options.chapterNumber-1));
  const hooks = json("story/state/hooks.json",HooksStateSchema)?.hooks ?? parsePendingHooksMarkdown(files["story/pending_hooks.md"] ?? "");
  const summaries = json("story/state/chapter_summaries.json",ChapterSummariesStateSchema)?.rows ?? parseChapterSummariesMarkdown(files["story/chapter_summaries.md"] ?? "");
  const selection = await retrieveNarrativeMemory({bookDir:`books/${options.bookId}`,chapterNumber:options.chapterNumber,goal:options.goal,mustKeep:options.profiles.flatMap(profile => typeof profile.name === "string" ? [profile.name] : [])}, {
    load:async()=>({facts,hooks,summaries,volumeSummariesMarkdown:""}),openProjection:async()=>null,projectionLocation:()=>"",
  });
  return {files,hookIds:selection.hooks.map(hook=>hook.hookId),prompt:JSON.stringify({currentState:selection.facts,pendingHooks:selection.hooks,recentSummaries:selection.summaries,
    ...(unavailable.length?{unavailableSources:unavailable}:{}),
    // Full cards are already in the writer's character slice; do not send them twice.
    profileReferences:options.profiles.map(profile=>({name:profile.name,ref:typeof (profile.uid??profile.agent_uid)==="string"?`profile:${profile.uid??profile.agent_uid}`:`new:${profile.name}`}))})};
}

/**
 * 正文末尾 CHAPTER_CHANGES_JSON 的协议文本。JSON 键是程序解析的数据契约；
 * chapterSummary 各要素的写法口径（summarySpec）来自「章节章纲 Skill」的
 * 「章摘要口径」节——用户订阅覆盖即可换标准，缺省回落内置。
 */
export function chapterChangesProtocol(chapterNumber:number,summarySpec?:string):string {
  return `正文结束后，在同一次响应末尾附 <CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":${chapterNumber},"currentStatePatch":{},"hookOps":{"upsert":[],"mention":[],"resolve":[],"defer":[]},"newHookCandidates":[],"chapterSummary":{"chapter":${chapterNumber},"title":"本章标题","characters":"本章人物","events":"实际事件摘要","stateChanges":"实际状态变化","hookActivity":"伏笔变化"}},"profiles":[],"relations":[]}</CHAPTER_CHANGES_JSON>。只写本章已经发生的变化，不补大纲未来剧情，不重写完整追踪文件。currentStatePatch可用currentLocation/protagonistState/currentGoal/currentConstraint/currentAlliances/currentConflict。旧伏笔沿用提供的hookId，新伏笔放newHookCandidates（type/expectedPayoff/notes），不自编hookId。档案仅输出本章实际改变的fields，保留字段原有有效事实；每项格式为{"ref":"提供的profile:UID，或新实体new:实际名字","fields":{"bio":"合并后的该字段值"},"evidence":[{"field":"bio","quote":"逐字引用本章正文原句"}]}。不认领未提供的UID，同名不明就保留待补；无档案变化输出profiles:[]。relations只记录本章有依据的实体关系，每项为{"from":"已提供的唯一实体名字","to":"已提供的唯一实体名字","type":"关系类型","evidence":"可选正文原句","chapters":[${chapterNumber}]}，无变化输出[]，不要让程序重新从正文提取。程序会拆分保存，附带数据不属于正文，不需要额外调用模型整理、验证或存档。${summarySpec?`\n\n## 章摘要口径\n${summarySpec}`:""}`;
}
