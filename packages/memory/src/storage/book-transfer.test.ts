import { describe, expect, it } from "vitest";
import {
  MEMORY_TRANSFER_TABLES, memoryTransferScopeKeys, normalizeMemoryTransfer,
  prepareMemoryTransferImport, memoryTransferObjects, assertMemoryTransferScope,
  type MemoryTransferTables,
} from "./book-transfer.js";

const empty = () => Object.fromEntries(MEMORY_TRANSFER_TABLES.map(table => [table, []])) as MemoryTransferTables;
const scope = { ownerId: "owner", domain: "book", domainId: "local-book", branchKey: "main" };

describe("book memory transfer", () => {
  it("rekeys all evidence/history rows from the remapped scope while preserving source and accepted revision identities", () => {
    const tables = empty();
    tables.agent_memory_sources.push({ id: 51, owner_id: "owner", scope_key: "cloud-key", scope, slug: "source", source_ref: "story/world.md", head_revision: "source-rev" });
    tables.agent_memory_items.push({ id: 82, owner_id: "owner", scope_key: "cloud-key", scope, slug: "item", accepted_revision: "accepted-rev", lock_version: 7 });
    tables.agent_memory_evidence.push({ id: 19, owner_id: "owner", scope_key: "cloud-key", revision_id: "accepted-rev", target_revision: "source-rev" });
    prepareMemoryTransferImport(tables, "owner");
    const key = tables.agent_memory_sources[0]!.scope_key;
    expect(key).not.toBe("cloud-key");
    expect(tables.agent_memory_evidence[0]!.scope_key).toBe(key);
    expect(tables.agent_memory_items[0]).toMatchObject({ slug: "item", accepted_revision: "accepted-rev", lock_version: 7 });
    expect(tables.agent_memory_index_scopes).toEqual([{ owner_id: "owner", scope_key: key, scope, collection_key: expect.stringMatching(/^skoob-memory-/) }]);
    expect(() => assertMemoryTransferScope(tables, "owner", "local-book")).not.toThrow();
    expect(() => assertMemoryTransferScope(tables, "someone-else", "local-book")).toThrow("WORKSPACE_SCOPE_INVALID");
  });

  it("portable documents ignore local numeric IDs and index collections without changing accepted content or hashes", () => {
    const tables = empty();
    tables.agent_memory_sources.push({ id: 1, owner_id: "owner", scope_key: "old", scope, head_revision: "v2" });
    tables.agent_memory_items.push({ id: 2, owner_id: "owner", scope_key: "old", scope, accepted_revision: "v3" });
    tables.agent_memory_revisions.push({ id: 4, scope_key: "old", slug: "v3", content: "已确认正文", content_hash: "hash" });
    tables.agent_memory_index_scopes.push({ owner_id: "owner", scope_key: "old", scope, collection_key: "remote-index", created_at: "yesterday" });
    tables.agent_memory_source_revisions.push({ scope_key: "old", content_ref: "sources/v2.md", content_hash: "content-hash" });
    normalizeMemoryTransfer(tables);
    expect(tables.agent_memory_revisions[0]).toMatchObject({ slug: "v3", content: "已确认正文", content_hash: "hash" });
    expect(tables.agent_memory_revisions[0]).not.toHaveProperty("id");
    expect(tables.agent_memory_index_scopes[0]).not.toHaveProperty("collection_key");
    expect(memoryTransferScopeKeys(tables).has(tables.agent_memory_revisions[0]!.scope_key)).toBe(true);
    expect(memoryTransferObjects(tables, "books/local/")).toEqual([{ key: "books/local/sources/v2.md", sha256: "content-hash" }]);
  });
});
