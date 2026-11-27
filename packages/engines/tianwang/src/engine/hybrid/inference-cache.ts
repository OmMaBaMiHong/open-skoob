import { homedir } from "node:os";
import { join } from "node:path";

/** Model files belong in writable app data, rather than the installed package. */
export function localInferenceCacheDirectory(): string {
  const dataDir = process.env.SKOOB_DATA_DIR?.trim();
  return dataDir ? join(dataDir, "cache", "transformers") : join(homedir(), ".cache", "skoob", "transformers");
}
