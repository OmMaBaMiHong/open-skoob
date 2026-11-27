import { mkdir, writeFile } from "../state/book-fs.js";
import { join } from "node:path";
import yaml from "js-yaml";
import type {
  ChapterTrace,
  ContextPackage,
  RuleStack,
} from "../models/input-governance.js";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";

export interface RuntimeArtifactWriteResult {
  readonly contextPath: string;
  readonly ruleStackPath: string;
  readonly tracePath: string;
}

export async function writeGovernedRuntimeArtifacts(params: {
  readonly runtimeDir: string;
  readonly chapterNumber: number;
  readonly contextPackage: ContextPackage;
  readonly ruleStack: RuleStack;
  readonly trace: ChapterTrace;
}): Promise<RuntimeArtifactWriteResult> {
  await bookFs.mkdir(params.runtimeDir, { recursive: true });

  const chapterSlug = `chapter-${String(params.chapterNumber).padStart(4, "0")}`;
  const contextPath = join(params.runtimeDir, `${chapterSlug}.context.json`);
  const ruleStackPath = join(params.runtimeDir, `${chapterSlug}.rule-stack.yaml`);
  const tracePath = join(params.runtimeDir, `${chapterSlug}.trace.json`);

  await Promise.all([
    bookFs.writeFile(contextPath, JSON.stringify(params.contextPackage, null, 2), "utf-8"),
    bookFs.writeFile(ruleStackPath, yaml.dump(params.ruleStack, { lineWidth: 120 }), "utf-8"),
    bookFs.writeFile(tracePath, JSON.stringify(params.trace, null, 2), "utf-8"),
  ]);

  return {
    contextPath,
    ruleStackPath,
    tracePath,
  };
}
