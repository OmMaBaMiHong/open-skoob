import { BarChart3, Copy, Flame, Layers, Star, UserRound } from "lucide-react";

/** Browsing sources is independent from the form and its working draft. */
export const CREATE_RESOURCES = [
  { key: "hot", label: "天魔脑洞", icon: Flame, desc: "全网热榜", color: "var(--accent)" },
  { key: "scan", label: "天魔扫榜", icon: BarChart3, desc: "网文榜单与选题分析", color: "var(--info)" },
  { key: "eval", label: "天魔评测", icon: Star, desc: "模型写作评测报告", color: "var(--accent)" },
  { key: "book", label: "天王模板", icon: Copy, desc: "小说书籍", color: "var(--gold)" },
  { key: "genre", label: "天王流派", icon: Layers, desc: "流派设定", color: "var(--gold)" },
  { key: "agent", label: "天王分身", icon: UserRound, desc: "从流派衍生的人物原型与世界设定", color: "var(--accent)" },
] as const;
export type CreateResource = typeof CREATE_RESOURCES[number]["key"];
export function isCreateResource(value: string | null): value is CreateResource {
  return CREATE_RESOURCES.some(resource => resource.key === value);
}
export function createResourceFromQuery(query: URLSearchParams): CreateResource {
  const selected = query.get("tianmo");
  if (isCreateResource(selected)) return selected;
  if (query.get("intent") === "deconstruct") return "book";
  return query.get("genre") ? "genre" : "hot";
}
export function createResourceHref(resource: CreateResource, search = ""): string {
  const query = new URLSearchParams(search);
  query.set("tianmo", resource);
  return `/create?${query.toString()}`;
}

/** Explicitly selecting inspiration adds it without silently replacing typed work. */
export function appendCreationSeed(draft: string, seed: string): string {
  const addition = seed.trim();
  if (!addition || draft.includes(addition)) return draft;
  return draft.trim() ? `${draft}\n\n${addition}` : addition;
}
