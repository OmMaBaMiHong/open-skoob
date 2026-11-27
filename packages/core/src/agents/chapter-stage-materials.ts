import { AsyncLocalStorage } from "node:async_hooks";
import type { ParsedGenreProfile } from "../models/genre-profile.js";
import type { LoadedPromptPackPrompt } from "../skills/prompt-pack.js";
import type { WritingAgentStep } from "./prompt-skills.js";

/** Exact hot-loaded inputs of one chapter stage; readers consume what was hashed. */
export interface ChapterStageMaterials {
  readonly projectRoot: string;
  readonly genreId: string;
  readonly genre: ParsedGenreProfile;
  readonly book?: { readonly dir: string; readonly language: "zh" | "en" | undefined };
  readonly reviewer?: { readonly step: WritingAgentStep; readonly body: string };
  readonly prompt?: LoadedPromptPackPrompt;
}

const materials = new AsyncLocalStorage<ChapterStageMaterials>();

export function withChapterStageMaterials<T>(snapshot: ChapterStageMaterials | undefined, run: () => T): T {
  return snapshot ? materials.run(snapshot, run) : run();
}

export function currentChapterStageMaterials(): ChapterStageMaterials | undefined {
  return materials.getStore();
}
