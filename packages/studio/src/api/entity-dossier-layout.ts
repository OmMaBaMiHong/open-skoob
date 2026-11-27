import { writingLabelMetadata } from "./deconstruction-labels.js";
import { entityProfileEntries } from "./deconstruction-profile-fields.js";

export type DossierCategory = "character" | "organization" | "location" | "artifact" | "rule" | "resource" | "generic";
type Field = {label:string;value:string};
export interface DossierLayout {
  category: DossierCategory;
  title: string;
  sections: Array<{key:string;title:string;fields:Field[];emptyText:string}>;
  legacyFields: Field[];
}
const categories: Record<string,DossierCategory> = {
  Character:"character",Organization:"organization",Faction:"organization",Group:"organization",Team:"organization",
  Location:"location",Place:"location",Artifact:"artifact",Item:"artifact",Rule:"rule",WorldRule:"rule",Resource:"resource",
};
export const dossierCategory = (type:string):DossierCategory => categories[type]??"generic";
type Section = [string,string,string[],string];
const common = ["type","typeLabel","tier","plotWeight","flowTags"];
const specs: Record<DossierCategory,{title:string;sections:Section[]}> = {
  character:{title:"人物档案",sections:[["profile","人物设定",[],"尚无人物设定"]]},
  organization:{title:"势力档案",sections:[
    ["overview","组织概况",["bio","summary","description","appearance","organization_type"],"尚无组织概况，参见章节事实"],
    ["structure","组织制度与分工",["structure","hierarchy","ranks","departments","leadership","roles"],"尚无单独保存的制度或职务分工，已知成员见组织架构"],
    ["resources","目标与资源",["goal","abilities","resources","territory","agenda"],"尚无单独保存的目标与资源说明"],
  ]},
  location:{title:"地点档案",sections:[
    ["overview","地点与环境",["bio","summary","description","appearance","atmosphere","location_type","location_state"],"尚无地点概况，参见章节事实"],
    ["space","空间与通行",["geography","coordinates","key_rooms","connected_places","routes","access","entrances"],"尚无结构化的空间或通行资料，不推测坐标"],
    ["hazards","环境特性与风险",["abilities","danger_level","phenomena","restrictions","hazards"],"尚无单独保存的环境风险说明"],
  ]},
  artifact:{title:"器物档案",sections:[
    ["overview","形态与来历",["bio","summary","description","appearance","origin","artifact_kind","material"],"尚无器物形态与来历资料"],
    ["function","功能与使用方式",["abilities","key_function","functions","usage","activation","restart_combination"],"尚无单独保存的功能与使用方式"],
    ["limits","代价、限制与状态",["restrictions","limitations","cost","side_effects","control_state","life_curse","time_reset_rule","durability"],"尚无结构化的代价、限制或状态记录"],
  ]},
  rule:{title:"世界规则",sections:[
    ["mechanism","规则机制",["bio","summary","description","abilities","mechanism","effect","domain_layers","source"],"尚无规则机制说明，参见章节事实"],
    ["trigger","触发与适用范围",["trigger","triggers","conditions","activation","range","scope","duration","restart_duration","manifestations"],"尚无单独保存的触发条件或适用范围"],
    ["limits","限制、代价与例外",["restrictions","limitations","cost","exceptions","countermeasures"],"尚无结构化的限制、代价或例外说明"],
  ]},
  resource:{title:"资源档案",sections:[
    ["properties","形态与特性",["bio","summary","description","appearance","properties","material","rarity"],"尚无资源特性说明，参见章节事实"],
    ["uses","功能与用途",["abilities","functions","uses","usage","processing"],"尚无单独保存的功能与用途"],
    ["supply","来源、获取与限制",["source","origin","acquisition","availability","quantity","price","restrictions","limitations","cost"],"尚无结构化的来源、获取或限制记录"],
  ]},
  generic:{title:"设定档案",sections:[["profile","设定资料",[],"尚无整理后的设定资料"]]},
};

/** Presentation only: legacy prose is retained, never reinterpreted as extracted facts. */
export function buildDossierLayout(row:Record<string,unknown>):DossierLayout {
  const category=dossierCategory(String(row.type)), spec=specs[category];
  const entries=entityProfileEntries(row);
  if(category==="character"||category==="generic") return {category,title:spec.title,sections:[{key:"profile",title:spec.sections[0]![1],fields:entries.map(({label,value})=>({label,value})),emptyText:spec.sections[0]![3]}],legacyFields:[]};
  const legacyKeys=["persona","growth","conflict",...(category==="organization"?[]:["goal"])];
  const legacyFields=entries.filter(f=>legacyKeys.includes(f.key)).map(({label,value})=>({label,value}));
  const entityKind=writingLabelMetadata("entity-kind",String(row.type)).labelZh??String(row.type);
  for(const field of entries.filter(f=>f.key==="type"&&f.value!==entityKind)) legacyFields.push({label:"旧模板类型",value:field.value});
  const semanticLabels:Record<string,string>={bio:"已存概述",appearance:category==="location"?"环境描述":"外观与形态",abilities:category==="rule"?"机制与效果":category==="location"?"环境特性":"功能与资源",goal:"组织目标",tier:"重要程度",type:"设定类型"};
  const used=new Set([...legacyKeys,...common]);
  const sections=spec.sections.map(([key,title,keys,emptyText])=>{
    keys.forEach(k=>used.add(k));
    return {key,title,emptyText,fields:entries.filter(f=>keys.includes(f.key)).map(f=>({label:semanticLabels[f.key]??f.label,value:f.value}))};
  });
  const additional=entries.filter(f=>!used.has(f.key)).map(({label,value})=>({label,value}));
  if(additional.length) sections.push({key:"additional",title:"补充设定",fields:additional,emptyText:""});
  const metadata=[{label:"设定分类",value:entityKind},...entries.filter(f=>common.includes(f.key)&&f.key!=="type").map(f=>({label:semanticLabels[f.key]??f.label,value:f.value}))];
  if(metadata.length) sections.push({key:"metadata",title:"分类与索引",fields:metadata,emptyText:""});
  return {category,title:spec.title,sections,legacyFields};
}
