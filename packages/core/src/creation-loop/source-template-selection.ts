/** Database-resolved mother reference. Graph IDs locate content; asset IDs bind ownership. */
export interface SelectedNovelSource {
  readonly skillId: string;
  readonly graphId: string;
  readonly sourceBookId: string;
  readonly templateAssetId?: string;
  readonly sourceBookAssetId?: string;
}

/** Pin the user's selected mothers; a model cannot replace them with book/graph aliases. */
export function pinSelectedNovelSources(
  proposedIds: readonly string[],
  sources: readonly SelectedNovelSource[],
  selectedSkillIds: readonly string[] = sources.map(source => source.skillId),
): string[] {
  const selected = [...new Set(selectedSkillIds.filter(id => id.startsWith("novel-source-")))];
  if (!selected.length) return [...new Set(proposedIds)];
  const aliases = new Set(sources.flatMap(source => [source.graphId, source.sourceBookId,
    source.templateAssetId, source.sourceBookAssetId].filter((id): id is string => Boolean(id))));
  return [...new Set([...selected, ...proposedIds.filter(id => !id.startsWith("novel-source-") && !aliases.has(id))])];
}
