/** A versioned Skill used in the existing writing:chapter_write template slot. */
export function chapterSkillReference(assetId: string, version: number): string {
  return `chapter-skill-${assetId}-v${version}`;
}

export function parseChapterSkillReference(id: string): { assetId: string; version: number } | null {
  const match = /^chapter-skill-([1-9]\d{0,18})-v([1-9]\d*)$/.exec(id);
  if (!match || BigInt(match[1]!) > 9223372036854775807n || !Number.isSafeInteger(Number(match[2]))) return null;
  return { assetId: match[1]!, version: Number(match[2]) };
}
