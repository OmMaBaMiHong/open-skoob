/**
 * 剧场 → 影游：取料，然后交给 core 的纯映射。
 *
 * 分工是刻意的：**这一层只负责把散在三处的素材凑齐**（PG 的群聊、
 * PG 的章节索引、图谱的画像），映射规则在 core/interactive-film/distill。
 * 那样规则能单测，不必起库——凝练的价值全在规则，不在取数。
 */
import { listBookChat, listChatMessages, listChapters, readBook } from "@skoob/core/db";
import {
  distillTheaterToStoryGraph,
  type TheaterScene, type TheaterGate, type TheaterAgent,
} from "@skoob/core";
import type { StoryGraph } from "@skoob/core";

export interface DistillDeps {
  /** 天衍画像。没有图谱时给空数组——凝练照跑，只是角色档案薄一些。 */
  readonly loadAgents: (graphId: string) => Promise<ReadonlyArray<TheaterAgent>>;
  /** 六步编排的闸门决策。 */
  readonly loadGates: (bookId: string) => Promise<ReadonlyArray<TheaterGate>>;
  /** 世界观总纲。 */
  readonly loadStoryCore: (bookId: string) => Promise<string>;
}

export async function distillBookToStoryGraph(
  bookId: string,
  projectId: string,
  deps: DistillDeps,
): Promise<StoryGraph> {
  const book = await readBook(bookId);
  if (!book) throw new Error(`书不存在：${bookId}`);

  /*
   * 每一场群聊 = 一个节点。逐场拉消息而不是一次拉全书：
   * 一本长篇的群聊消息可以上万条，全捞进内存再分组是白费。
   */
  const sessions = await listBookChat(bookId);
  const scenes: TheaterScene[] = [];
  for (const session of sessions) {
    const messages = await listChatMessages(session.id, { limit: 500 });
    scenes.push({
      id: session.uid,
      title: session.title,
      stage: session.stage,
      chapter: session.chapter,
      lines: messages.map((m) => ({
        speaker: m.senderName,
        text: m.content,
        emotion: typeof m.meta.emotion === "string" ? m.meta.emotion : "",
        // 用户发言 = 导演干预，它要变成分支而不是台词。
        isDirector: m.senderKind === "user",
      })),
    });
  }

  const [agents, gates, storyCore, chapters] = await Promise.all([
    book.config.tianyanGraphId
      ? deps.loadAgents(String(book.config.tianyanGraphId)).catch(() => [])
      : Promise.resolve([]),
    deps.loadGates(bookId).catch(() => []),
    deps.loadStoryCore(bookId).catch(() => ""),
    listChapters(bookId),
  ]);

  return distillTheaterToStoryGraph({
    projectId,
    title: book.title,
    genre: book.genre,
    storyCore,
    scenes,
    gates,
    agents,
    chapters: chapters.map((c) => ({ number: c.number, title: c.title })),
  });
}
