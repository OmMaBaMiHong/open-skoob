import { unwrapAgentProfile } from "@skoob/core";
import { writingLabelMetadata } from "./deconstruction-labels.js";

type RecordValue = Record<string, unknown>;
const hidden = new Set(["displayLabels", "entityId", "entity_id", "entity_uid", "agent_uid", "graph_id", "profile_input_hash", "profiled_at", "sourceRevision", "fieldStates", "sourceAssetRefs", "content",
  // 本地档案的内部记账：检索证据与来源标记，章节事实另有展示，不当档案字段给读者看
  "localEvidence", "profileSource"]);

/**
 * 旧版本地档案把喂给模型的原始材料（「A -[RELATED_TO]-> B：…」关系事实 + 成段章节摘要）
 * 直接写进了简介。这种文本不是档案，读取时不展示；关系和章节在档案里另有结构化呈现。
 */
export function isRawContextDump(text: string): boolean {
  return /[-–—]\[[A-Z_]+\][-–—]*>/u.test(text) || /^第\d+章：/mu.test(text) && text.length > 300;
}
const aliases: Record<string,string> = {plot_weight:"plotWeight",flow_tags:"flowTags",agent_type:"type",agentType:"type"};
const labels: Record<string,string> = {roles:"内部角色", cards:"关联档案", relations:"关联说明", conclusions:"分析结论", belongsTo:"归属", behavior:"行为模式", description:"说明", desc:"说明", text:"内容", from:"起点", to:"终点"};

/** Read-only compatibility: existing profile envelopes stay intact in storage. */
export function entityProfileFields(row: RecordValue): Array<{label:string;value:string}> {
  return entityProfileEntries(row).map(({label,value})=>({label,value}));
}

/** Preserve source keys for category-specific presentation without guessing from translated labels. */
export function entityProfileEntries(row: RecordValue): Array<{key:string;label:string;value:string}> {
  let extra: RecordValue = {};
  try { const value = JSON.parse(String(row.extra ?? "{}")); if(value && typeof value === "object" && !Array.isArray(value)) extra=value; } catch { /* legacy empty profile */ }
  const profile = unwrapAgentProfile(extra, String(row.name)) ?? extra;
  const merged: RecordValue = {...profile};
  for(const key of ["persona","goal","conflict","abilities","appearance","bio","relationships","growth","plotWeight","flowTags"]) {
    const value=row[key];
    if(value!==undefined && value!==null && value!=="" && (!Array.isArray(value)||value.length)) merged[key]=value;
  }
  if (row.typeLabel) merged.typeLabel=row.typeLabel;
  const fields: Array<{key:string;label:string;value:string}> = [];
  let sourceKey="";
  const visit = (value: unknown, key: string, path: string[], metadata: unknown): void => {
    if(hidden.has(key) || value===null || value===undefined || value==="") return;
    if(typeof value==="string" && isRawContextDump(value)) return;
    const label=key==="typeLabel" ? "原始设定分类" : writingLabelMetadata("asset-field",aliases[key]??key,metadata).labelZh ?? labels[key] ?? key;
    const next=[...path,label];
    if(Array.isArray(value)) {
      if(value.every(item=>typeof item!=="object")) {
        if(value.length) fields.push({key:sourceKey,label:next.join(" · "),value:value.join("、")});
      } else value.forEach((item,index)=> {
        const rec=item && typeof item==="object" ? item as RecordValue : {};
        const itemPath=[...next,String(rec.name??index+1)];
        for(const [child,childValue] of Object.entries(rec)) if(child!=="name") visit(childValue,child,itemPath,rec.displayLabels??metadata);
      });
    } else if(typeof value==="object") {
      const rec=value as RecordValue;
      for(const [child,childValue] of Object.entries(rec)) visit(childValue,child,next,rec.displayLabels??metadata);
    } else {
      let text=String(value);
      if(key==="tier") text=value==="major"?"主要":value==="minor"?"次要":text;
      if(key==="type") text=writingLabelMetadata("entity-kind",text,metadata).labelZh??text;
      fields.push({key:sourceKey,label:next.join(" · "),value:text});
    }
  };
  const order=["typeLabel","type","tier","plotWeight","persona","appearance","bio","goal","conflict","abilities","relationships","growth","flowTags"];
  const rank=(key:string) => {const index=order.indexOf(aliases[key]??key);return index<0?order.length:index;};
  for(const [rawKey,value] of Object.entries(merged).sort(([a],[b])=>rank(a)-rank(b))) {
    if(rawKey==="name") continue;
    const key=aliases[rawKey]??rawKey;
    if(rawKey!==key && merged[key]!==undefined) continue;
    sourceKey=key;
    visit(value,key,[],merged.displayLabels);
  }
  return fields;
}
