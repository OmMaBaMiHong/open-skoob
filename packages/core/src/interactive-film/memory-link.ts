import type { MemoryDB } from "../state/memory-db.js";
import type { Character } from "./graph-schema.js";

export async function writeCharacterFacts(db: MemoryDB, chars: readonly Character[], rev: number): Promise<void> {
  for (const c of chars) {
    if (c.motivation) {
      await db.addFact({ subject: c.name, predicate: "motivation", object: c.motivation, validFromChapter: rev, validUntilChapter: null, sourceChapter: rev });
    }
    const vp = c.voiceProfile;
    if (vp?.speakingRhythm || vp?.vocabulary) {
      await db.addFact({ subject: c.name, predicate: "voice", object: [vp?.speakingRhythm, vp?.vocabulary].filter(Boolean).join(" / "), validFromChapter: rev, validUntilChapter: null, sourceChapter: rev });
    }
  }
}

export async function readCharacterVoices(
  db: MemoryDB,
  names: readonly string[],
): Promise<ReadonlyArray<{ subject: string; predicate: string; object: string }>> {
  return (await db.getFactsForCharacters(names)).map((f) => ({ subject: f.subject, predicate: f.predicate, object: f.object }));
}
