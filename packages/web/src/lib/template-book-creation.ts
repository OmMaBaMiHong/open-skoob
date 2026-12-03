import { EMPTY_SUMMON, type PendingFile, type Summoned } from "../types/composer";
import type { CreationStrategy } from "../types/creation-loop";
import type { TemplateBookAction } from "../components/TemplateBookActions";
import { useTianwangBook, type SkillInfo } from "./api";
import { appendCreationSeed } from "./create-resources";
import { readModelChoice } from "./model-choice";
import { summonBookSource } from "./selected-book-skill";

export type TemplateCreationAction = Exclude<TemplateBookAction, "assets">;

export async function prepareTemplateBookCreation(
  book: { slug: string; title: string; graphId?: string | null; assetId?: string | null },
  action: TemplateCreationAction,
  { input = "", files = [], summoned = EMPTY_SUMMON, skills = [], strategy = "fast",
    cloud = book.slug.startsWith("cloud:") || book.slug.startsWith("contributed-") }: {
    input?: string; files?: readonly PendingFile[]; summoned?: Summoned; skills?: readonly SkillInfo[]; strategy?: CreationStrategy; cloud?: boolean;
  } = {},
) {
  const cloudRef = book.slug.startsWith("cloud:") ? book.slug : `cloud:${book.slug}`;
  const payload = cloud ? action === "novel" && book.slug.startsWith("cloud:")
    ? await useTianwangBook(cloudRef,true)
    : { title: book.title, graphId: book.slug, skillId: null }
    : await useTianwangBook(book.assetId ?? book.graphId ?? book.slug, true);
  const selected: Summoned = cloud ? { ...summoned,
    caps: [...summoned.caps.filter(cap => cap.ref.kind !== "cloud-template"), { ref: { kind: "cloud-template", id: cloudRef }, label: `《${payload.title}》专家团` }],
  } : payload.skillId ? summonBookSource(summoned, payload, skills) : { ...summoned,
    caps: [...summoned.caps.filter(cap => cap.ref.kind !== "book-team" || cap.ref.id !== payload.graphId), { ref: { kind: "book-team", id: payload.graphId }, label: `专家团：${payload.title}` }],
  };
  const text = appendCreationSeed(input, `基于《${payload.title}》${action === "film" ? "创作互动影游" : "二创"}：`);
  return {
    path: action === "film" ? "/film" : "/workbench",
    state: { instruction: text, strategy: strategy === "coding" ? "fast" : strategy,
      initialInput: { text, files, summoned: selected, model: readModelChoice() } },
  };
}
