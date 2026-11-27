import { expect,it } from "vitest";
import { EMPTY_PROMPT_LIBRARY,searchPromptTemplates,selectPrompt,mergePromptRefs,promptSelection,type PromptLibrary,type PromptTemplate } from "./prompt-library";

it("keeps style out of template pickers and reuses slot replacement for an explicit once scope",() => {
  const template=(id: string,business: PromptTemplate["business"],step: string): PromptTemplate => ({ id,business,step,name: id,description: "",tags: [],enabled: true,isDefault: false });
  const library: PromptLibrary={ ...EMPTY_PROMPT_LIBRARY,templates: [template("novel-a","writing","outline"),template("novel-b","writing","outline"),template("style","style","style")] };
  expect(searchPromptTemplates(library,"template","").map(t => t.id)).toEqual(["novel-a","novel-b"]);
  const selected=selectPrompt([promptSelection(library.templates[0]!,false)],promptSelection(library.templates[1]!,true),library);
  expect(selected.map(t => t.ref.id)).toEqual(["novel-b"]);
  expect(mergePromptRefs([{ kind: "agent",id: "original-uid" }],selected,library)).toContainEqual({ kind: "agent",id: "original-uid" });
});

it("replaces the chapter slot with a versioned Skill and keeps style separate",async()=>{
 const {chapterSkillTemplate,describePrompt}=await import('./prompt-library');
 const skill=chapterSkillTemplate({id:'custom-prose',assetId:'42',version:3,name:'冷峻对白'})!;
 const library={...EMPTY_PROMPT_LIBRARY,templates:[skill,{...skill,id:'writing-chapter_write',name:'内置正文'},{...skill,id:'cold',business:'style' as const,step:'style',name:'冷峻'}]};
 const selected=selectPrompt([promptSelection(library.templates[1]!,false),promptSelection(library.templates[2]!,false)],promptSelection(skill,true),library);
 expect(selected.map(p=>p.label)).toEqual(['表达风格：冷峻','正文写法：冷峻对白']);
 expect(selected[1]!.ref).toEqual({kind:'prompt-template-once',id:'chapter-skill-42-v3'});
 expect(describePrompt(selected[1]!.ref,EMPTY_PROMPT_LIBRARY)).toMatchObject({business:'writing',step:'chapter_write'});
 expect(mergePromptRefs([{kind:'book-team',id:'source'}],selected,library)).toContainEqual({kind:'book-team',id:'source'});
});
