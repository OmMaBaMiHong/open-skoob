import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import "./novel-reference-recommendations.css";
import { Button } from "./ui/Button";
import type { Summoned } from "../types/composer";
import { z } from "zod";

const count = z.number().nullable();
export const recommendationsSchema = z.object({ sources: z.array(z.object({
  kind: z.enum(["source", "book", "graph"]).optional(), id: z.string().optional(),
  graphId: z.string(), title: z.string(), statusLabel: z.string(),
  graphChapters: z.number(), graphChapterRanges: z.array(z.object({ from: z.number(), to: z.number() })),
  importedChapters: count, writingChapters: count, confirmedWritingChapters: count,
  plannedChapters: count, writingStatus: z.string(), deconstructionStatus: z.string(),
})) });
export type NovelReferenceSource = z.infer<typeof recommendationsSchema>["sources"][number];
const writingLabels: Record<string, string> = { outlining: "大纲创作中", active: "创作中", writing: "正文创作中", completed: "创作标记完成", paused: "已暂停", draft: "草稿", planning: "规划中" };

/** One selector for workbench references and conversation tool receipts. */
export type UseNovelReferences = (references: Summoned["caps"]) => boolean;
export function NovelReferenceRecommendations({ data, onUse, selection, onToggle, disabled, display = "picker", onEdit, expanded, onExpandedChange, collapsible = true }: {
  data: unknown; onUse?: UseNovelReferences; selection?: Summoned["caps"];
  onToggle?: (reference: Summoned["caps"][number], checked: boolean) => void; disabled?: boolean;
  display?: "picker" | "summary"; onEdit?: () => void;
  expanded?: boolean; onExpandedChange?: (expanded: boolean) => void;
  /** false：外层已有「从知识库选书」入口，这里只给搜索与书目，不再重复标题和展开按钮。 */
  collapsible?: boolean;
}) {
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [notice, setNotice] = useState("");
  const [localOpen, setLocalOpen] = useState(true);
  const open = !collapsible || (expanded ?? localOpen);
  const setOpen = (value: boolean) => { setLocalOpen(value); onExpandedChange?.(value); };
  const [search, setSearch] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const pickerId = useId();
  const parsed = recommendationsSchema.safeParse(data);
  const sources = parsed.success ? parsed.data.sources : [];
  const references = selection?.filter(item => item.ref.kind === "book-team")
    ?? sources.filter(source => checked.has(source.graphId)).map(source => ({ ref: { kind: "book-team" as const, id: source.graphId }, label: `专家团：${source.title}` }));
  const selectedIds = new Set(references.map(item => item.ref.id));
  const selected = [...new Map(references.map(item => [item.ref.id, item])).values()];
  const selectedKey = selected.map(item => item.ref.id).join("\0");
  useEffect(() => setNotice(""), [selectedKey]);
  const selectable = Boolean(onToggle || onUse);
  const summary = display === "summary";
  const visible = sources.filter(source => (!onlySelected || selectedIds.has(source.graphId)) && source.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const toggle = (reference: Summoned["caps"][number], value: boolean) => {
    if (onToggle) onToggle(reference, value);
    else setChecked(current => { const next = new Set(current); if (value) next.add(reference.ref.id); else next.delete(reference.ref.id); return next; });
    setNotice("");
  };
  const titleOf = (reference: Summoned["caps"][number]) => sources.find(source => source.graphId === reference.ref.id)?.title
    ?? (reference.label && reference.label !== reference.ref.id ? reference.label.replace(/^专家团[：:]\s*/, "") : "已选参考作品");
  return <section className="novel-references" data-purpose="reference" aria-label={summary ? "本书参考资料" : "可参考的知识图谱书目"}>
    {collapsible && <><header className="novel-references-head">
      <strong>{summary ? `本书参考 · ${selected.length} 本` : `已选 ${selected.length} 本`}</strong>
      {summary ? onEdit && <Button variant="ghost" size="sm" disabled={disabled} onClick={onEdit}>调整参考</Button>
        : <Button variant="ghost" size="sm" aria-expanded={open} aria-controls={pickerId} onClick={() => setOpen(!open)}>
          {open ? "收起书库" : `展开书库（${sources.length} 本）`}{open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </Button>}
    </header>
    <div className="novel-references-selected">
      {selected.map(reference => <span className="novel-references-chip" key={reference.ref.id}>
        <span>{titleOf(reference)}</span>
        {!summary && selectable && <button type="button" disabled={disabled} aria-label={`移除《${titleOf(reference)}》`} onClick={() => toggle(reference, false)}><X size={14} /></button>}
      </span>)}
      {!selected.length && <span className="novel-references-muted">{summary ? "未追加参考作品，沿用当前创作资料。" : "可选一本或多本，也可以仅用当前母本继续。"}</span>}
    </div></>}
    {!summary && open && <div id={pickerId} className="novel-references-picker">
      <div className="novel-references-search">
        <label><Search size={16} aria-hidden="true" /><input type="search" aria-label="搜索参考书名" placeholder={`搜索可参考的书名（${sources.length} 本）`} value={search} onChange={event => setSearch(event.target.value)} /></label>
        {selectable && <Button variant="ghost" size="sm" aria-pressed={onlySelected} onClick={() => setOnlySelected(value => !value)}>只看已选</Button>}
      </div>
      <div className="novel-references-list" tabIndex={0} role="region" aria-label="参考书目列表">
        {!parsed.success ? <p role="status">推荐书目暂不可展示，可重新查询；已选资料保留。</p>
          : !sources.length ? <p>当前没有可读取且已有资料的图谱书目，可继续聊创作想法或补充资料。</p>
          : !visible.length ? <p role="status">没有匹配的书目。可更换关键词或取消“只看已选”，已有选择保留。</p>
          : visible.map(source => <div className="novel-references-row" key={source.graphId}>
            <label>
              {selectable && <input type="checkbox" aria-label={`选择《${source.title}》`} disabled={disabled} checked={selectedIds.has(source.graphId)} onChange={event => toggle({ref:{kind:"book-team",id:source.graphId},label:`专家团：${source.title}`},event.target.checked)} />}
              <span><strong>{source.title}</strong><small>{source.writingStatus !== "unknown" ? writingLabels[source.writingStatus] ?? "已有创作资料，状态待核实" : source.statusLabel}
                {source.importedChapters != null && ` · 导入 ${source.importedChapters} 章`}
                {source.writingChapters != null && ` · 已写 ${source.writingChapters} 章 · 已确认 ${source.confirmedWritingChapters ?? "未知"} 章`}
                {source.importedChapters == null && source.writingChapters == null && " · 正文章数未知"}
              </small></span>
            </label>
            <details><summary>资料范围</summary>
              {source.plannedChapters != null && <div>计划 {source.plannedChapters} 章</div>}
              <div>{source.graphChapters ? <>图谱目录 {source.graphChapters} 章：{source.graphChapterRanges.map(range => range.from === range.to ? String(range.from) : `${range.from}–${range.to}`).join("、")}</> : "已有图谱资料，暂无章节目录"}</div>
              <div>目录不代表逐章拆解完成；计划章数不代表已写完。库内拆完不代表原著完结。</div>
            </details>
          </div>)}
      </div>
      <p className="novel-references-note">未拆完、未写完的作品也可使用已有资料。浏览免费；召唤其他专家团沿用会员权益，自己的专家团不受限。<a href="/pricing" target="_blank" rel="noreferrer">查看权益</a></p>
    </div>}
    {!summary && onUse && !onToggle && <div className="novel-references-footer">
      <Button disabled={disabled || !selected.length} onClick={() => {
        const added = onUse(selected);
        setNotice(added ? `已加入 ${selected.length} 个专家团，保留原有母本。可在输入框继续补充要求后发送。` : "暂未加入，输入框正在处理当前请求，请稍后再试。");
        if (added) setOpen(false);
      }}>加入所选专家团</Button>
      {notice && <p role="status">{notice}</p>}
    </div>}
  </section>;
}
