/** Select the requested profile from model envelopes without confusing internal roles with the owner. */
export function unwrapAgentProfile(raw: unknown, name: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const hasProfile = ["persona", "bio", "goal", "abilities"].some(key => typeof record[key] === "string" && String(record[key]).trim());
  const key = Array.isArray(record.cards) ? "cards" : !hasProfile && Array.isArray(record.roles) ? "roles" : null;
  if (!key) return record;
  const cards = (record[key] as unknown[]).filter((value): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value));
  const matching = cards.filter(card => typeof card.name === "string" && card.name.trim() === name.trim());
  const card = matching.length === 1 ? matching[0] : cards.length === 1 && !cards[0]!.name ? cards[0] : undefined;
  if (!card) return null;
  const outer = Object.fromEntries(Object.entries(record).filter(([field]) => field !== key));
  return {...outer, ...card, name,
    displayLabels: [...(Array.isArray(outer.displayLabels) ? outer.displayLabels : []), ...(Array.isArray(card.displayLabels) ? card.displayLabels : [])]};
}
