import { createHash, randomUUID } from "node:crypto";
import { bookMemorySourceRefForPath, type AgentMemoryStore, type MemoryReadSnapshot, type MemoryScope, type MemorySource, type SourceEvidence } from "@skoob/core/db";
import { describe, expect, it, vi } from "vitest";
import { BookEvidenceReader, type BookEvidencePort } from "../general-agent/book-evidence-reader.js";
import { createBookMemoryHost } from "./memory-host.js";
import { createReadToolHost } from "./tool-host.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const signal = new AbortController().signal;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

async function readerFixture() {
  const ownerId = randomUUID();
  const bookId = randomUUID();
  const files = new Map([
    ["chapters/0001.md", "第一章：雨夜入城。"],
    ["chapters/0002.md", "第二章：天亮离开。"],
    ["chapters/0003.md", "第三章：抵达旧站。"],
    ["story/lead.md", "林舟是本书主角。"],
    ["story/outline.md", "终章发生在冬天。"],
  ]);
  const port: BookEvidencePort = {
    book: vi.fn(async id => ({ id, title: "雨夜", ownerUserId: ownerId, updatedAt: "revision-1" } as never)),
    chapters: vi.fn(async () => [1, 2, 3].map(number => ({
      number,
      title: `第${number}章`,
      objectPath: `chapters/${String(number).padStart(4, "0")}.md`,
      contentSha256: hash(files.get(`chapters/${String(number).padStart(4, "0")}.md`)!),
    } as never))),
    files: vi.fn(async () => ["story/lead.md", "story/outline.md"]),
    read: vi.fn(async (_id, path) => files.get(path) ?? null),
    memory: vi.fn(async () => ({})),
  };
  const reader = await BookEvidenceReader.forConversation(ownerId, bookId, port);
  return { ownerId, bookId, files, reader, storyEvidence: await reader.freezeStoryEvidence() };
}

type SearchBehavior = (snapshot: MemoryReadSnapshot, query: string, options?: { offset?: number; limit?: number }) => Promise<unknown>;
type DetailBehavior = (snapshot: MemoryReadSnapshot, revisionId: string, options?: { offset?: number; limit?: number; evidenceOffset?: number }) => Promise<unknown>;

function memoryStore(
  branchSources: Record<string, MemorySource[]>,
  behaviors: { search?: SearchBehavior; read?: DetailBehavior } = {},
) {
  const entry = { logicalKey: "timeline", revisionId: randomUUID(), contentHash: hash("派生记忆正文，不进入快照") };
  const fake = {
    listSources: vi.fn(async (scope: MemoryScope) => branchSources[scope.branchKey] ?? []),
    freezeRead: vi.fn(async (scope: MemoryScope, sources: SourceEvidence[]) => {
      const body = { schemaVersion: 1 as const, scope: { ...scope }, sources: structuredClone(sources),
        entries: sources.length ? [{ ...entry }] : [] };
      return { ...body, digest: hash(canonical(body)) } satisfies MemoryReadSnapshot;
    }),
    assertReadSnapshot: vi.fn(async () => {}),
    searchRead: vi.fn(async (snapshot: MemoryReadSnapshot, query: string, options?: { offset?: number; limit?: number }) => {
      if (behaviors.search) return behaviors.search(snapshot, query, options);
      return { snapshotDigest: snapshot.digest, items: [], nextOffset: null };
    }),
    readDetail: vi.fn(async (snapshot: MemoryReadSnapshot, revisionId: string, options?: { offset?: number; limit?: number; evidenceOffset?: number }) => {
      if (behaviors.read) return behaviors.read(snapshot, revisionId, options);
      if (!snapshot.entries.some(item => item.revisionId === revisionId)) throw new Error("MEMORY_READ_REVISION_OUT_OF_SCOPE");
      return { snapshotDigest: snapshot.digest, revisionId, content: "仅工具读取时出现的派生正文", offset: options?.offset ?? 0,
        nextOffset: null, totalChars: 16, evidence: [], evidenceCount: 0, evidenceNextOffset: null };
    }),
    recordSource: vi.fn(),
  };
  return { store: fake as unknown as AgentMemoryStore, fake };
}

function source(path: string, contentHash: string, overrides: Partial<MemorySource> = {}): MemorySource {
  const deleted = overrides.deleted ?? false;
  return {
    sourceRef: bookMemorySourceRefForPath(path),
    revisionId: randomUUID(),
    contentHash: deleted ? null : contentHash,
    contentRef: deleted ? null : `content:${contentHash}`,
    deleted,
    ...overrides,
  };
}

function execute(capability: { tool: { execute: (...args: never[]) => Promise<unknown> } }, args: unknown) {
  return (capability.tool.execute as unknown as (callId: string, args: unknown, signal: AbortSignal) => Promise<unknown>)("test-call", args, signal);
}

describe("trusted book memory host", () => {
  it("grants only current main-branch sources matching the reader's chapter and frozen story hashes", async () => {
    const f = await readerFixture();
    const chapter1 = f.files.get("chapters/0001.md")!;
    const chapter2 = f.files.get("chapters/0002.md")!;
    const chapter3 = f.files.get("chapters/0003.md")!;
    const lead = f.files.get("story/lead.md")!;
    const outline = f.files.get("story/outline.md")!;
    const mainSources = [
      source("chapters/0001.md", hash(chapter1)),
      source("chapters/0002.md", hash("older chapter 2")),
      source("chapters/0003.md", hash(chapter3), { deleted: true }),
      source("story/lead.md", hash(lead)),
      source("story/outline.md", hash("older outline")),
      source("chapters/0099.md", hash(chapter1)),
      source("story/private.md", hash(lead)),
    ];
    const otherBranch = [source("chapters/0001.md", hash(chapter1))];
    const { store, fake } = memoryStore({ main: mainSources, alternate: otherBranch });
    const activeOrder: string[] = [];

    const prepared = await createBookMemoryHost({ store, reader: f.reader, storyEvidence: f.storyEvidence,
      assertActive: async () => { activeOrder.push("active"); } });
    const expectedScope = { ownerId: f.ownerId, domain: "book", domainId: f.bookId, branchKey: "main" };
    expect(fake.listSources).toHaveBeenCalledExactlyOnceWith(expectedScope);
    expect(fake.freezeRead).toHaveBeenCalledExactlyOnceWith(expectedScope, [
      { type: "source", sourceRef: bookMemorySourceRefForPath("chapters/0001.md"),
        revisionId: mainSources[0]!.revisionId, contentHash: hash(chapter1) },
      { type: "source", sourceRef: bookMemorySourceRefForPath("story/lead.md"),
        revisionId: mainSources[3]!.revisionId, contentHash: hash(lead) },
    ]);
    expect(prepared.snapshot.scope).toEqual(expectedScope);
    expect(prepared.snapshot.sources).toHaveLength(2);
    expect(prepared.snapshot.entries).toHaveLength(1);
    expect(JSON.stringify(prepared.snapshot)).not.toContain("派生记忆正文");
    const frozenView = structuredClone(prepared.snapshot);
    const read = prepared.capabilities.find(item => item.tool.name === "memory_read")!;
    await execute(read, { revisionId: prepared.snapshot.entries[0]!.revisionId, evidenceOffset: 7 });
    expect(fake.readDetail).toHaveBeenCalledExactlyOnceWith(frozenView, prepared.snapshot.entries[0]!.revisionId,
      { offset: 0, limit: 12_000, evidenceOffset: 7 });

    // The caller receives its own copy; mutating it cannot widen the capability's frozen grant.
    const exposed = prepared.snapshot as unknown as { scope: { domainId: string }; sources: SourceEvidence[] };
    exposed.scope.domainId = "another-book";
    exposed.sources.splice(0, exposed.sources.length);
    const search = prepared.capabilities.find(item => item.tool.name === "memory_search")!;
    activeOrder.length = 0;
    fake.searchRead.mockImplementationOnce(async snapshot => {
      activeOrder.push("search");
      expect(snapshot.scope).toEqual(expectedScope);
      expect(snapshot.sources).toHaveLength(2);
      return { snapshotDigest: snapshot.digest, items: [], nextOffset: null };
    });
    await execute(search, { query: "时间线", offset: 0 });
    expect(activeOrder).toEqual(["active", "search", "active"]);
    expect(fake.recordSource).not.toHaveBeenCalled();
  });

  it("keeps empty-book tools stable and enforces strict bounded arguments and frozen revision membership", async () => {
    const f = await readerFixture();
    const { store, fake } = memoryStore({ main: [] });
    const prepared = await createBookMemoryHost({ store, reader: f.reader, storyEvidence: f.storyEvidence, assertActive: vi.fn(async () => {}) });
    expect(prepared.snapshot.sources).toEqual([]);
    expect(prepared.snapshot.entries).toEqual([]);
    expect(prepared.capabilities.map(item => item.tool.name)).toEqual(["memory_search", "memory_read"]);

    const host = createReadToolHost(prepared.capabilities, {
      ownerId: f.ownerId,
      bookId: f.bookId,
      allowedToolNames: ["memory_search", "memory_read"],
      assertActive: vi.fn(async () => {}),
    });
    expect(host.tools.map(tool => tool.name)).toEqual(["skoob_memory_read", "skoob_memory_search"]);
    const searchSchema = host.tools.find(tool => tool.name === "skoob_memory_search")!.parameters;
    const readTool = host.tools.find(tool => tool.name === "skoob_memory_read")!;
    const readSchema = readTool.parameters;
    expect(searchSchema).toMatchObject({ additionalProperties: false, properties: { query: { maxLength: 200 }, offset: { minimum: 0 } } });
    expect(Object.keys(searchSchema.properties as object).sort()).toEqual(["offset", "query"]);
    expect(readSchema).toMatchObject({ additionalProperties: false, properties: {
      revisionId: { format: "uuid" }, offset: { minimum: 0 },
      evidenceOffset: { minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    } });
    expect(Object.keys(readSchema.properties as object).sort()).toEqual(["evidenceOffset", "offset", "revisionId"]);
    expect(readTool.description).toContain("evidenceNextOffset");
    expect(readTool.description).toContain("referenceTruncated");

    const search = prepared.capabilities.find(item => item.tool.name === "memory_search")!;
    const read = prepared.capabilities.find(item => item.tool.name === "memory_read")!;
    await expect(execute(search, { query: "q".repeat(201) })).rejects.toThrow();
    await expect(execute(search, { query: "q", ownerId: f.ownerId })).rejects.toThrow();
    await expect(execute(search, { offset: -1 })).rejects.toThrow();
    await expect(execute(read, { revisionId: "not-a-uuid" })).rejects.toThrow();
    await expect(execute(read, { revisionId: randomUUID(), bookId: f.bookId })).rejects.toThrow();
    await expect(execute(read, { revisionId: randomUUID(), evidenceOffset: -1 })).rejects.toThrow();
    await expect(execute(read, { revisionId: randomUUID(), evidenceOffset: 1.5 })).rejects.toThrow();
    await expect(execute(read, { revisionId: randomUUID(), evidenceOffset: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow();
    expect(fake.readDetail).not.toHaveBeenCalled();
    await expect(execute(read, { revisionId: randomUUID() })).rejects.toThrow("MEMORY_READ_REVISION_OUT_OF_SCOPE");
    expect(fake.readDetail).toHaveBeenCalledExactlyOnceWith(prepared.snapshot, expect.any(String),
      { offset: 0, limit: 12_000, evidenceOffset: 0 });
    await execute(search, {});
    expect(fake.searchRead).toHaveBeenCalledWith(prepared.snapshot, "", { offset: 0, limit: 10 });
    expect(fake.recordSource).not.toHaveBeenCalled();
  });

  it("degrades stale optional reads to an empty unavailable result", async () => {
    const f = await readerFixture();
    const { store, fake } = memoryStore({ main: [] }, { search: async () => { throw new Error("MEMORY_READ_SNAPSHOT_STALE"); } });
    const active = vi.fn(async () => {});
    const prepared = await createBookMemoryHost({ store, reader: f.reader, storyEvidence: f.storyEvidence, assertActive: active });
    const search = prepared.capabilities.find(item => item.tool.name === "memory_search")!;
    active.mockClear();
    expect((await execute(search, {}) as { details: unknown }).details).toMatchObject({ retrieval: { unavailable: true } });
    expect(active).toHaveBeenCalledTimes(2);
    expect(fake.searchRead).toHaveBeenCalledExactlyOnceWith(prepared.snapshot, "", { offset: 0, limit: 10 });
  });

  it("keeps the original snapshot digest when a resumed book view has lost a source grant", async () => {
    const f = await readerFixture();
    const chapter = f.files.get("chapters/0001.md")!;
    const originalSource = source("chapters/0001.md", hash(chapter));
    const { store, fake } = memoryStore({ main: [originalSource] });
    const created = await createBookMemoryHost({ store, reader: f.reader, storyEvidence: f.storyEvidence, assertActive: vi.fn(async () => {}) });
    const frozen = structuredClone(created.snapshot);
    fake.listSources.mockResolvedValueOnce([]);

    const resumed = await createBookMemoryHost({ store, reader: f.reader, storyEvidence: f.storyEvidence,
      assertActive: vi.fn(async () => {}), snapshot: frozen });
    expect(resumed.snapshot).toEqual(frozen);
    expect(resumed.snapshot.digest).toBe(frozen.digest);
    expect(fake.freezeRead).toHaveBeenCalledTimes(1);
    const search = resumed.capabilities.find(item => item.tool.name === "memory_search")!;
    expect((await execute(search, {}) as { details: unknown }).details)
      .toMatchObject({ snapshotDigest: frozen.digest, items: [], retrieval: { unavailable: true } });
    expect(fake.searchRead).not.toHaveBeenCalled();
  });
});
