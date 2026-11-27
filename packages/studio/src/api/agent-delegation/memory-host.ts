import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, type GeneralCapability } from "@skoob/core";
import { bookMemorySourceRefForPath, type AgentMemoryStore, type MemoryReadSnapshot } from "@skoob/core/db";
import type { TianwangMemoryRetrieval } from "@skoob/engine-contracts";
import type { BookEvidenceReader } from "../general-agent/book-evidence-reader.js";
import { createBookMemoryHost as createSharedBookMemoryHost } from "@skoob/memory/native";

/** Compatibility adapter; source grants, snapshot refresh and read policy live in @skoob/memory. */
export async function createBookMemoryHost(options: {
  store: AgentMemoryStore;
  reader: BookEvidenceReader;
  storyEvidence: readonly { ref: string; digest: string }[];
  assertActive: () => Promise<void>;
  snapshot?: MemoryReadSnapshot;
  index?: TianwangMemoryRetrieval | null;
}): Promise<{ snapshot: MemoryReadSnapshot; capabilities: GeneralCapability[] }> {
  const shared = await createSharedBookMemoryHost({
    store: options.store,
    reader: options.reader,
    storyEvidence: options.storyEvidence,
    sourceRefForPath: bookMemorySourceRefForPath,
    assertActive: options.assertActive,
    snapshot: options.snapshot,
    index: options.index,
  });
  const capabilities: GeneralCapability[] = shared.capabilities.map(capability => ({
    available: true,
    effect: "read",
    replaySafe: true,
    resources: async () => [{ id: options.reader.book.id, accessible: true }],
    tool: {
      name: capability.name,
      label: capability.name,
      description: capability.description,
      parameters: capability.name === "memory_search"
        ? Type.Object({ query: Type.Optional(Type.String({ maxLength: 200 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false })
        : Type.Object({ revisionId: Type.String({ format: "uuid" }), offset: Type.Optional(Type.Integer({ minimum: 0 })),
          evidenceOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })) }, { additionalProperties: false }),
      execute: async (_callId, args, signal) => {
        signal?.throwIfAborted();
        const result = await capability.execute(args, signal);
        signal?.throwIfAborted();
        return generalTextResult(result);
      },
    },
  }));
  return { snapshot: shared.snapshot, capabilities };
}
