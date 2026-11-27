// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NovelReferenceRecommendations } from "./NovelReferenceRecommendations";
it("allows one or multiple selections, removes unchecked choices and applies only explicit selections", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),use=vi.fn((_refs: import("../types/composer").Summoned["caps"])=>true);document.body.append(host);
  const data={sources:["甲","乙"].map((title,i)=>({graphId:`graph-${i}`,title,statusLabel:"已有图谱资料",graphChapters:0,graphChapterRanges:[],importedChapters:null,writingChapters:0,confirmedWritingChapters:0,plannedChapters:500,writingStatus:"outlining",deconstructionStatus:"unknown"}))};
  try {
    await act(async()=>root.render(<NovelReferenceRecommendations data={data} onUse={use}/>));
    const boxes=host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),button=[...host.querySelectorAll('button')].find(b=>b.textContent==='加入所选专家团')!;
    expect(button.disabled).toBe(true);expect(use).not.toHaveBeenCalled();
    await act(async()=>boxes[0]!.click());expect(host.textContent).toContain("已选 1 本");
    await act(async()=>button.click());expect(use).toHaveBeenLastCalledWith([{ref:{kind:"book-team",id:"graph-0"},label:"专家团：甲"}]);
    await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('展开书库'))!.click());
    await act(async()=>host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());expect(host.textContent).toContain("已选 2 本");
    await act(async()=>button.click());expect(use.mock.calls.at(-1)?.[0]).toHaveLength(2);
    await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('展开书库'))!.click());
    await act(async()=>host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]!.click());await act(async()=>button.click());
    expect(use).toHaveBeenLastCalledWith([{ref:{kind:"book-team",id:"graph-1"},label:"专家团：乙"}]);
  } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});


it("retains selections across search, collapse, summary, a missing query result and reopening", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host);document.body.append(host);
  const data={sources:Array.from({length:31},(_,i)=>({graphId:`graph-${i}`,title:`参考作品${i}`,statusLabel:"部分资料",graphChapters:2,graphChapterRanges:[{from:1,to:2}],importedChapters:100,writingChapters:null,confirmedWritingChapters:null,plannedChapters:null,writingStatus:"unknown",deconstructionStatus:"not_completed"}))};
  const selection=[{ref:{kind:"book-team" as const,id:"graph-30"},label:"专家团：参考作品30"}];
  const onToggle=vi.fn(),edit=vi.fn();
  const render=(display:"picker"|"summary",value:unknown=data)=>root.render(<NovelReferenceRecommendations data={value} selection={selection} onToggle={onToggle} display={display} onEdit={edit}/>);
  try {
    await act(async()=>render("picker"));
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(31);
    const search=host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(search,"作品30");search.dispatchEvent(new Event("input",{bubbles:true}));});
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(host.textContent).toContain("参考作品30");
    await act(async()=>render("summary",null));
    expect(host.textContent).toContain("本书参考 · 1 本");expect(host.textContent).toContain("参考作品30");
    expect(host.textContent).not.toContain("暂不可展示");expect(host.querySelector('input')).toBeNull();
    await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent==='调整参考')!.click());expect(edit).toHaveBeenCalledOnce();
    await act(async()=>render("picker"));
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    await act(async()=>host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(onToggle).toHaveBeenCalledWith(selection[0],false);
  } finally {await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
