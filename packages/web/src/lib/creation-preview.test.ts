import { expect,it } from "vitest";
import { needsCreationPreviewReload,reduceCreationPreview,restoreCreationPreview,previewText } from "./creation-preview";
it("keeps screenplay text within its project and workflow and replaces a repair call",()=>{
  const scope={projectId:"2",workflowId:"wf-a"},tag={...scope,stepId:"source_analysis-2",stage:"source_analysis-2",structured:true,requestId:"call-1",updatedAt:1};
  let value=reduceCreationPreview(null,{...tag,phase:"start"},scope);
  value=reduceCreationPreview(value,{...tag,phase:"delta",text:'{"summary":"已产生分析'},scope);
  expect(value?.text).toContain("已产生分析");
  expect(reduceCreationPreview(value,{...tag,projectId:"3",phase:"delta",text:"其他项目"},scope)).toBe(value);
  expect(reduceCreationPreview(value,{...tag,workflowId:"wf-old",phase:"delta",text:"旧工作流"},scope)).toBe(value);
  const next={...tag,requestId:"call-2",updatedAt:2};value=reduceCreationPreview(value,{...next,phase:"start"},scope);
  value=reduceCreationPreview(value,{...next,phase:"delta",text:'{"summary":"修正后的分析'},scope);
  expect(value?.text).not.toContain("已产生分析");
  expect(restoreCreationPreview(value,{...tag,text:"迟到旧读取"})).toBe(value);
});
it("renders incomplete screenplay prose without identifiers or raw JSON",()=>{
  const raw='{"episodeId":"script-2-ep-1","characters":[{"id":"private-uid","name":"赵客"}],"scenes":[{"location":"雨夜邮局","beats":[{"text":"他推开门，发现';
  const result=previewText(raw,true,["name","location","text"]);
  expect(result).toContain("赵客");expect(result).toContain("雨夜邮局");expect(result).toContain("他推开门，发现");
  expect(result).not.toContain("private-uid");expect(result).not.toContain("script-2-ep-1");expect(result).not.toContain('{');
});
it("hydrates retained text after an empty retry start with the same live revision",()=>{
  const tag={projectId:"2",workflowId:"wf",stepId:"source_analysis-1",stage:"source_analysis-1",requestId:"retry-2",revision:1,updatedAt:20};
  const started=reduceCreationPreview(null,{...tag,phase:"start"},{projectId:"2",workflowId:"wf"});
  const restored=restoreCreationPreview(started,{...tag,text:"上一轮已生成的正文",awaitingText:true});
  expect(restored?.text).toBe("上一轮已生成的正文");
  const newer={...tag,text:"新调用已经输出",awaitingText:false};expect(restoreCreationPreview(newer,{...tag,text:"不该覆盖",awaitingText:true})).toBe(newer);
});

it("renders restored novel prose and joins batched updates at their actual text positions", () => {
  const tag = {bookId:"book", stepId:"chapter_write-420", stage:"chapter_write", requestId:"r", callId:"c"};
  const saved = restoreCreationPreview(null, {...tag, revision:5, text:"雨落在", structured:true});
  expect(previewText(saved!.text, saved!.structured)).toBe("雨落在");
  const overlap = {...tag, revision:9, phase:"delta", textOffset:1, text:"落在屋檐。"};
  const next = reduceCreationPreview(saved, overlap, "book");
  expect(next?.text).toBe("雨落在屋檐。");
  expect(reduceCreationPreview(next, overlap, "book")).toBe(next);
  const missing = {...tag, revision:12, phase:"delta", textOffset:9, text:"天亮了。"};
  expect(needsCreationPreviewReload(next, missing)).toBe(true);
  expect(reduceCreationPreview(next, missing, "book")).toBe(next);
  expect(needsCreationPreviewReload(next, {...tag, revision:13, reloadText:true})).toBe(true);
  const caughtUp = restoreCreationPreview(next, {...tag, revision:12, text:"雨落在屋檐。风停。天亮了。"});
  expect(caughtUp?.text).toBe("雨落在屋檐。风停。天亮了。");
  const retry = {...tag, callId:"new", revision:15, phase:"delta", textOffset:0, text:"新一稿。"};
  expect(reduceCreationPreview(caughtUp, retry, "book")?.text).toBe("新一稿。");
});
