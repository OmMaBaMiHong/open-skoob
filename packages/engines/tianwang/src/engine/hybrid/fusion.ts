export const TIANWANG_RRF_K = 60;

export function rrfFuse(rankings: ReadonlyArray<ReadonlyArray<string>>, k: number = TIANWANG_RRF_K): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    for (const id of ranking) {
      if (seen.has(id)) continue;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + seen.size));
    }
  }
  return [...scores.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).map(([id]) => id);
}
