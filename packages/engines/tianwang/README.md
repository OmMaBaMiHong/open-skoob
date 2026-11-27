# tianwang

Tianwang novel indexing and hybrid retrieval engine library for Skoob. Pure
TypeScript library package (no app, no eval suite).

## What it does

- **Deterministic ingest** (`ingestTianwangNovelIndex`) — reads a Skoob analysis
  book (`book.json` + `chapters/`), builds a v2 novel index
  (`story/index/tianwang-index.v2.json`, chapter-level, sha256-verified), splits
  chapters with llamaindex `SentenceSplitter`, embeds chunks, and writes them to
  Neo4j. No LLM calls.
- **Hybrid retrieval** (`TianwangHybridRetriever`) — Neo4j vector index
  (`tianwang_chunk_embedding`, cosine) + Neo4j fulltext index
  (`tianwang_chunk_fulltext`, `cjk` analyzer), RRF fusion, local cross-encoder
  rerank, chapter-level evidence with sha256 integrity checks (drifted chapters
  are reported as stale).
- **Embeddings** — local ONNX bge-m3 via `@xenova/transformers`
  (`createTianwangEmbedder`, 1024 dimensions), or any OpenAI-compatible
  `/embeddings` endpoint such as LM Studio (`createOpenAiCompatibleEmbedder`).
- **Reranking** — local ONNX `Xenova/bge-reranker-base`
  (`createTianwangReranker`).

## Commands

```bash
npm run build      # tsc -p tsconfig.lib.json -> dist/
npm run typecheck
npm test           # vitest run
```

## Notes

- `@xenova/transformers` imports `sharp`; the monorepo root pins
  `"overrides": { "sharp": "0.33.5" }` so prebuilt binaries install without
  lifecycle scripts.
- The Neo4j integration test is env-gated on `SKOOB_NEO4J_URI` /
  `SKOOB_NEO4J_USER` / `SKOOB_NEO4J_PASSWORD` (`SKOOB_NEO4J_DATABASE` optional).
- v1 PageIndex-era index files are rejected with a rebuild hint; rebuild via
  the studio `tianwang-index-build` workflow.
