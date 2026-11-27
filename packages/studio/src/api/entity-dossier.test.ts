import {expect,it,vi} from "vitest";
import {readEntityDossier, buildStructure, relationTable, roleOf, type DossierEdge} from "./entity-dossier.js";
const node=(id:string,name:string,type="Character")=>({id,name,type});
const edge=(other:any,type:string,outgoing:boolean,labels:string[]=[],evidence:string[]=["依据"]):DossierEdge=>({other,type,outgoing,labels,polarity:"",evidence,events:[]});

it("组织架构由「成员」边的方向决定：成员进下方，按身份分组；首领单列；成员不会被当成上级",()=>{
 const tarot=[edge(node("klein","克莱恩"),"MEMBER_OF",false,["创立","愚者"]),edge(node("audrey","奥黛丽"),"MEMBER_OF",false,["成员"]),
   edge(node("church","黑夜教会","Organization"),"MEMBER_OF",true),edge(node("sub","塔罗会外围","Organization"),"MEMBER_OF",false)];
 const {structure,used}=buildStructure("organization",tarot);
 expect(structure?.title).toBe("组织架构");
 expect(structure?.above).toEqual([{label:"上级组织",nodes:[expect.objectContaining({id:"church"})]}]);
 expect(structure?.below.map(t=>[t.label,t.nodes.map(n=>n.id)])).toEqual([["首领",["klein"]],["成员",["audrey"]],["下属组织",["sub"]]]);
 expect(used.size).toBe(4);
});

it("人物：所属势力/师父在上，徒弟/下属在下；结构里出现的人不再进关系表",()=>{
 const edges=[edge(node("org","塔罗会","Organization"),"MEMBER_OF",true,["成员"]),edge(node("master","药老"),"MENTORS",false),
   edge(node("disciple","小医仙"),"MENTORS",true),edge(node("foe","纳兰嫣然"),"HOSTILE_TO",true,["退婚"]),edge(node("foe","纳兰嫣然"),"HOSTILE_TO",false,["仇人"])];
 const {structure,used}=buildStructure("character",edges);
 expect(structure?.above.map(t=>t.label)).toEqual(["所属势力","师父"]);
 expect(structure?.below.map(t=>t.label)).toEqual(["徒弟"]);
 const rows=relationTable(edges,used);
 expect(rows).toHaveLength(1);
 expect(rows[0]).toMatchObject({name:"纳兰嫣然",category:"敌对",direction:"mutual",labels:["退婚","仇人"]});
});

it("地点的空间层级与驻扎势力；器物的持有者",()=>{
 const place=buildStructure("location",[edge(node("city","贝克兰德","Location"),"LOCATED_IN",true),edge(node("room","地下室","Location"),"LOCATED_IN",false),
   edge(node("church","教会","Organization"),"LOCATED_IN",false)]).structure;
 expect(place?.above.map(t=>t.label)).toEqual(["所属区域"]);
 expect(place?.below.map(t=>t.label)).toEqual(["内部地点","驻扎势力"]);
 expect(buildStructure("artifact",[edge(node("klein","克莱恩"),"OWNS",false)]).structure?.above[0]?.label).toBe("持有者");
 expect(buildStructure("rule",[edge(node("x","甲"),"RELATED_TO",true)]).structure).toBeNull();
});

it("身份识别：首领词优先，其次职位，认不出就是成员",()=>{
 expect(roleOf(["宗主"])).toBe("首领");expect(roleOf(["内门弟子"])).toBe("内门弟子");expect(roleOf(["加入"])).toBe("成员");
});

it("读档只读、限定本书；空栏目不出现，和简介重复的字段不再列",async()=>{
 const queries:string[]=[];
 const graph={executeRead:vi.fn(async(q:string,p:any)=>{
  queries.push(q);expect(p.graphId).toBe("book");
  if(q.includes("AS root")) return [{root:{id:"garden",name:"园丁",type:"Organization",summary:"城堡守卫",bio:"城堡守卫",plot_weight:29,agent_uid:"agent-garden"},id:"garden",nodeId:"n1"}];
  if(q.includes("AS relation")) return [{other:{id:"leader",name:"西蒙",type:"Character"},relation:{kind:"MEMBER_OF",raw_kinds:["统领"],summary:"西蒙统领园丁"},type:"MEMBER_OF",outgoing:false}];
  if(q.includes("AS chapter")) return [{chapter:1411,title:"一瞬间的袭击",summary:"二十六位园丁被击败",linked:true}];
  return [];
 })};
 const result=await readEntityDossier(graph,"book","garden");
 expect(result).toMatchObject({name:"园丁",agentUid:"agent-garden",mediaRef:{agentUid:"agent-garden",href:"/api/v1/agents/agent-garden/media"},summary:"城堡守卫",structure:{below:[{label:"首领",nodes:[{id:"leader"}]}]},relations:[],chapters:[{chapter:1411}]});
 expect(result?.sections.flatMap(s=>s.fields).some(f=>f.value==="城堡守卫")).toBe(false);
 expect(queries.every(q=>q.includes("$graphId"))).toBe(true);
 expect(queries.join(" ")).not.toMatch(/SET |CREATE |DELETE /);
});

it("首领不在成员里重复；既是师父又是徒弟的矛盾方向不进架构图，回到关系表",()=>{
 const org=buildStructure("organization",[edge(node("he","何欢"),"OWNS",false,["执掌"]),edge(node("he","何欢"),"MEMBER_OF",false,["成员"]),edge(node("song","宋玉"),"MEMBER_OF",false,["门人"])]).structure;
 expect(org?.below.map(t=>[t.label,t.nodes.map(n=>n.name)])).toEqual([["首领",["何欢"]],["成员",["宋玉"]]]);
 const edges=[edge(node("han","韩力"),"MENTORS",false),edge(node("han","韩力"),"MENTORS",true),edge(node("yan","燕如嫣"),"MENTORS",true)];
 const {structure,used}=buildStructure("character",edges);
 expect(structure?.above).toEqual([]);
 expect(structure?.below.map(t=>[t.label,t.nodes.map(n=>n.name)])).toEqual([["徒弟",["燕如嫣"]]]);
 expect(relationTable(edges,used)).toEqual([expect.objectContaining({name:"韩力",direction:"mutual"})]);
});

it("旧本地档案写进简介的原始材料（关系事实 + 章节摘要）不当简介显示，内部字段不进档案",async()=>{
 const dump="佛尔思 –[RELATED_TO]–> 扮演法：从奥黛丽处得知扮演法\n克莱恩 –[RELATED_TO]–> 扮演法：以扮演法消化魔药";
 const graph={executeRead:async(q:string)=>q.includes("AS root")?[{root:{id:"rule",name:"扮演法",type:"Rule",bio:dump,
   profile_extra:JSON.stringify({localEvidence:[{chapter:1,text:"x"}],profileSource:"local-rag",bio:dump})},id:"rule",nodeId:"n"}]:[]};
 const result=await readEntityDossier(graph,"book","rule");
 expect(result?.summary).toBe("");
 expect(JSON.stringify(result?.sections)).not.toContain("RELATED_TO");
 expect(JSON.stringify(result?.sections)).not.toContain("local-rag");
});

it("hydrates the same UID from current PG without losing old graph relations, events or chapter evidence",async()=>{
 const graph={executeRead:vi.fn(async(q:string)=>{
  if(q.includes("AS root"))return [{root:{name:"旧名",type:"Character",agent_uid:"a_same",bio:"旧简介",persona:"旧性格",goal:"图独有目标",plot_weight:90},id:"entity",nodeId:"n1"}];
  if(q.includes("AS relation"))return [{other:{id:"friend",name:"同伴",type:"Character"},relation:{summary:"图中相识",facts_json:JSON.stringify([{nature:"event",summary:"共同逃生"}])},type:"RELATED_TO",outgoing:true}];
  if(q.includes("AS chapter"))return [{chapter:2,title:"相遇",summary:"旧名与同伴共同逃生",linked:true}];return [];
 })};
 const {readCurrentAgentProfile}=await import("@skoob/core");
 const reader=async(uid:string,fallback?:Readonly<Record<string,unknown>>)=>readCurrentAgentProfile(uid,{
  authorize:async()=>{},readAgent:async()=>({uid:"a_same",name:"新名",bio:"当前简介",persona:"当前性格",goal:"",plotWeight:0,profileExtra:{}} as never),
  readMedia:async()=>({agentUid:"a_same",name:"新名",primaryMediaId:3,media:[{id:3,url:"fresh-original",isOriginal:true}]} as never),
 },fallback);
 const dossier=await readEntityDossier(graph,"book","entity",reader);
 expect(dossier).toMatchObject({name:"新名",summary:"当前简介",plotWeight:0,profile:{uid:"a_same",persona:"当前性格",goal:"图独有目标"},
  media:{media:[{id:3,url:"fresh-original",isOriginal:true}]},relations:[{evidence:["图中相识"],events:["共同逃生"]}],chapters:[{chapter:2,text:"旧名与同伴共同逃生"}]});
 expect(graph.executeRead.mock.calls.slice(1).every(([,params]:any[])=>params?.nodeId==="n1")).toBe(true);
 expect(graph.executeRead.mock.calls.map(([q])=>q).join(" ")).not.toMatch(/SET |CREATE |DELETE /);
});
