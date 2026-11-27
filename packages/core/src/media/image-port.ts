import type { GeneratedMedia } from "./cover-port.ts";

export interface StoryImageBrief {
  readonly storyId: string;
  readonly subjectId: string;
  readonly subjectType: "character" | "location" | "item" | "evidence" | "scene" | "story-node";
  readonly prompt: string;
}

export interface StoryImageGenerator {
  generate(input: StoryImageBrief, signal?: AbortSignal): Promise<GeneratedMedia>;
}
