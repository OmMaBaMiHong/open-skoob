/** Optional CLI for the same built-in styles initialized by the server bootstrap. */
import { pathToFileURL } from "node:url";
import { seedCreativeStyles } from "../packages/core/src/creative-styles/builtin-creative-styles.js";

// Preserve the existing test/tool import surface; the implementation belongs to Core.
export * from "../packages/core/src/creative-styles/builtin-creative-styles.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { findCreativeStyleBySlug, saveCreativeStyle } = await import("../packages/core/src/db/creative-style-store.js");
  const { closePool } = await import("../packages/core/src/db/pool.js");
  try { console.log(JSON.stringify(await seedCreativeStyles({ find: findCreativeStyleBySlug, save: saveCreativeStyle }), null, 2)); }
  finally { await closePool(); }
}
