import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SOUL_SEQUENCE, SoulSequenceConfigSchema, SoulSequenceSchema, type SoulSequence } from "@skoob/engine-contracts";

export interface SoulSequenceProvider {
  list(): Promise<readonly SoulSequence[]>;
  resolve?(id: string, version?: number): Promise<SoulSequence | undefined>;
  saveVersion?(source: SoulSequence): Promise<SoulSequence | undefined>;
}
/** One host's installed/configured sequences; no cloud request and no per-account service is required. */
export function createSoulSequenceProvider(root: string, bundled: readonly SoulSequence[] = [DEFAULT_SOUL_SEQUENCE]): SoulSequenceProvider {
  const versionsDirectory = join(root, ".skoob", "soul", "sequence-versions");
  const configured = async (): Promise<SoulSequence[]> => {
    let raw: string;
    try { raw = await readFile(join(root, ".skoob", "soul", "sequences.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    return SoulSequenceConfigSchema.parse(JSON.parse(raw)).sequences.map<SoulSequence>(sequence => ({ ...sequence,
      stages: [{ ...sequence.stages[0], label: DEFAULT_SOUL_SEQUENCE.stages[0].label }, sequence.stages[1], sequence.stages[2], sequence.stages[3]] }));
  };
  const catalog = (local: readonly SoulSequence[]) => {
    const versions = new Map<string, SoulSequence>();
    for (const sequence of [...bundled, ...local]) versions.set(`${sequence.id}@${sequence.version}`, sequence);
    return [...versions.values()];
  };
  const savedVersions = async (): Promise<SoulSequence[]> => {
    let names: string[];
    try { names = await readdir(versionsDirectory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    return Promise.all(names.filter(name => /^[a-f\d]{64}\.json$/.test(name)).map(async name =>
      SoulSequenceSchema.parse(JSON.parse(await readFile(join(versionsDirectory, name), "utf8")))));
  };
  const list = async () => catalog([...await configured(), ...await savedVersions()]);
  return {
    list,
    async resolve(id, version) {
      const local = await configured();
      // A host customization is an explicit choice and survives a newer platform package.
      const preferred = version === undefined
        ? local.some(sequence => sequence.id === id) ? local : catalog(local)
        : catalog([...local, ...await savedVersions()]);
      return preferred.filter(sequence => sequence.id === id && (version === undefined || sequence.version === version))
        .sort((a, b) => b.version - a.version)[0];
    },
    async saveVersion(source) {
      await mkdir(versionsDirectory, { recursive: true });
      const temp = join(versionsDirectory, `.${randomUUID()}.tmp`);
      try {
        while (true) {
          const sequenceVersions = (await list()).filter(item => item.id === source.id);
          if (!sequenceVersions.some(item => item.version === source.version)) return undefined;
          const version = Math.max(...sequenceVersions.map(item => item.version)) + 1;
          const next = SoulSequenceSchema.parse({ ...source, version, stages: [
            { ...source.stages[0], label: DEFAULT_SOUL_SEQUENCE.stages[0].label }, ...source.stages.slice(1),
          ] });
          const filename = createHash("sha256").update(`${source.id}@${version}`).digest("hex") + ".json";
          await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
          try { await link(temp, join(versionsDirectory, filename)); return next; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        }
      } finally { await unlink(temp).catch(() => undefined); }
    },
  };
}
export async function resolveSoulSequence(provider: SoulSequenceProvider, id = DEFAULT_SOUL_SEQUENCE.id, version?: number): Promise<SoulSequence> {
  const selected = provider.resolve ? await provider.resolve(id, version) : (await provider.list()).filter(sequence => sequence.id === id && (version === undefined || sequence.version === version))
    .sort((a, b) => b.version - a.version)[0];
  if (!selected) throw new Error("SOUL_SEQUENCE_NOT_FOUND");
  return selected;
}
