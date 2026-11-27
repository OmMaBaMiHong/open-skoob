import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProductionPanel } from "./ProductionPanel";
import type { WorkflowSnapshot, WorkflowStepSnapshot } from "../../types/creation-loop";

const api = vi.hoisted(() => ({ fetchChapter: vi.fn() }));
vi.mock("../../lib/api", async original => ({ ...await original<object>(), fetchChapter: api.fetchChapter }));
vi.mock("../StepOutput", () => ({ StepOutput: ({ output }: { output: Record<string, unknown> }) => <p>{String(output.title ?? "资料正文")}</p> }));
const step = (id: string, status: WorkflowStepSnapshot["status"], output: Record<string, unknown> | null = null): WorkflowStepSnapshot => ({ id, type: id.split("-")[0]!, status, output, version: 1, attempt: 1, error: null, reviewFeedback: null });
const snapshot: WorkflowSnapshot = { workflowId: "w", mode: "simulate", createdAt: "now", version: 1, status: "awaiting_review", currentStepId: "chapter_write-3", steps: [step("intent", "confirmed", { title: "意图正文" }), step("worldview", "confirmed", { title: "已有世界观" }), step("title_synopsis", "confirmed", { title: "真实书名" }), step("outline", "confirmed", { title: "已有大纲" }), step("chapter_plan-1", "confirmed", { title: "已有卷纲" }), step("chapter_write-1", "confirmed"), step("chapter_write-2", "confirmed"), step("chapter_write-3", "awaiting_review", { content: "生成时的旧正文" }), step("chapter_write-4", "pending")] };
const chapters = Array.from({ length: 500 }, (_, index) => ({ number: index + 1, title: `第${index + 1}章标题`, status: index < 3 ? "ready-for-review" : "planned", wordCount: index < 3 ? 1800 : 0, summary: `第${index + 1}章已保存章纲` }));
let host: HTMLDivElement, root: Root;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); api.fetchChapter.mockReset().mockResolvedValue({ title: "第三章真实标题", content: "磁盘上修订后的真实正文" }); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(bookId = "book") { await act(async () => root.render(<MemoryRouter><ProductionPanel bookId={bookId} snapshot={snapshot} chapters={chapters} noOrchestration={false} /></MemoryRouter>)); }
async function click(selector: string) { const button = host.querySelector<HTMLButtonElement>(selector); expect(button).not.toBeNull(); await act(async () => button!.click()); }
const asset = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".cast-item")].find(button => button.querySelector(".cast-item-t")?.textContent === label)!;

it("reuses the writing asset directory, keeps the 500 chapter catalog folded and reads no prose at entry", async () => {
  await render(); expect(host.querySelector(".cast")).not.toBeNull(); expect(host.textContent).toContain("真实书名"); expect(host.querySelector(".cast-toc-head")?.textContent).toContain("500"); expect(host.querySelectorAll(".cast-toc-item")).toHaveLength(0); expect(host.querySelector(".prod-chapter-picks")).toBeNull(); expect(api.fetchChapter).not.toHaveBeenCalled();
});
it("opens saved assets in the right panel and returns to the same catalog", async () => {
  await render(); await act(async () => asset("世界观生成").click()); expect(host.textContent).toContain("已有世界观"); await click('[aria-label="返回资料目录"]'); expect(host.querySelector(".cast")).not.toBeNull(); expect(api.fetchChapter).not.toHaveBeenCalled();
});
it("previews a planned chapter without requesting absent prose; written chapters read the saved revision", async () => {
  await render(); await click(".cast-toc-head"); const rows = host.querySelectorAll<HTMLButtonElement>(".cast-toc-item"); expect(rows).toHaveLength(500); expect(rows[0]!.textContent).toContain("1800字"); expect(rows[2]!.textContent).toContain("待审阅"); expect(rows[3]!.textContent).toContain("待写"); await act(async () => rows[3]!.click()); expect(host.textContent).toContain("第4章已保存章纲"); expect(host.textContent).toContain("待写正文"); expect(api.fetchChapter).not.toHaveBeenCalled(); await click('[aria-label="返回资料目录"]'); await act(async () => host.querySelectorAll<HTMLButtonElement>(".cast-toc-item")[2]!.click()); expect(api.fetchChapter).toHaveBeenCalledWith("book", 3); expect(host.textContent).toContain("磁盘上修订后的真实正文");
});
it("opens the current review chapter from the prose asset instead of the last planned chapter", async () => {
  await render(); await act(async () => asset("章节正文").click()); expect(api.fetchChapter).toHaveBeenCalledWith("book", 3); expect(api.fetchChapter).not.toHaveBeenCalledWith("book", 500); expect(host.textContent).toContain("磁盘上修订后的真实正文");
});
it("shows the actual reading error and resets selection when changing books", async () => {
  api.fetchChapter.mockRejectedValueOnce(new Error("正文读取失败测试")); await render(); await act(async () => asset("章节正文").click()); expect(host.querySelector('[role="alert"]')?.textContent).toContain("正文读取失败测试"); await render("other-book"); expect(host.querySelector(".cast")).not.toBeNull(); expect(host.querySelector('[role="alert"]')).toBeNull(); expect(api.fetchChapter).toHaveBeenCalledTimes(1);
});
it("renders saved chapter formatting with the shared Markdown renderer", async () => {
  api.fetchChapter.mockResolvedValueOnce({ title: "第三章", content: "# 第三章\n\n正文里的**重点**。" }); await render(); await act(async () => asset("章节正文").click()); expect(host.querySelector(".prod-chapter-text strong")?.textContent).toBe("重点");
});
it("binds review to the actual displayed version only after its saved chapter is read and clears it for history or a newer version",async()=>{
 const review=vi.fn();let deliver!:(chapter:{content:string})=>void;api.fetchChapter.mockImplementationOnce(()=>new Promise(resolve=>{deliver=resolve;}));
 const renderReview=(version:number,request:number)=>act(async()=>root.render(<MemoryRouter><ProductionPanel bookId="book" snapshot={{...snapshot,version}} chapters={chapters} noOrchestration={false} reviewRequest={request} onReviewTarget={review}/></MemoryRouter>));
 await renderReview(1,0);expect(review).toHaveBeenLastCalledWith(null);expect(api.fetchChapter).not.toHaveBeenCalled();
 await renderReview(1,1);expect(api.fetchChapter).toHaveBeenCalledOnce();expect(review).toHaveBeenLastCalledWith(null);
 await act(async()=>deliver({content:"已加载的当前正文"}));expect(review).toHaveBeenLastCalledWith({workflowId:"w",stepId:"chapter_write-3",version:1});
 api.fetchChapter.mockRejectedValueOnce(new Error("新版正文读取失败"));await renderReview(2,1);expect(review).toHaveBeenLastCalledWith(null);expect(host.textContent).toContain("新版正文读取失败");
 await click('[aria-label="返回资料目录"]');await act(async()=>asset("世界观生成").click());expect(review).toHaveBeenLastCalledWith(null);
});
it("displays the same early volume plan that is being reviewed when a later volume retains confirmed output",async()=>{
 const review=vi.fn();
 const early=step("chapter_plan-1","awaiting_review",{title:"正在重写的第一卷"}),later=step("chapter_plan-20","confirmed",{title:"历史第二十卷"});
 await act(async()=>root.render(<MemoryRouter><ProductionPanel bookId="book" snapshot={{...snapshot,version:9,currentStepId:early.id,steps:[early,later]}} chapters={[]} noOrchestration={false} reviewRequest={1} onReviewTarget={review}/></MemoryRouter>));
 expect(host.querySelector(".prod-body")?.textContent).toContain("正在重写的第一卷");
 expect(host.querySelector(".prod-body")?.textContent).not.toContain("历史第二十卷");
 expect(review).toHaveBeenLastCalledWith({workflowId:"w",stepId:early.id,version:9});
});
