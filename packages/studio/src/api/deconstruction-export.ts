import type { AssetItem } from "./deconstruction-view.js";
import { safeFileName } from "./download-zip.js";

export type ExportCategory = {
  readonly kind: string;
  readonly label: string;
  readonly items: readonly AssetItem[];
  readonly sourceChapterCount?: number;
};

export function deconstructionExportFiles(title: string, categories: readonly ExportCategory[]): Record<string, Uint8Array> | null {
  const encoder = new TextEncoder();
  const files: Record<string, Uint8Array> = {};
  const included = categories.filter(category => category.items.length);
  if (!included.length) return null;
  for (const category of included) {
    const parts = [`# ${category.label}`, ...category.items.map(assetItemMarkdown)];
    files[`${safeFileName(category.label)}.md`] = encoder.encode(parts.join("\n\n"));
  }
  const chapters = categories.find(category => category.kind === "chapters");
  const numbers = [...new Set(chapters?.items.flatMap(item => item.chapterNumber === undefined ? [] : [item.chapterNumber]))].sort((a,b) => a-b);
  const ranges: Array<{ first: number; last: number }> = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last && last.last + 1 === number) last.last = number;
    else ranges.push({ first: number, last: number });
  }
  const rangeText = ranges.map(({ first, last }) => first === last ? first : `${first}–${last}`).join("、");
  const manifest = [
    `# ${title} · 拆书成果清单`,
    `已拆章节：${rangeText || "暂无"}`,
    `已拆 ${numbers.length} 章，原文章节总数：${chapters?.sourceChapterCount ?? "未记录"}`,
    ...included.map(category => `${category.label}：${category.items.length} 项`),
  ];
  files["成果清单.md"] = encoder.encode(manifest.join("\n\n"));
  return files;
}

/** 资产条目 → Markdown：与详情页同一份数据，给人读的整包下载。 */
function assetItemMarkdown(item: AssetItem): string {
  const lines = [`## ${item.name}`];
  if (item.kind) lines.push("", `*${item.kind}*`);
  if (item.summary) lines.push("", item.summary);
  for (const field of item.fields ?? []) {
    if (field.value) lines.push("", `### ${field.label}`, "", field.value);
  }
  if (item.table) {
    const cell = (value: string) => value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, "<br>");
    lines.push("", `| ${item.table.columns.map(cell).join(" | ")} |`,
      `| ${item.table.columns.map(() => "---").join(" | ")} |`);
    for (const row of item.table.rows) lines.push(`| ${row.map(cell).join(" | ")} |`);
  }
  return lines.join("\n");
}
