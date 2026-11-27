import type {
  ApiErrorBody,
  ChapterMeta,
  ChapterRecord,
  CreateStoryInput,
  Diagnostics,
  ModelSetting,
  StoryConfig,
  StoryTask,
  TaskAccepted,
  UpdateStoryInput,
} from "./contracts.ts";

export class SkoobApiError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error.message);
    this.name = "SkoobApiError";
    this.code = body.error.code;
    this.details = body.error.details;
    this.status = status;
  }
}

export interface SkoobStudioClient {
  listStories(): Promise<StoryConfig[]>;
  createStory(input: CreateStoryInput): Promise<StoryConfig>;
  getStory(storyId: string): Promise<StoryConfig>;
  updateStory(storyId: string, input: UpdateStoryInput): Promise<StoryConfig>;
  listChapters(storyId: string): Promise<ChapterMeta[]>;
  getChapter(storyId: string, chapterNumber: number): Promise<ChapterRecord>;
  reviewChapter(storyId: string, chapterNumber: number, status: "approve" | "reject", reviewNote?: string): Promise<ChapterMeta>;
  startStoryOperation(storyId: string, operation: "write" | "plan" | "compose" | "draft" | "audit" | "revise", input?: unknown): Promise<TaskAccepted>;
  getTask(taskId: string): Promise<StoryTask>;
  cancelTask(taskId: string): Promise<StoryTask>;
  listModels(): Promise<ModelSetting[]>;
  diagnostics(): Promise<Diagnostics>;
  startForecast(storyId: string, input: unknown): Promise<TaskAccepted>;
  selectForecast(storyId: string, forecastId: string, input: unknown): Promise<TaskAccepted>;
  createTranslation(input: unknown): Promise<TaskAccepted>;
  runTranslation(projectId: string, input?: unknown): Promise<TaskAccepted>;
  createPlayRun(input: unknown): Promise<TaskAccepted>;
  applyPlayAction(runId: string, input: unknown): Promise<TaskAccepted>;
  createStoryGraph(input: unknown): Promise<TaskAccepted>;
  validateStoryGraph(graphId: string, input?: unknown): Promise<TaskAccepted>;
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export function createSkoobStudioClient(baseUrl: string, fetcher: Fetcher = fetch): SkoobStudioClient {
  const base = `${baseUrl.replace(/\/$/u, "")}/api/v1`;
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetcher(`${base}${path}`, init);
    if (!response.ok) {
      const body = await response.json() as ApiErrorBody;
      throw new SkoobApiError(response.status, body);
    }
    return await response.json() as T;
  };
  const json = (method: string, body?: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return {
    listStories: () => request("/stories"),
    createStory: (input) => request("/stories", json("POST", input)),
    getStory: (storyId) => request(`/stories/${encodeURIComponent(storyId)}`),
    updateStory: (storyId, input) => request(`/stories/${encodeURIComponent(storyId)}`, json("PATCH", input)),
    listChapters: (storyId) => request(`/stories/${encodeURIComponent(storyId)}/chapters`),
    getChapter: (storyId, chapter) => request(`/stories/${encodeURIComponent(storyId)}/chapters/${chapter}`),
    reviewChapter: (storyId, chapter, status, reviewNote) => request(`/stories/${encodeURIComponent(storyId)}/chapters/${chapter}/${status}`, json("POST", { reviewNote })),
    startStoryOperation: (storyId, operation, input) => request(`/stories/${encodeURIComponent(storyId)}/${operation}`, json("POST", input)),
    getTask: (taskId) => request(`/tasks/${encodeURIComponent(taskId)}`),
    cancelTask: (taskId) => request(`/tasks/${encodeURIComponent(taskId)}/cancel`, json("POST")),
    listModels: () => request("/config/models"),
    diagnostics: () => request("/diagnostics"),
    startForecast: (storyId, input) => request(`/stories/${encodeURIComponent(storyId)}/forecasts`, json("POST", input)),
    selectForecast: (storyId, forecastId, input) => request(`/stories/${encodeURIComponent(storyId)}/forecasts/${encodeURIComponent(forecastId)}/select`, json("POST", input)),
    createTranslation: (input) => request("/translations", json("POST", input)),
    runTranslation: (projectId, input) => request(`/translations/${encodeURIComponent(projectId)}/run`, json("POST", input)),
    createPlayRun: (input) => request("/play/runs", json("POST", input)),
    applyPlayAction: (runId, input) => request(`/play/runs/${encodeURIComponent(runId)}/actions`, json("POST", input)),
    createStoryGraph: (input) => request("/story-graphs", json("POST", input)),
    validateStoryGraph: (graphId, input) => request(`/story-graphs/${encodeURIComponent(graphId)}/validate`, json("POST", input)),
  };
}
