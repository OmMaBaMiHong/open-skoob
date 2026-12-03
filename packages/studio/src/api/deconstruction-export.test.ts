import { expect, it } from "vitest";
import { unzipSync, zipSync, strFromU8 } from "fflate";
import { deconstructionExportFiles } from "./deconstruction-export.js";

it("exports available analysis with original chapter coverage in the downloaded archive", () => {
  const parts = deconstructionExportFiles("原著", [{
    kind: "chapters", label: "章纲", sourceChapterCount: 12,
    items: [1,2,5].map(n => ({ id: `ch-${n}`, chapterNumber: n, name: `第 ${n} 章`, summary: `分析 ${n}` })),
  }])!;
  const files = unzipSync(zipSync(parts));
  const manifest = strFromU8(files["成果清单.md"]!);
  expect(manifest).toContain("已拆章节：1–2、5");
  expect(manifest).toContain("已拆 3 章，原文章节总数：12");
  expect(strFromU8(files["章纲.md"]!)).toContain("分析 5");
  expect(deconstructionExportFiles("原著", [{ kind: "chapters", label: "章纲", items: [], sourceChapterCount: 12 }])).toBeNull();
});
