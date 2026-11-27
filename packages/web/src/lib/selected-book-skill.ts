import type { SkillInfo } from "./api.js";
import type { Summoned } from "../types/composer.js";

/** A selected published book is usable even before it appears in installed skills. */
export function selectedBookSkill(book: { skillId: string | null; templateAssetId?: string; sourceBookAssetId?: string; title: string; graphId?: string }, installed: readonly SkillInfo[]): SkillInfo {
  if (!book.skillId) throw new Error("该书的拆书模板尚未发布，请刷新后重试。");
  return { ...(installed.find(skill => skill.id === book.skillId) ?? { source: "db" }),
    id: book.skillId, name: book.title, sourceGraphId: book.graphId,
    ...(book.templateAssetId ? { assetId: book.templateAssetId } : {}),
    ...(book.sourceBookAssetId ? { sourceBookAssetId: book.sourceBookAssetId } : {}) };
}

export function bookSourceLabel(skill: SkillInfo): string {
  return `母本：${skill.name.replace(/\s*Skill$/u, "")}`;
}

/** One selection per mother book, preserving deliberately summoned individual experts. */
export function summonBookSource(prev: Summoned, book: { skillId: string | null; templateAssetId?: string; sourceBookAssetId?: string; title: string; graphId: string }, installed: readonly SkillInfo[] = []): Summoned {
  const skill = selectedBookSkill(book, installed);
  return { ...prev,
    skills: [...prev.skills.filter(s => s.id !== skill.id && s.sourceGraphId !== book.graphId), skill],
    caps: prev.caps.filter(c => c.ref.kind !== "book-team" || c.ref.id !== book.graphId),
  };
}
