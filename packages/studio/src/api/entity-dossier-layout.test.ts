import {expect,it} from "vitest";
import {buildDossierLayout} from "./entity-dossier-layout.js";

it.each([
  ["Organization","组织制度与分工"],["Location","空间与通行"],["Artifact","代价、限制与状态"],
  ["Rule","触发与适用范围"],["Resource","来源、获取与限制"],
])("%s 有自己的档案分区，不把旧人设当专属属性",(type,title)=>{
  const view=buildDossierLayout({type,name:"实体",persona:"旧人设",bio:"概述",extra:'{}'});
  expect(view.sections.some(s=>s.title===title)).toBe(true);
  expect(view.sections.flatMap(s=>s.fields).some(f=>f.value==="旧人设")).toBe(false);
  expect(view.legacyFields.some(f=>f.value==="旧人设")).toBe(true);
});
it("规则的真实扩展字段按语义组织，未知类别仍保留动态字段",()=>{
 const row={name:"规则",type:"Rule",extra:JSON.stringify({range:"全城",restrictions:"被黄金阻隔",duration:"五分钟",new_fact:"新事实"})};
 const view=buildDossierLayout(row);
 expect(view.sections.find(s=>s.key==="trigger")?.fields.map(f=>f.value)).toEqual(expect.arrayContaining(["全城","五分钟"]));
 expect(view.sections.find(s=>s.key==="limits")?.fields.some(f=>f.value==="被黄金阻隔")).toBe(true);
 expect(view.sections.find(s=>s.key==="additional")?.fields.some(f=>f.value==="新事实")).toBe(true);
 expect(buildDossierLayout({...row,type:"NewEntityKind"}).sections[0]?.fields.some(f=>f.value==="新事实")).toBe(true);
});
const relation=(type:string,kind="角色",direction:"incoming"|"outgoing"="incoming"):DossierRelation=>({id:type,name:type,type,kind,direction,relation:type,evidence:["已有事实"],uncertain:false});
