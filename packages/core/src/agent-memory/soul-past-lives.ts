import { createHash } from "node:crypto";
import type { SoulSubjectRef } from "@skoob/engine-contracts";
import type { MemoryScope } from "@skoob/memory/contracts";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { z } from "zod";

// Lossy topic projection, not an extract of a sentence (which could retain names or plot secrets).
// A topic means the record mentioned it; it does not assert the event happened or infer an emotion.
const topics = [
  ["相遇与离别", /相遇|重逢|离别|告别|团聚|分别/u],
  ["信任与牵挂", /信任|牵挂|守护|关怀|陪伴|担忧/u],
  ["冲突与求生", /冲突|战斗|危机|逃离|求生|危险|对抗/u],
  ["探索与追寻", /探索|追寻|调查|寻找|谜团|线索/u],
  ["协作与抉择", /协作|合作|结盟|抉择|选择|决策/u],
  ["成长与挫折", /成长|修炼|突破|失败|挫折|磨炼/u],
  ["希望与失落", /希望|期待|失落|遗憾|悲伤|欣喜/u],
  ["日常与归属", /日常|生活|家园|归属|故乡|安宁/u],
] as const;
const Payload = z.object({ version: z.literal(1), bookId: z.string(), title: z.string(),
  impression: z.string(), sourceRevisions: z.array(z.string()) }).strict();
export type SoulPastLife = z.infer<typeof Payload> & { revisionId: string };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const prefix = (subject: SoulSubjectRef) => `soul:${subject.namespace}:${encodeURIComponent(subject.uid)}:past-life:`;
const scopeOf = (ownerId: string): MemoryScope => ({ ownerId, domain: "user", domainId: ownerId, branchKey: "main" });

/** No copied sentences, inferred biography, invented feelings, or model request. */
export function fadeSoulExperience(contents: readonly string[]): string {
  const found = topics.filter(([, pattern]) => contents.some(text => pattern.test(text))).map(([label]) => label);
  return "我记得自己曾与这个小说世界有过联系。"
    + (found.length ? `留下的模糊印象与${found.join("、")}有关；这只是旧记录的主题，不能据此断言发生过哪些事。`
      : contents.length ? "还记得曾有过一些经历，具体内容已经模糊。" : "没有可辨认的经历细节，也不补造故事。")
    + "具体人物、地点、对话和事情经过已想不起来。";
}

/** A derived view in the original memory repository, never a second archive or book access grant. */
export class SoulPastLives {
  constructor(readonly memory: AgentMemoryStore) {}

  async capture(ownerId: string, subject: SoulSubjectRef, book: { id: string; title: string; memoryOwnerId: string }) {
    const contents: string[] = [], sourceRevisions: string[] = [];
    const scopes = await this.memory.listScopes(book.memoryOwnerId, { domain: "book", domainId: book.id });
    // The original simulation sink uses agent:<uid> keys for both cast and participating avatars.
    const legacyPrefix = `agent:${subject.uid}:`;
    const experiencePrefix = `${subject.namespace === "agent" ? "agent" : "avatar"}:${encodeURIComponent(subject.uid)}:experience:`;
    const notesKey = `soul:${subject.namespace}:${encodeURIComponent(subject.uid)}:block:working-notes`;
    for (const scope of scopes) {
      const sources = (await this.memory.listSources(scope)).filter(source => !source.deleted && source.contentHash);
      const frozen = await this.memory.freezeRead(scope, sources.map(source => ({ type: "source" as const,
        sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! })));
      const keys = frozen.entries.filter(entry => entry.logicalKey === notesKey || entry.logicalKey.startsWith(experiencePrefix)
        || ["经历", "关系", "底账", "手段", "画像"].some(key => entry.logicalKey === legacyPrefix + key)).map(entry => entry.logicalKey);
      const snapshot = await this.memory.snapshot(scope, keys);
      for (const item of snapshot.memories) {
        const content = item.logicalKey === notesKey ? (JSON.parse(item.content) as { content: string }).content : item.content;
        contents.push(content); sourceRevisions.push(item.revisionId);
      }
    }
    const scope = scopeOf(ownerId), logicalKey = prefix(subject) + hash(book.id);
    const payload = Payload.parse({ version: 1, bookId: book.id, title: book.title,
      impression: fadeSoulExperience(contents), sourceRevisions: sourceRevisions.sort() });
    const current = (await this.memory.snapshot(scope, [logicalKey])).memories[0], content = JSON.stringify(payload);
    if (current?.content === content) return;
    const command = `${logicalKey}:${hash(content)}:${current?.revisionId ?? "new"}`;
    const source = await this.memory.recordSource(scope, { commandKey: `${command}:source`, sourceRef: command,
      contentRef: logicalKey, contentHash: hash(content) });
    const audit = { actorId: ownerId, reason: "解除小说绑定，保留不可还原细节的前世印象", policyVersion: "soul-past-life-v1" };
    const candidate = await this.memory.propose(scope, { commandKey: `${command}:proposal`, logicalKey, kind: "summary", content,
      expectedRevision: current?.revisionId ?? null, evidence: [{ type: "source", sourceRef: source.sourceRef,
        revisionId: source.revisionId, contentHash: source.contentHash! }], audit });
    const accepted = await this.memory.accept(scope, { commandKey: `${command}:accept`, revisionId: candidate.revisionId, audit });
    if (accepted.status !== "accepted") throw new Error("SOUL_PAST_LIFE_REVISION_CONFLICT");
  }

  async read(ownerId: string, subject: SoulSubjectRef, boundBookIds: readonly string[]): Promise<SoulPastLife[]> {
    const scope = scopeOf(ownerId), sources = await this.memory.listSources(scope, undefined, prefix(subject));
    const keys = [...new Set(sources.filter(source => !source.deleted)
      .map(source => source.contentRef).filter((key): key is string => !!key && key.startsWith(prefix(subject))))];
    const snapshot = await this.memory.snapshot(scope, keys);
    return snapshot.memories.map(item => ({ ...Payload.parse(JSON.parse(item.content)), revisionId: item.revisionId }))
      .filter(item => !boundBookIds.includes(item.bookId));
  }
}
