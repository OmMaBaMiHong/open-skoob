// Read-only URL archive adapter. Original MIT parsers and limits: see NOTICE.md.
import { formatBytes } from "../scrapers/compat/format.js";
import { DEFAULT_ARCHIVE_LIMITS } from "./limits.js";
import { ArchiveReader } from "./reader.js";
import { formatReaderFor, sniffArchiveFormat } from "./registry.js";
import { memoryByteSource } from "./source.js";
import type { ArchiveDirectoryEntry, ArchiveFormat } from "./types.js";

export { archiveFormatFromPath, sniffArchiveFormat } from "./registry.js";
export type { ArchiveFormat } from "./types.js";

/** Original root-entry formatting: directory suffixes, file sizes and empty marker. */
function formatArchiveEntryLines(entries: readonly ArchiveDirectoryEntry[]): string[] {
  return entries.map(entry => {
    if (entry.isDirectory) return `${entry.name}/`;
    const sizeSuffix = entry.size > 0 ? ` (${formatBytes(entry.size)})` : "";
    return `${entry.name}${sizeSuffix}`;
  });
}

export async function listArchiveRoot(bytes: Uint8Array, format: ArchiveFormat, opts: { limit?: number } = {}): Promise<string> {
  const limits = DEFAULT_ARCHIVE_LIMITS;
  const index = await formatReaderFor(format)(memoryByteSource(bytes), { limits });
  const archive = new ArchiveReader(format, index, limits);
  const entries = archive.listDirectory("");
  const limitedEntries = opts.limit !== undefined && opts.limit > 0 ? entries.slice(0, opts.limit) : entries;
  const lines = formatArchiveEntryLines(limitedEntries);
  return lines.length > 0 ? lines.join("\n") : "(empty archive directory)";
}

/** Unknown bytes are left to the reader's binary fallback; recognized corrupt archives throw. */
export async function readArchive(bytes: Uint8Array, formatHint?: ArchiveFormat): Promise<{ format: ArchiveFormat; content: string } | undefined> {
  const format = formatHint ?? sniffArchiveFormat(bytes);
  if (!format) return undefined;
  return { format, content: await listArchiveRoot(bytes, format, { limit: 500 }) };
}
