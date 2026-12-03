import { z } from 'zod';
import { AgentCardSchema, normalizeAgentRecord } from './agent-sync.js';
import type { AgentProfileChange } from './agent-sync.js';
import { parseModelJson } from '../utils/model-json.js';

const FactSchema = z.object({description:z.string(),quote:z.string().min(1)});
const ObservationSchema = z.object({entities:z.array(z.object({name:z.string().min(1),type:z.string().optional(),facts:z.array(FactSchema)}))});
export type ChapterObservation = z.infer<typeof ObservationSchema>;
const FieldsSchema = AgentCardSchema.pick({name:true,kind:true,type:true,tier:true,plot_weight:true,flow_tags:true,
  persona:true,bio:true,appearance:true,goal:true,conflict:true,abilities:true,relationships:true,growth:true}).partial().strip();
const ChangeSchema = z.object({ref:z.string(),fields:FieldsSchema,evidence:z.array(z.object({field:z.string(),quote:z.string().min(1)}))});

function block(text:string,tag:string):unknown|undefined {
  const match=text.match(new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`,'i'));
  return match ? parseModelJson(match[1]!) : undefined;
}
function uid(profile:Readonly<Record<string,unknown>>):string|undefined {
  const value=profile.uid ?? profile.agent_uid;
  return typeof value==='string' && value ? value : undefined;
}

/** Raw model output is checkpointed by the caller before interpreting facts. */
export function parseChapterObservation(text:string,prose:string):ChapterObservation|undefined {
  const raw=block(text,'CHAPTER_OBSERVATIONS_JSON');
  if (raw===undefined) return undefined;
  const parsed=ObservationSchema.parse(raw);
  for (const entity of parsed.entities) for (const fact of entity.facts) {
    if (!prose.includes(fact.quote)) throw new Error(`实体 ${entity.name} 的观察缺少正文依据：${fact.quote}`);
  }
  return parsed;
}

export function renderProfileObservationContext(observation:ChapterObservation,profiles:ReadonlyArray<Readonly<Record<string,unknown>>>,candidates:ReadonlyArray<Readonly<Record<string,unknown>>>=[]):string {
  return JSON.stringify(observation.entities.map((entity,index)=>({ref:`entity-${index+1}`,...entity,
    profiles:profiles.filter(profile=>profile.name===entity.name).map(profile=>({ref:uid(profile)?`profile:${uid(profile)}`:undefined,...profile})),
    candidates:candidates.filter(card=>card.name===entity.name).map(card=>FieldsSchema.parse(card)),
  })));
}

export class ChapterProfileChangeError extends Error {
  constructor(message:string,readonly changes:ReadonlyArray<AgentProfileChange>) {super(message);this.name='ChapterProfileChangeError';}
}

/** References can select only observed entities and server-read book profiles. */
export function parseChapterProfileChanges(text:string,observation:ChapterObservation,profiles:ReadonlyArray<Readonly<Record<string,unknown>>>,prose:string):ReadonlyArray<AgentProfileChange>|undefined {
  const raw=block(text,'PROFILE_CHANGES_JSON');
  if (raw===undefined) return undefined;
  const entries=z.array(z.unknown()).parse(raw);
  const changes:AgentProfileChange[]=[];
  const errors:string[]=[];
  for (const entry of entries) {
    try {
      const change=ChangeSchema.parse(entry);
      const index=Number(change.ref.replace(/^entity-/,''))-1;
      let entity=change.ref.startsWith('entity-') ? observation.entities[index] : undefined;
      let selected:Readonly<Record<string,unknown>>|undefined;
      if (change.ref.startsWith('profile:')) {
        selected=profiles.find(profile=>uid(profile)===change.ref.slice('profile:'.length));
        entity=observation.entities.find(item=>item.name===selected?.name);
      }
      if (!entity) throw new Error(`档案变化引用未观察的实体：${change.ref}`);
      const candidates=profiles.filter(profile=>profile.name===entity.name);
      if (!selected && candidates.length>1) throw new Error(`实体 ${entity.name} 有多个身份，请按提供的 profile 引用区分`);
      selected??=candidates[0];
      const fields=change.fields;
      if (!Object.keys(fields).length) continue;
      for (const field of Object.keys(fields)) {
        if (!change.evidence.some(e=>e.field===field && prose.includes(e.quote) && entity!.facts.some(f=>f.quote===e.quote))) {
          throw new Error(`实体 ${entity.name} 字段 ${field} 缺少本章观察依据`);
        }
      }
      changes.push({...(selected && uid(selected)?{uid:uid(selected)}:{}),name:fields.name??entity.name,
        fields:{...(!selected && entity.type?{kind:entity.type}:{}),...fields},
        ...(selected?{before:Object.fromEntries(Object.keys(fields).map(field=>[field,({...selected,...normalizeAgentRecord(selected)})[field]??null]))}:{}),
        evidence:change.evidence});
    } catch(error) { errors.push(error instanceof Error?error.message:String(error)); }
  }
  if (errors.length) throw new ChapterProfileChangeError(errors.join('；'),changes);
  return changes;
}

export const CHAPTER_OBSERVATION_PROTOCOL = `
在原观察结果之后输出 <CHAPTER_OBSERVATIONS_JSON>{"entities":[{"name":"实际实体名","type":"人物/Location/Organization/Artifact/Ability/Concept等实际种类","facts":[{"description":"正文明确事实","quote":"逐字复制的正文依据"}]}]}</CHAPTER_OBSERVATIONS_JSON>。
包含所有实际出现或提到的实体；事实少就少写，不补造完整档案，不生成或认领 UID。没有实体时输出 entities:[]。`;

export const CHAPTER_PROFILE_CHANGE_PROTOCOL = `
在原状态输出之外输出 <PROFILE_CHANGES_JSON>[{"ref":"提供的 entity-N 或 profile:UID 引用","fields":{"bio":"合并后的该字段值"},"evidence":[{"field":"bio","quote":"原观察中的正文原句"}]}]</PROFILE_CHANGES_JSON>。
只更新本章观察证实且旧档案尚未包含的字段，保留该字段原有有效事实。语义重复、只被提到、未变化的实体不输出；无变化输出 []。
fields 只用 ${Object.keys(FieldsSchema.shape).join("/")}。每个更新字段附观察原句依据。不要重写整卡或补满缺项，不改私人记忆、技能或 UID。
本章证实人物的新身份、稳定性格、行事风格或人物原型时，用 flow_tags 记录有正文依据的简短标签。沿用同义的已有标签，保留原有有效标签。
同名多身份使用提供的 profile 引用定位；不能确定就说明该实体缺项，不任意合并。candidates 是同一次正文产出的新卡候选，只采用正文依据支持的字段，不将其当已有权威档案。档案变化只依据正文观察与旧档案，不从尚未验证的状态候选反推。`;
