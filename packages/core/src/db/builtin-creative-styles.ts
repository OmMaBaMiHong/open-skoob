import { seedCreativeStyles } from "../creative-styles/builtin-creative-styles.js";
import { findCreativeStyleBySlug, saveCreativeStyle } from "./creative-style-store.js";
import { getPool } from "./pool.js";

/** Initialize shipped style assets through the same store used by the library. */
export async function syncBuiltinCreativeStyles() {
  // Asset registration is optional when the existing database capability is disabled.
  if (!getPool()) return { enabled: false as const, created: 0, reused: 0 };
  const summary = await seedCreativeStyles({ find: findCreativeStyleBySlug, save: saveCreativeStyle });
  return { enabled: true as const, ...summary };
}
