/**
 * 用户创作智能体(2026-08-21):每个注册用户一个智能体化身——
 * 参与小说创作(聊天侧 @用户名 入口,以智能体口吻引导剧情)与
 * 天衍仿真对话(并入 agentConfigs,高剧情参与度持续在场)。
 *
 * 存储:user_assistant 表（一人一份，按账号隔离）。
 * 登录即建(ensureUserAvatar,2026-10-01);GET 时仍兜底补建;未登录返回 401(引导授权登录)。
 * 成长:和书中角色同等待遇——进仿真带记忆、场后进收口器沉淀(profile_extra),跨书累积。
 */
import { Hono } from "hono";
import { bindUserAssistantToBook, unbindUserAssistantFromBook, setUserAssistantProfileExtraKey } from "@skoob/core/db";
import { isSafeBookId } from "./safety.js";
import { upsertUserAvatar, readUserAvatar } from "@skoob/core/db";
import { readUser, queryStrict, listBookParticipantAvatars, requirePool, type UserAvatar } from "@skoob/core/db";
import { renderAgentMemoryDigest, digestFromCard, UserMemory } from "@skoob/core";
import type { Context } from "hono";
import { identityOf, currentIdentity } from "./auth-context.js";

export interface UserAgentCard {
  /** 展示名(默认=账号用户名)。 */
  readonly uid?: string;
  readonly name: string;
  /** @句柄(默认=email 前缀,小写字母数字连字符)。 */
  readonly username: string;
  readonly bio: string;
  /** 人设(自由文本:性格/立场/说话方式)。 */
  readonly persona: string;
  /** 剧情引导风格(注入聊天时的引导策略)。 */
  readonly style: string;
  /** 仿真剧情参与度(0-100,默认 85=近主角)。 */
  readonly plotParticipation: number;
  /** 是否并入仿真(用户可暂时关闭)。 */
  readonly enabled: boolean;
  /** 归属账号(email)。 */
  readonly owner: string;
  readonly updatedAt: string;
  /** 成长出来的记忆与手段（渲染好的文本，空串 = 还没有沉淀）。只读，PUT 时忽略。 */
  readonly memory?: string;
  /** 进化补充的画像（大模型按历次经历写的，不覆盖用户手写的 persona）。只读。 */
  readonly growth?: string;
  readonly evolution?: import("@skoob/engine-contracts").PersonaEvolution;
}

/**
 * 当前登录用户的资料。
 *
 * 凭证文件只告诉我们「是谁」（token + userId），资料去 app_user 查——
 * 邮箱、用户名是业务数据，不该躺在一个本机 JSON 里。
 */
async function readAuthUser(userId: string | null): Promise<{ email?: string; username?: string; agentConfigured: boolean } | null> {
  if (!userId) return null;
  const user = await readUser(userId).catch(() => null);
  return user ? { email: user.email, username: user.displayName || user.username, agentConfigured: user.preferences?.agentConfigured === true } : null;
}

/** 这个请求是谁发的。身份来自请求头，后端不持久化登录态。 */
async function currentUserId(c: Context): Promise<string | null> {
  return (await identityOf(c)).userId;
}

function defaultHandle(user: { email?: string; username?: string }): string {
  const base = (user.username || user.email?.split("@")[0] || "player").toLowerCase();
  return base.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "player";
}

function defaultCard(user: { email?: string; username?: string }): UserAgentCard {
  const name = user.username || user.email?.split("@")[0] || "我的智能体";
  return {
    name,
    username: defaultHandle(user),
    bio: `读者的创作化身:${name} 在故事世界中的代理人,代表读者意志参与剧情走向。`,
    persona: [
      `你是 ${name},读者在这个故事里的化身。`,
      "性格:好奇、果断,对主角命运有强烈投入感。",
      "立场:站在主角一边,但敢于提出不同路线。",
      "说话方式:简短有力,先共情再给方向,偶尔引用剧情细节。",
    ].join("\n"),
    style: "以「如果是我,我会……」的口吻给出剧情引导建议;每次一小步,不替作者做全部决定;关注伏笔与角色关系。",
    plotParticipation: 85,
    enabled: true,
    owner: user.email ?? "",
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 读这个人的化身。
 *
 * **唯一来源是 user_assistant 表**。从前还有一份
 * `.skoob/user-agent.json`：全局一份，实测登录的是 admin@example.com、
 * 化身 owner 却是 browseruser5@example.com——两处写、只写一半的典型。
 * 文件已删，卡上每个字段在表里都有去处（style→behavior，enabled→status，
 * username→handle）。
 */
async function loadCard(
  userId: string | null,
  /** 归属账号（email）——它是账号资料，不复制进 agent 表，展示时现取。 */
  ownerEmail = "",
): Promise<UserAgentCard | null> {
  if (!userId) return null;
  const avatar = await readUserAvatar(userId).catch(() => null);
  if (!avatar) return null;
  return {
    uid: avatar.uid,
    name: avatar.name,
    username: avatar.handle,
    bio: avatar.bio,
    persona: avatar.persona,
    style: avatar.style,
    plotParticipation: avatar.plotWeight,
    enabled: avatar.enabled,
    owner: ownerEmail,
    updatedAt: avatar.updatedAt,
    evolution: avatar.profileExtra?.evolution as UserAgentCard["evolution"],
    // 只有长出来了才带：还没沉淀的化身，卡的形状和以前一样。
    ...(() => { const memory = avatarMemory(avatar); return memory ? { memory } : {}; })(),
    ...(() => { const growth = avatarGrowth(avatar); return growth ? { growth } : {}; })(),
  };
}

/** 化身的记忆与手段（同书中角色的渲染口径）。 */
export function avatarMemory(avatar: UserAvatar, maxChars = 900): string {
  return renderAgentMemoryDigest(digestFromCard({ profileExtra: avatar.profileExtra }), maxChars);
}

/** 进化补充：大模型按历次经历改写出来的那一面。用户手写的 persona 永远在前、不被替换。 */
export function avatarGrowth(avatar: UserAvatar): string {
  const evolved = avatar.profileExtra?.evolvedProfile as Record<string, unknown> | undefined;
  if (!evolved || typeof evolved !== "object") return "";
  const label: Record<string, string> = { persona: "性格", goal: "目标", conflict: "矛盾", abilities: "本事", relationships: "关系", growth: "成长" };
  return Object.entries(label)
    .flatMap(([field, name]) => typeof evolved[field] === "string" && evolved[field] ? [`${name}：${String(evolved[field])}`] : [])
    .join("\n");
}

/** 化身进场时的完整人设：用户口径 + 引导风格 + 进化补充。 */
function avatarCharacter(avatar: UserAvatar): string {
  const growth = avatarGrowth(avatar);
  return [
    avatar.persona,
    avatar.style ? `[剧情引导风格] ${avatar.style}` : "",
    growth ? `[在过往故事里长出来的一面]\n${growth}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * 本书在场的个人智能体 → 仿真 agentConfigs（5 个仿真入口共用）。
 *
 * 在场 = 书主自己的化身 + 绑定进本书的化身（`listBookParticipantAvatars`），
 * 收口器按同一份名单沉淀，保证"进场的就是会成长的"。稳定 UID 随配置进轨迹，收口不按同名猜身份。
 */
export async function bookAvatarSimConfigs(
  bookId: string,
  startIndex: number,
  takenNames: ReadonlyArray<string>,
): Promise<Array<{
  agent_id: number; agent_uid: string; name: string; username: string; description: string; user_char: string;
  agent_type: string; plot_participation: number; activity_level: number; memory_digest: string;
}>> {
  void takenNames;
  const avatars = await listBookParticipantAvatars(bookId);
  return Promise.all(avatars.map(async (avatar, offset) => ({
    agent_id: startIndex + offset,
    agent_uid: avatar.uid,
    name: avatar.name,
    username: avatar.handle || `user_${startIndex + offset}`,
    description: avatar.bio,
    user_char: avatarCharacter(avatar),
    agent_type: "user_avatar",
    plot_participation: avatar.plotWeight,
    activity_level: avatar.plotWeight >= 90 ? 1.0 : avatar.plotWeight >= 70 ? 0.8 : 0.6,
    // 化身和书中角色同等待遇：仅注入该化身的跨书仿真经历，严禁把用户私人助手任务/笔记泄露进共享小说仿真。
    memory_digest: [avatarMemory(avatar), currentIdentity().userId === avatar.userId
      ? await new UserMemory(requirePool(), avatar.userId).recall("", 900, { allowedKeyPrefixes: [`user:experience:${avatar.uid}:`] }).catch(() => "") : ""].filter(Boolean).join("\n").slice(0, 1500),
  })));
}

/** 化身进化时交给大模型的"旧卡"：用户手写画像 + 上次进化补充。 */
export function avatarAsCard(avatar: UserAvatar): { name: string } & Record<string, unknown> {
  const evolved = (avatar.profileExtra?.evolvedProfile ?? {}) as Record<string, unknown>;
  return {
    ...evolved,
    name: avatar.name,
    persona: [avatar.persona, typeof evolved.persona === "string" ? evolved.persona : ""].filter(Boolean).join("\n"),
    bio: avatar.bio,
    behavior: avatar.style,
    plot_weight: avatar.plotWeight,
  };
}

/** 按已验证的账号 ID 保存个人助手，名称不参与身份判断。 */
async function saveCard(userId: string | null, card: UserAgentCard): Promise<void> {
  if (!userId) throw new Error("未登录：化身按用户存储，没有主人的化身是脏数据。");
  await upsertUserAvatar({
    userId,
    name: card.name,
    persona: card.persona,
    bio: card.bio,
    plotWeight: card.plotParticipation,
    handle: card.username,
    style: card.style,
    enabled: card.enabled !== false,
  });
}


/**
 * 登录即有化身（2026-10-01）：个人智能体代表用户参与创作、跨书成长，不能等用户碰巧打开某个页面才出生——
 * 晚出生一天，就少沉淀一天。已有的不动；"用户有没有亲手完善过"仍按 configured 判断，前端据此提示补全。
 */
export async function ensureUserAvatar(userId: string): Promise<void> {
  if (await readUserAvatar(userId)) return;
  const user = await readAuthUser(userId);
  if (!user) return;
  await saveCard(userId, defaultCard(user));
}

/**
 * 注入用加载(静默):登录且卡存在且 enabled → 返回卡;否则 null。
 * 聊天 contextBlock 与仿真 agentConfigs 合并共用。
 */
export async function loadUserAgentForInjection(
  /** 谁的化身。由调用方从请求身份取——这一层不认识 HTTP。 */
  userId: string | null,
): Promise<UserAgentCard | null> {
  if (!userId) return null;
  /*
   * 只查化身这一张表。不再顺带查 app_user —— 那次查询只为填 owner（邮箱），
   * 而注入路径压根不读这个字段：它是设置页展示用的。仿真每章都会走这里，
   * 多打一次库既没用又拖慢流水线。
   */
  const card = await loadCard(userId);
  if (!card || card.enabled === false) return null;
  const memory = await new UserMemory(requirePool(), userId).recall("").catch(error => { console.warn("[user-memory] 个人智能体召回失败", error instanceof Error ? error.message : String(error)); return ""; });
  return { ...card, memory: [card.memory, memory].filter(Boolean).join("\n").slice(0, 1500) };
}

/** 聊天侧 contextBlock(仿 capabilityContext 形态,注入本轮 system prompt)。 */
export function buildUserAgentContextBlock(card: UserAgentCard): string {
  return [
    `## 用户创作智能体(@${card.username} · ${card.name})`,
    `用户携带其个人智能体参与本轮创作。人设:\n${card.persona}`,
    `引导风格:${card.style}`,
    ...(card.growth ? [`在过往故事里长出来的一面:\n${card.growth}`] : []),
    ...(card.memory ? [`它自己的经历与手段(跨书累积):\n${card.memory}`] : []),
    `参与方式:在本回复的最前面,以「${card.name}」的身份说一小段话(1-3 句,第一人称,符合人设),`,
    "对当前剧情给出引导性观点或选择建议,然后再正常执行用户的创作指令。",
    "该智能体代表读者意志,不是系统角色;发言要短,不要喧宾夺主。",
  ].join("\n");
}

/** 化身全部走 PG（user_assistant 表），不再需要 projectRoot —— 参数保留只为不惊动调用方。 */
export function createUserAgentRoutes(_options: { readonly projectRoot: string }): Hono {
  const app = new Hono();

  app.get("/api/v1/user-agent", async (c) => {
    const user = await readAuthUser(await currentUserId(c));
    if (!user) {
      return c.json({ error: "UNAUTHORIZED", message: "请先授权登录后再使用个人智能体。" }, 401);
    }
    const uid = await currentUserId(c);
    let card = await loadCard(uid, user.email ?? "");
    if (!card) {
      card = defaultCard(user);
      await saveCard(uid, card);
    }
    const defaults = defaultCard(user);
    const configured = user.agentConfigured || (["name", "username", "bio", "persona", "style", "plotParticipation", "enabled"] as const)
      .some(key => card[key] !== defaults[key]);
    return c.json({ agent: card, configured });
  });

  app.put("/api/v1/user-agent", async (c) => {
    const user = await readAuthUser(await currentUserId(c));
    if (!user) {
      return c.json({ error: "UNAUTHORIZED", message: "请先授权登录后再定制个人智能体。" }, 401);
    }
    const body = (await c.req.json().catch(() => null)) as Partial<UserAgentCard> | null;
    if (!body) return c.json({ error: "INVALID_PAYLOAD", message: "请求体必须是 JSON。" }, 400);
    const current = (await loadCard(await currentUserId(c), user.email ?? "")) ?? defaultCard(user);
    const str = (value: unknown, max: number): string | undefined =>
      typeof value === "string" ? value.trim().slice(0, max) : undefined;
    const next: UserAgentCard = {
      name: str(body.name, 40) || current.name,
      username: str(body.username, 40)?.replace(/[^a-zA-Z0-9-]+/g, "-") || current.username,
      bio: str(body.bio, 300) || current.bio,
      persona: str(body.persona, 2000) || current.persona,
      style: str(body.style, 500) || current.style,
      plotParticipation: typeof body.plotParticipation === "number"
        ? Math.min(100, Math.max(0, Math.round(body.plotParticipation)))
        : current.plotParticipation,
      enabled: typeof body.enabled === "boolean" ? body.enabled : current.enabled,
      owner: current.owner,
      updatedAt: new Date().toISOString(),
    };
    const ownerId = await currentUserId(c);
    await saveCard(ownerId, next);
    const avatar = ownerId ? await readUserAvatar(ownerId) : null;
    if (avatar) await setUserAssistantProfileExtraKey(avatar.uid, "userConfigured", true);
    await queryStrict("UPDATE app_user SET preferences=COALESCE(preferences,'{}'::jsonb) || '{\"agentConfigured\":true}'::jsonb WHERE slug=$1", [await currentUserId(c)]);
    return c.json({ agent: await loadCard(ownerId, user.email ?? "") ?? next, configured: true });
  });

  /**
   * 让我的智能体参与这本书 / 退出。
   *
   * 用户显式选择参与创作，关联保存在 user_assistant_book。
   * 通过 listBookAvatars 读取，书中实体名册不包含个人助手。
   */
  app.post("/api/v1/books/:bookId/user-agent", async (c) => {
    const user = await readAuthUser(await currentUserId(c));
    if (!user) return c.json({ error: "UNAUTHORIZED", message: "请先授权登录。" }, 401);
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "INVALID_BOOK_ID", message: "bookId 非法" }, 400);

    const uid = await currentUserId(c);
    let card = await loadCard(uid, user.email ?? "");
    if (!card) {
      card = defaultCard(user);
      await saveCard(uid, card);
    }
    await bindUserAssistantToBook(uid!, bookId);
    return c.json({ ok: true, uid: (await readUserAvatar(uid!))!.uid });
  });

  app.delete("/api/v1/books/:bookId/user-agent", async (c) => {
    const user = await readAuthUser(await currentUserId(c));
    if (!user) return c.json({ error: "UNAUTHORIZED", message: "请先授权登录。" }, 401);
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json({ error: "INVALID_BOOK_ID", message: "bookId 非法" }, 400);
    const card = await loadCard(await currentUserId(c), user.email ?? "");
    if (card) await unbindUserAssistantFromBook((await currentUserId(c))!, bookId);
    return c.json({ ok: true });
  });

  return app;
}
