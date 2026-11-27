import type { ChapterMeta, CreateStoryInput, StoryConfig, UpdateStoryInput } from "@skoob/core";

export type { ChapterMeta, CreateStoryInput, StoryConfig, UpdateStoryInput };

export interface ApiErrorBody {
  readonly error: { readonly code: string; readonly message: string; readonly details?: unknown };
}

export interface TaskAccepted { readonly taskId: string }
export interface StoryTask {
  readonly id: string;
  readonly kind: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly createdAt: string;
}

export interface ChapterRecord {
  readonly meta: ChapterMeta;
  readonly content: string;
  readonly path: string;
}

export interface ModelSetting {
  readonly provider: string;
  readonly modelId: string;
  readonly configured: boolean;
}

export interface Diagnostics {
  readonly node: string;
  readonly workspaceWritable: boolean;
  readonly skills: ReadonlyArray<string>;
  readonly models: ReadonlyArray<string>;
  readonly media: ReadonlyArray<string>;
  readonly sqlite: boolean;
  readonly notifications: ReadonlyArray<string>;
}
