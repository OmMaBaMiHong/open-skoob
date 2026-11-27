export interface StoryAdaptationBrief {
  readonly storyId: string;
  readonly title: string;
  readonly characters: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly setting: string;
  readonly beats: ReadonlyArray<string>;
  readonly dialogue: ReadonlyArray<string>;
  readonly constraints: ReadonlyArray<string>;
}

export interface StoryAdaptationPort {
  adapt(input: StoryAdaptationBrief, signal?: AbortSignal): Promise<{ readonly projectId: string }>;
}

export function createStoryAdaptationBrief(input: StoryAdaptationBrief): StoryAdaptationBrief {
  return StoryAdaptationBriefSchema.parse(input);
}
import { z } from "zod";

export const StoryAdaptationBriefSchema = z.object({
  storyId: z.string().min(1),
  title: z.string().min(1),
  characters: z.array(z.object({ name: z.string().min(1), description: z.string().min(1) })),
  setting: z.string().min(1),
  beats: z.array(z.string().min(1)).min(1),
  dialogue: z.array(z.string()),
  constraints: z.array(z.string()),
});
