// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {afterEach,expect,it,vi} from "vitest";
import {EntityDossierModal} from "./EntityDossierModal";
const request=vi.hoisted(()=>vi.fn());
vi.mock("../lib/api",async original=>({...await original<object>(),fetchJson:(...args:unknown[])=>request(...args)}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
afterEach(async()=>{await act(async()=>root.render(null));request.mockReset();});
const view=(id:string,name:string,extra:object={})=>({id,name,kind:"势力",category:"organization",aliases:[],summary:"",highlights:[],sections:[],structure:null,relations:[],
  chapters:[{chapter:1411,title:"袭击",text:"园丁们守在城堡内",linked:true}],chaptersTruncated:false,relationsTruncated:false,...extra});

it("组织架构画成层级：首领与成员分层，点成员进档案、可返回；只读",async()=>{
 request.mockImplementation(async(path:string)=>path.includes('/org/')?view("org","塔罗会",{structure:{title:"组织架构",above:[],below:[
   {label:"首领",nodes:[{id:"klein",name:"克莱恩",kind:"角色"}]},{label:"成员",nodes:[{id:"audrey",name:"奥黛丽",kind:"角色"}]}]}}):view("klein","克莱恩",{kind:"角色",category:"character"}));
 await act(async()=>root.render(<EntityDossierModal slug="book" entityId="org" name="塔罗会" onClose={()=>{}}/>));
 expect(host.textContent).toContain("组织架构");expect(host.textContent).toContain("首领");
 // 同一个人只出现一次
 expect(host.querySelectorAll('[aria-label="查看克莱恩档案"]')).toHaveLength(1);
 await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="查看克莱恩档案"]')!.click());
 expect(host.querySelector('h2')?.textContent).toBe("克莱恩");
 await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="返回塔罗会"]')!.click());
 expect(host.querySelector('h2')?.textContent).toBe("塔罗会");
 expect(request.mock.calls.every(([path,init])=>String(path).endsWith('/dossier')&&!init?.method)).toBe(true);
});

it("关系一张表：类别、对象、原词；依据点开才展开；章节按轨迹直接可读",async()=>{
 request.mockResolvedValue(view("org","塔罗会",{relations:[{id:"church",name:"黑夜教会",kind:"势力",category:"敌对",direction:"mutual",labels:["追查"],polarity:"hostile",evidence:["教会追查塔罗会"],events:["袭击：教会突袭聚会"]}]}));
 await act(async()=>root.render(<EntityDossierModal slug="book" entityId="org" name="塔罗会" onClose={()=>{}}/>));
 expect(host.textContent).toContain("敌对");expect(host.textContent).toContain("追查");
 expect(host.textContent).not.toContain("教会突袭聚会");
 await act(async()=>[...host.querySelectorAll<HTMLButtonElement>('.ed-more')][0]!.click());
 expect(host.textContent).toContain("教会突袭聚会");
 const chapter = host.querySelector('.ed-timeline-row');
 expect(chapter?.textContent).toContain("第1411章");
 expect(chapter?.textContent).toContain("袭击");
 expect(chapter?.textContent).toContain("园丁们守在城堡内");
});

it("读取失败保留重试入口",async()=>{
 request.mockRejectedValue(new Error("network"));
 await act(async()=>root.render(<EntityDossierModal slug="book" entityId="org" name="组织" onClose={()=>{}}/>));
 expect(host.querySelector('[role="alert"]')?.textContent).toContain("未能读取");
});
