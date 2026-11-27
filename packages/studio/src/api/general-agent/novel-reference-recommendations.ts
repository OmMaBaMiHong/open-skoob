import { Type } from "@earendil-works/pi-ai";
import { generalTextResult } from "@skoob/core";
import { queryStrict } from "@skoob/core/db";
import { readKnowledgeGraphBookIndex } from "../knowledge-graph-book-index.js";
import type { AuditGraphPort } from "../deconstruction-audit.js";

function chapterCoverage(values: Array<number | { toNumber(): number }>) {
  const numbers = [...new Set(values.map(value => typeof value === "number" ? value : value.toNumber()))]
    .filter(number => Number.isInteger(number) && number > 0).sort((a, b) => a - b);
  const ranges: Array<{ from: number; to: number }> = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last && last.to + 1 === number) last.to = number;
    else ranges.push({ from: number, to: number });
  }
  return { count: numbers.length, ranges };
}

/** Read-only recommendations. Progress describes sources; it never decides whether users may create. */
export async function recommendNovelReferences(ownerId: string, getGraph: () => Promise<AuditGraphPort>, title?: string, purpose: "reference" | "screenplay" = "reference") {
  const graph = await getGraph();
  const index = await readKnowledgeGraphBookIndex(graph, ownerId);
  const query = title?.trim().toLocaleLowerCase();
  const bookByGraph = new Map(index.ownBooks.map(book => [book.graph_id, book]));
  const candidates = index.contentGraphs.filter(item => index.readableGraphs.has(item.id)).map(item => ({
    ...item,
    title: index.catalogByGraph.get(item.id)?.title || bookByGraph.get(item.id)?.title || item.label || item.id,
  })).filter(item => !query || item.title.toLocaleLowerCase().includes(query));
  const graphIds = candidates.map(item => item.id);
  const books = index.ownBooks.filter(book => graphIds.includes(book.graph_id));
  const [chapterRows, writingRows] = await Promise.all([
    graphIds.length ? graph.executeRead<{ graphId: string; numbers: Array<number | { toNumber(): number }> }>(
      `MATCH (g:Graph)-[:HAS_CHAPTER]->(c:Chapter) WHERE g.graph_id IN $graphIds
       RETURN g.graph_id AS graphId, collect(DISTINCT c.number) AS numbers`, { graphIds }) : [],
    books.length ? queryStrict<{ book_id: string; chapters: number; confirmed: number }>(
      `SELECT book_id,count(*)::int AS chapters,
        count(*) FILTER (WHERE status IN ('approved','published','imported'))::int AS confirmed
       FROM book_chapter WHERE book_id=ANY($1::text[]) AND number>0 AND status<>'planned' GROUP BY book_id`,
      [books.map(book => book.slug)]) : [],
  ]);
  const coverage = new Map(chapterRows.map(row => [row.graphId, chapterCoverage(row.numbers)]));
  const writing = new Map(writingRows.map(row => [row.book_id, row]));
  const sources = candidates.map(item => {
    const catalog = index.catalogByGraph.get(item.id);
    const book = bookByGraph.get(item.id);
    const chapters = coverage.get(item.id) ?? { count: 0, ranges: [] };
    return {
      kind: catalog ? "source" : book ? "book" : "graph",
      id: catalog?.slug || book?.slug || item.id,
      graphId: item.id, title: item.title,
      graphChapters: chapters.count, graphChapterRanges: chapters.ranges,
      importedChapters: catalog?.book_chapters ?? null,
      deconstructionStatus: catalog ? (catalog.ready ? "completed" : "not_completed") : "unknown",
      writingStatus: book?.status ?? "unknown",
      writingChapters: book ? writing.get(book.slug)?.chapters ?? 0 : null,
      confirmedWritingChapters: book ? writing.get(book.slug)?.confirmed ?? 0 : null,
      plannedChapters: book?.target_chapters ?? null,
      statusLabel: catalog
        ? (catalog.ready ? "库内原件已拆解验收完成" : "已有图谱资料，拆解尚未验收完成")
        : book ? `创作状态：${book.status}；已有图谱资料` : "已有图谱资料，完成状态未知",
    };
  });
  const complete = (source: typeof sources[number]) => source.deconstructionStatus === "completed" || source.writingStatus === "completed";
  sources.sort((a, b) => Number(complete(b)) - Number(complete(a)));
  return { sources, purpose,
    note: "推荐来自当前用户有权读取且已有内容的知识图谱，不限天王模板，不按完结或拆解完成筛选。展示每本书的现状、库内导入章节数、图谱已有章节目录范围及创作章节记录/确认数；null 表示未知，计划章数不代表已完成。图谱章节目录不等于逐章拆解验收完成，库内原件拆完不代表原著完结。用户自行选择哪本；查询不绑定来源、不限制创作。没有其他来源时仍可继续当前母本，或与用户讨论自己的故事想法。剧本改编使用返回的 kind/id，选定作品后仍须由用户选择本次卷、循环或章节范围；仅 kind=graph 的资料可参考构思，不能冒充可读原文。本工具返回的均为实际存在的书目，可参考其已有资料；不能仅凭名称推断同源或因创作中而禁止参考。意图卡尚未保存的 titleCandidates 才只是命名候选。",
  };
}

export function createNovelReferenceRecommendationTool(ownerId: string, getGraph: () => Promise<AuditGraphPort>) {
  return {
    name: "recommend_novel_references", label: "选择知识库作品",
    description: "查询当前用户有权读取且已有内容的知识图谱书目，与知识图谱页共用目录和权限。未拆完、未写完也可推荐和参考已有资料，不限天王模板，不因状态替用户排除候选。结果组件展示真实书名、现状、已有章节数和 graphChapterRanges；区分导入总数、图谱目录、创作确认数与计划章数，未知明确写未知，不把目录齐全说成全书拆完。由用户自行选择，不自动绑定、不改变创作链路；没有其他书仍可继续单本创作。可按 title 搜索。融合二创与剧本共用此工具，剧本场景传 purpose=screenplay；前端直接显示选择表单，不再把整份结果转写成长篇推荐。用户要求剧本创作时调用 open_screenplay_creation 进入工作台意图阶段，选书和原创想法在工作台确认；不能将入口点击当成选择了改编。",
    parameters: Type.Object({ title: Type.Optional(Type.String()), purpose: Type.Optional(Type.Union([Type.Literal("reference"), Type.Literal("screenplay")])) }),
    async execute(_id: string, input: unknown) {
      const args = input as { title?: string; purpose?: "reference" | "screenplay" };
      return generalTextResult(await recommendNovelReferences(ownerId, getGraph, args.title, args.purpose));
    },
  };
}
