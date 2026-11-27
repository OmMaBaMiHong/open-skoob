# Source attribution

This directory contains the read-only archive closure from Oh My Pi 18.3.1, upstream commit `ba344f5e69f28535e7e9a2cf09e5af3643861b73`, `packages/utils/src/ar`. The original MIT license is included in `LICENSE`. Format parsers, decompression algorithms, registry, sniffing, and resource limits retain the pinned implementation.

Skoob changes: ESM import extensions, Node native CRC32 and SHA256, Node file access for ASAR, a memory-only source entry point, and the existing URL-reader root listing adapter. Archive writers, filesystem extraction, HTTP sources and shared caches are not included. The host already supplies fetched bytes. URL listings retain the upstream 500-entry output limit.

CRC32 uses Node native support when available and the pinned OMP `coding-agent/src/utils/terminal-graphics.ts` table implementation otherwise (adapted only for archive seed chaining). Zstandard uses the existing Node native codec lazily; older runtimes without it report an error only when that codec is requested.
