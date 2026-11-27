# Source attribution

The site handlers and compatibility DOM, Turndown, frontmatter, version, and formatting helpers in this directory are adapted from the pinned Oh My Pi sources formerly under `vendor/oh-my-pi/packages/coding-agent/src/web/scrapers`, `coding-agent/src/utils/turndown.ts`, and `packages/utils/src` (version 18.3.1, upstream commit `ba344f5e69f28535e7e9a2cf09e5af3643861b73`, recorded in `vendor/oh-my-pi.provenance.json`). The upstream MIT license is preserved in `LICENSE`.

Skoob changes are limited to ESM imports, request-scoped host fetch/converter injection, Node-compatible YAML parsing, and removing dependencies on the OMP application. YouTube's external downloader was already disabled by the prior Skoob host transport and is not included. The prior isolated worker started with an empty disposable cache and no GitHub environment credentials; this module preserves those boundaries without shared application caches or ambient credentials.
