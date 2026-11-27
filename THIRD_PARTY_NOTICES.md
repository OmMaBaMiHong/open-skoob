# Skoob Third-Party Provenance And Distribution Gate

## OMP Source Reference and Extracted Capabilities (2026-09-28)

The OMP source snapshot remains a migration reference under `vendor/oh-my-pi/`.
The upstream is [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi), version 18.3.1,
commit `ba344f5e69f28535e7e9a2cf09e5af3643861b73`. Its license, provenance and patch
inventory remain in the repository. The snapshot is not launched or packaged by
the unified application. MCP, LSP and other remaining capabilities are being
mapped into Skoob modules before their reference source can be retired.

The application uses the pnpm-managed `@earendil-works/pi-agent-core` library;
Skoob owns the shared execution lifecycle, `packages/memory` owns memory policy,
and `packages/web-research` owns extracted search behavior. Extracted code retains
its upstream MIT license in `packages/web-research/OMP-LICENSE` and package notices.
Existing OMP-shaped persisted session identifiers remain readable; they do not
start an OMP process.

Skoob is developed in the `pi` repository under its root MIT license. This file records the external software and reference repositories used by the Skoob three-engine work. The machine-readable authority is `third-party-provenance.json`.

## Runtime Dependencies

| Package | Version | License | Use |
| --- | --- | --- | --- |
| `fast-xml-parser` | 5.10.1 | MIT | RSS and Atom parsing |
| `cron-parser` | 5.6.2 | MIT | timezone-aware schedule calculation |
| `crawlee` | 3.17.0 | Apache-2.0 | allowlisted crawl fallback |

The package versions above are pinned in `core/package.json` and resolved by the root workspace lockfile. The lock keeps `fast-xml-parser@5.10.1` under the Skoob workspace because another workspace dependency still resolves the root-level 5.7.3 package.

## Reference Repositories

| Repository | License | Skoob boundary |
| --- | --- | --- |
| Niubix | AGPL-3.0 | behavioral and fixture reference; redistributed assets listed below require a separate rights decision |
| MiroFish | AGPL-3.0 | product-flow reference only; no runtime import or vendored service |
| RSSHub | AGPL-3.0 | independent service; Skoob consumes standard RSS/Atom output |
| TrendRadar | GPL-3.0 | scheduling and trend-product semantics reference only |
| OASIS | Apache-2.0 | social action, recommendation and metric behavior reference for the independent TypeScript Tianyan implementation |
| newsnow | MIT | source-adapter pattern reference |
| Crawlee | Apache-2.0 | runtime dependency and controlled crawling reference |

Exact repository HEADs and license SHA-256 values are recorded in `third-party-provenance.json`. Skoob production source contains no Python sidecar and no runtime import from these local external workspaces.

## Redistributed Niubix Assets

The following current Skoob assets are derived from or generated from the Niubix repository:

- 30 files under `core/genres/` that state they preserve the Niubix genre guide and original structured parameters.
- `studio/src/data/tianwang-authors.ts`, generated from `Niubix/backend/app/models/author_catalog.py`.

Rights confirmation required: these assets are present because the product migration requested them, but no separate ownership or relicensing evidence is recorded in this repository. Their presence keeps the Skoob MIT-only distribution gate blocked.

This notice does not resolve AGPL-3.0 obligations, establish ownership, or grant a separate license. The gate can be cleared only by recording an independent authorization from the rights holder, or by replacing/removing the assets through the repository's recoverable commit-and-push deletion process.

## Goutoujunshi consultation package (2026-10-14)

The full runtime Skill, 44 knowledge/practical documents, optional memory script and agent metadata from [shengjidaguai-china/goutoujunshi-jev-chat](https://github.com/shengjidaguai-china/goutoujunshi-jev-chat) at `fcd71c6c4fb38254f9d4184b27a3fda0a5ebb8f9` are preserved under `packages/core/src/agents/skills/goutoujunshi/`. Original bytes, MIT license and SHA-256 inventory are retained in `LICENSE` and `upstream.json`. `SKOOB.md` adapts host tools and storage; `SKOOB-NOVEL.md` retains the existing novel method. The private relationship tools implement the original five scopes and reversible consent/storage controls in the existing account database. `relationship-trend.ts` ports the original Jev `trend.py` message-balance algorithm to uploaded CSV inputs. Independent native capture/overlay/mobile clients are not bundled; the user chose existing Skoob upload, image and chat surfaces.

## Production execution graph (2026-10-26)

`packages/core/src/production/execution-plan.ts` adapts target-closure DAG and
reference-only input semantics from [anymouschina/TapCanvas](https://github.com/anymouschina/TapCanvas),
commit `aabb8f4f5d88eb4f66ed28ef8916e0ddeceb29ae`. The relevant upstream units are
`packages/schemas/canvas-edge-semantics/index.ts`, `apps/web/src/runner/dag.ts`
and `apps/web/src/runner/nodeReferenceInputs.ts`. This is a pure compiler;
TapCanvas's runtime, stores, queue, browser UI and services are not imported.
The MIT license (Copyright (c) 2025 Beq) is preserved at
`packages/core/src/production/third-party/TAPCANVAS-LICENSE` and copied into
the corresponding package distribution path.
