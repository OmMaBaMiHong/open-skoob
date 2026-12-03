/**
 * 仿真剧场 · 角色画像读取。
 *
 * 用户在自建群里说话时要让角色**以本人身份**回，就得拿到画像。
 *
 * 真相源是 **PG 名册**（`agent` 表）。原来读 `agent_cards.json`，那条路已经
 * 删干净了——收益不只是少一处存储：用户自己的智能体、从别的书复用来的角色，
 * 都能通过 `agent_book` 出现在这本书的名册里，而 JSON 文件里永远只有天衍为
 * 这本书生成的那批。
 *
 * 读不到时**不回落到文件**：那会让「名册没同步」看起来像「这本书没角色」。
 */
import { bookOwnerId, listBookCast, listAgents, listBookParticipantAvatars, requirePool } from "@skoob/core/db";
import { digestFromCard, renderAgentMemoryDigest, readAgentExperience } from "@skoob/core";

/** 一张角色卡。缺字段是常态——画像是逐步生成的。 */
export interface CastMember {
  readonly uid?: string;
  readonly name: string;
  readonly type: string;
  readonly plotWeight: number;
  readonly persona: string;
  readonly bio: string;
  readonly appearance: string;
  readonly goal: string;
  readonly conflict: string;
  readonly abilities: string;
  readonly relationships: string;
  readonly growth: string;
  readonly flowTags: ReadonlyArray<string>;
  /** 历次推演沉淀的来历与手段（渲染好的文字；没跑过仿真的角色为空）。 */
  readonly memory?: string;
  /** 个人智能体（用户化身）：代表用户本人在场，不是书里的角色。 */
  readonly avatar?: boolean;
}

/**
 * 读本书全部角色卡 —— 从 PG 名册。
 *
 * 先按 `agent_book` 绑定查（含跨书复用与用户化身），空了再按 `origin=book:<id>`
 * 兜一次（导入前建的书可能还没写绑定）。两次都空就是真的没有画像。
 */
export async function loadCast(root: string, bookId: string): Promise<ReadonlyArray<CastMember>> {
  void root;   // 不再读文件；保留形参，调用方不用改
  try {
    const bound = await listBookCast(bookId);
    const records = bound.length > 0 ? bound : await listAgents({ origin: `book:${bookId}`, limit: 500 });
    /*
     * 本书在场的个人智能体（书主化身 + 绑定进来的化身）也能被拉进群、按人设回话——
     * 和书中角色同等待遇（2026-10-01）。同名也保留：新成员引用采用 UID，旧名称只在唯一时解析。
     */
    const rawAvatars = await listBookParticipantAvatars(bookId).catch(() => []);
    const ownerId = records.length ? await bookOwnerId(bookId).catch(() => null) : null;
    const readTheaterOverlay = async (uid: string): Promise<string> => {
      if (!ownerId) return "";
      try {
        const res = await readAgentExperience(requirePool(), {
          ownerId,
          taskId: "theater-recall",
          agentUid: uid,
          namespace: "agent",
          memoryScope: { ownerId, domain: "book", domainId: bookId, branchKey: "theater" },
        }, "", 400);
        return res.recall.trim() ? `【本群剧场近期记忆（不改写原著正史）】\n${res.recall.trim()}` : "";
      } catch {
        return "";
      }
    };
    const [castMembers, avatarMembers] = await Promise.all([
      Promise.all(records.map(async (a): Promise<CastMember> => {
        const canonMemory = renderAgentMemoryDigest(digestFromCard(a), 700);
        const theaterMemory = await readTheaterOverlay(a.uid);
        return {
          uid: a.uid,
          name: a.name,
          type: a.agentType,
          plotWeight: a.plotWeight,
          persona: a.persona,
          bio: a.bio,
          appearance: a.appearance,
          goal: a.goal,
          conflict: a.conflict,
          abilities: a.abilities,
          relationships: a.relationships,
          growth: a.growth,
          flowTags: a.flowTags,
          memory: [canonMemory, theaterMemory].filter(Boolean).join("\n\n"),
        };
      })),
      rawAvatars.map((avatar): CastMember => {
        return {
          uid: avatar.uid,
          name: avatar.name,
          type: "user_avatar",
          plotWeight: avatar.plotWeight,
          persona: [avatar.persona, avatar.style ? `引导风格：${avatar.style}` : ""].filter(Boolean).join("\n"),
          bio: avatar.bio,
          appearance: "", goal: "", conflict: "", abilities: "", relationships: "",
          growth: "",
          flowTags: [],
          // Only the avatar’s shared profile enters a book chat. Its experiences belong to its owner.
          avatar: true,
        };
      }),
    ]);
    return [...castMembers, ...avatarMembers];
  } catch (error) {
    console.warn(`[theater] 读名册失败：${(error as Error).message}`);
    return [];
  }
}

export function pickCast(
  cast: ReadonlyArray<CastMember>,
  names: ReadonlyArray<string>,
): ReadonlyArray<CastMember> {
  const short = (n: string) => (n.split(/[:：]/)[0] ?? n).trim();
  const byName = new Map<string, CastMember>();
  for (const c of cast) {
    if (c.uid) byName.set(c.uid, c);
    if (cast.filter(other => other.name === c.name).length === 1) {
      byName.set(c.name, c);
      if (cast.filter(other => short(other.name) === short(c.name)).length === 1) byName.set(short(c.name), c);
    }
  }
  const out: CastMember[] = [];
  for (const n of names) {
    const hit = byName.get(n) ?? byName.get(short(n));
    if (!hit && cast.some(member => member.name === n || short(member.name) === short(n))) continue;
    // 画像还没生成的角色也要能上场——用名字兜一张空卡，不把人从群里踢掉。
    out.push(hit ?? {
      name: n, type: "", plotWeight: 50, persona: "", bio: "", appearance: "",
      goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [],
    });
  }
  return out;
}
