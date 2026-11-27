import { createHash } from "node:crypto";
import { MemoryReadSnapshotSchema, type MemoryReadSnapshot, type MemoryScope, type SourceEvidence } from "../contracts.js";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function parseMemoryReadSnapshot(raw: MemoryReadSnapshot): MemoryReadSnapshot {
  const parsed = MemoryReadSnapshotSchema.safeParse(raw);
  if (!parsed.success) throw new Error("MEMORY_READ_SNAPSHOT_INVALID");
  const { digest: expected, ...body } = parsed.data;
  if (digest(body) !== expected) throw new Error("MEMORY_READ_SNAPSHOT_INVALID");
  return parsed.data;
}

export function createEmptyMemoryReadSnapshot(scope: MemoryScope): MemoryReadSnapshot {
  const body = { schemaVersion: 1 as const, scope, sources: [] as SourceEvidence[], entries: [] as MemoryReadSnapshot["entries"] };
  return { ...body, digest: digest(body) };
}
