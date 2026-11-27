import { assessPersonaEvolution } from "@skoob/engine-contracts";
/**
 * 用户：身份从 sub2api 同步，业务形态我们自己管。
 *
 * 替代 `.skoob/client-auth.json` + `.skoob/user-agent.json` 那套**单用户
 * 假设写死在文件里**的做法——各一份，换个人登录就串了（实测：登录的是
 * admin@example.com，化身的 owner 却是 browseruser5@example.com）。
 *
 * ── 边界：谁拥有什么 ──
 *
 * sub2api 拥有：账号、密码、余额、充值、支付、并发配额。
 *   **我们不复制这些**——余额抄一份就会漂，而钱的事漂了是事故。要用就实时问它。
 *
 * 我们拥有：这个人在焚决里的业务形态——读者化身、偏好、创作了哪些书、
 *   参与了哪些剧场。这些 sub2api 不认识，也不该让它认识。
 *
 * 中间地带是会员状态：真相在 sub2api，但每次门禁都去问它太贵（一次创作流程
 * 能打十几发）。所以存一份**带时效**的镜像，只用于判定；过期就当非会员——
 * 宁可让人多点一次刷新，也不要让过期会员一直用下去。
 */
import { requirePool, queryStrict } from "./pool.js";
import { bookOwnerId } from "./book-store.js";

export interface AppUser {
  readonly id: string;
  readonly email: string;
  readonly username: string;
  readonly role: string;
  readonly isMember: boolean;
  readonly memberPlan: string | null;
  readonly memberExpiresAt: string | null;
  readonly memberSyncedAt: string | null;
  readonly displayName: string;
  /** 账号头像。个人助手的设置保存在独立 user_assistant 表。 */
  readonly avatarUrl: string;
  readonly bio: string;
  /** 平台侧状态，与 sub2api 的账号状态分开。 */
  readonly status: string;
  readonly authSource: string;
  readonly preferences: Readonly<Record<string, unknown>>;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

interface Raw {
  id: string; email: string; username: string; role: string;
  is_member: boolean; member_plan: string | null;
  member_expires_at: Date | null; member_synced_at: Date | null;
  display_name: string; avatar_url: string; bio: string;
  status: string; auth_source: string; preferences: Record<string, unknown>;
  first_seen_at: Date; last_seen_at: Date;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toUser(r: Raw): AppUser {
  return {
    id: r.id, email: r.email, username: r.username, role: r.role,
    isMember: r.is_member, memberPlan: r.member_plan,
    memberExpiresAt: iso(r.member_expires_at), memberSyncedAt: iso(r.member_synced_at),
    displayName: r.display_name, avatarUrl: r.avatar_url, bio: r.bio,
    status: r.status, authSource: r.auth_source, preferences: r.preferences,
    firstSeenAt: r.first_seen_at.toISOString(), lastSeenAt: r.last_seen_at.toISOString(),
  };
}

/** sub2api 登录态里的用户部分 —— 我们只取需要的字段，不整份抄。 */
export interface Sub2apiIdentity {
  readonly id: string | number;
  readonly email?: string;
  readonly username?: string;
  readonly role?: string;
  /** sub2api 有账号头像就带过来。 */
  readonly avatarUrl?: string;
  /** password / oauth / api-key —— 排查登录问题要用。 */
  readonly authSource?: string;
}

export interface Sub2apiMembership {
  readonly isMember: boolean;
  readonly plan?: string | null;
  readonly expiresAt?: string | null;
}

/**
 * 登录/刷新时同步一次。
 *
 * **只覆盖 sub2api 是权威的那些字段**：身份与会员。displayName / preferences
 * 是我们自己的，同步时不能动——否则用户在焚决里改的昵称会被下一次登录冲掉。
 */
export async function syncUserFromSub2api(
  identity: Sub2apiIdentity,
  membership?: Sub2apiMembership,
): Promise<AppUser> {
  const id = String(identity.id);
  if (!id.trim()) throw new Error("sub2api 用户缺少 id，无法同步。");
  const rows = await queryStrict<Raw>(
    `INSERT INTO app_user (
       slug, email, username, role,
       is_member, member_plan, member_expires_at, member_synced_at,
       avatar_url, auth_source, last_seen_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8 THEN now() ELSE NULL END, $9, $10, now())
     ON CONFLICT (slug) DO UPDATE SET
       email = CASE WHEN $11 THEN EXCLUDED.email ELSE app_user.email END,
       username = CASE WHEN $12 THEN EXCLUDED.username ELSE app_user.username END,
       role = CASE WHEN $13 THEN EXCLUDED.role ELSE app_user.role END,
       -- 会员镜像只在**这次带了会员信息**时更新：没带就保留上一次的，
       -- 别把「这次没查」写成「不是会员」。
       is_member = CASE WHEN $8 THEN EXCLUDED.is_member ELSE app_user.is_member END,
       member_plan = CASE WHEN $8 THEN EXCLUDED.member_plan ELSE app_user.member_plan END,
       member_expires_at = CASE WHEN $8 THEN EXCLUDED.member_expires_at ELSE app_user.member_expires_at END,
       member_synced_at = CASE WHEN $8 THEN now() ELSE app_user.member_synced_at END,
       -- 头像/来源只在这次带了值时覆盖：sub2api 没返回就保留已有的，
       -- 别把「这次没带」写成「用户没有头像」。
       avatar_url = CASE WHEN EXCLUDED.avatar_url <> '' THEN EXCLUDED.avatar_url ELSE app_user.avatar_url END,
       auth_source = CASE WHEN EXCLUDED.auth_source <> '' THEN EXCLUDED.auth_source ELSE app_user.auth_source END,
       last_seen_at = now(),
       updated_at = now()
     RETURNING *`,
    [
      id,
      identity.email ?? "",
      identity.username ?? "",
      identity.role ?? "user",
      membership?.isMember ?? false,
      membership?.plan ?? null,
      membership?.expiresAt ?? null,
      membership !== undefined,
      identity.avatarUrl ?? "",
      identity.authSource ?? "",
      identity.email !== undefined,
      identity.username !== undefined,
      identity.role !== undefined,
    ],
  );
  return toUser(rows[0]!);
}

export async function readUser(userId: string): Promise<AppUser | null> {
  const rows = await queryStrict<Raw>(`SELECT *, slug AS id FROM app_user WHERE slug = $1`, [userId]);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function listUsers(limit = 200): Promise<ReadonlyArray<AppUser>> {
  const rows = await queryStrict<Raw>(
    `SELECT *, slug AS id FROM app_user ORDER BY last_seen_at DESC LIMIT $1`, [limit],
  );
  return rows.map(toUser);
}

/** 用户在焚决里自己改的东西。sub2api 同步不会碰它们。 */
export async function updateUserProfile(
  userId: string,
  patch: {
    readonly displayName?: string;
    readonly avatarUrl?: string;
    readonly bio?: string;
    readonly preferences?: Record<string, unknown>;
  },
): Promise<AppUser | null> {
  const rows = await queryStrict<Raw>(
    `UPDATE app_user SET
       display_name = COALESCE($2, display_name),
       avatar_url   = COALESCE($3, avatar_url),
       bio          = COALESCE($4, bio),
       preferences  = COALESCE($5::jsonb, preferences),
       updated_at   = now()
     WHERE slug = $1
     RETURNING *, slug AS id`,
    [
      userId,
      patch.displayName ?? null,
      patch.avatarUrl ?? null,
      patch.bio ?? null,
      patch.preferences ? JSON.stringify(patch.preferences) : null,
    ],
  );
  return rows[0] ? toUser(rows[0]) : null;
}

/**
 * 会员判定（读镜像，不打 sub2api）。
 *
 * 两条都要过：标了会员、且没到期。镜像太旧时返回 stale=true，
 * 调用方据此决定要不要去 sub2api 刷一次——**判定本身仍按镜像走**，
 * 否则每次门禁都变成一次网络调用。
 */
export function evaluateMembership(
  user: AppUser | null,
  now: Date = new Date(),
  staleAfterMs = 10 * 60 * 1000,
): { readonly isMember: boolean; readonly stale: boolean } {
  if (!user) return { isMember: false, stale: true };
  const expired = user.memberExpiresAt !== null
    && new Date(user.memberExpiresAt).getTime() < now.getTime();
  const syncedAt = user.memberSyncedAt ? new Date(user.memberSyncedAt).getTime() : 0;
  return {
    isMember: user.isMember && !expired,
    stale: now.getTime() - syncedAt > staleAfterMs,
  };
}

/* ── 读者化身 ────────────────────────────────────────────────────── */

/** 旧版迁移标记；个人助手现存 user_assistant，由账号管理。 */
export const USER_AVATAR_ORIGIN = "user-avatar";

export interface UserAvatarInput {
  readonly userId: string;
  readonly name: string;
  readonly bio?: string;
  readonly persona?: string;
  readonly plotWeight?: number;
  /** @句柄。剧场里 @ 到的就是它。 */
  readonly handle?: string;
  /** 剧情引导风格 —— 落在 agent.behavior，它本来就是"这个智能体怎么行动"。 */
  readonly style?: string;
  /** 关掉的化身不并入仿真。用 agent.status 表达：active / archived。 */
  readonly enabled?: boolean;
}

/** 按账号维护独立个人助手，改名保留 UID、数字 ID 和参与书籍的选择。 */
export async function upsertUserAvatar(input: UserAvatarInput): Promise<{ readonly uid: string }> {
  if (!input.userId.trim()) throw new Error("化身必须有主人（userId）。");
  const name = input.name.trim();
  if (!name) throw new Error("化身必须有名字。");
  const rows = await queryStrict<{ uid: string }>(
    `INSERT INTO user_assistant (
       uid, owner_user_id, name, plot_weight,
       persona, bio, status, handle, behavior
     ) VALUES (
       encode(sha256(('user-avatar:' || $1)::bytea), 'hex'),
       $1, $2, $3, $4, $5, $6, $7, $8
     )
     ON CONFLICT (owner_user_id) DO UPDATE SET
       name = EXCLUDED.name,
       persona = EXCLUDED.persona,
       bio = EXCLUDED.bio,
       plot_weight = EXCLUDED.plot_weight,
       status = EXCLUDED.status,
       handle = EXCLUDED.handle,
       behavior = EXCLUDED.behavior,
       updated_at = now()
     RETURNING uid`,
    [
      input.userId, name,
      input.plotWeight ?? 60,
      input.persona ?? "",
      input.bio ?? "",
      input.enabled === false ? "archived" : "active",
      input.handle ?? "",
      input.style ?? "",
    ],
  );
  return { uid: rows[0]!.uid };
}

export interface UserAvatar {
  readonly uid: string;
  readonly userId: string;
  readonly name: string;
  readonly persona: string;
  readonly bio: string;
  readonly plotWeight: number;
  readonly handle: string;
  readonly style: string;
  readonly enabled: boolean;
  readonly updatedAt: string;
  /**
   * 成长沉淀（126）：`memoryDigest`（与书中角色同结构，含 evolvedSkills）、
   * `evolvedProfile`（进化补充的画像，不覆盖用户手写的 persona/bio）。跨书累积。
   */
  readonly profileExtra: Readonly<Record<string, unknown>>;
}

interface RawAvatar {
  uid: string; owner_user_id: string; name: string;
  persona: string; bio: string; plot_weight: number;
  handle: string; behavior: string; status: string; updated_at: string;
  profile_extra: Record<string, unknown> | null;
}

const AVATAR_COLUMNS = "uid, owner_user_id, name, persona, bio, plot_weight, handle, behavior, status, profile_extra,"
  + " to_char(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF') AS updated_at";

function toAvatar(r: RawAvatar): UserAvatar {
  return {
    uid: r.uid, userId: r.owner_user_id, name: r.name,
    persona: r.persona, bio: r.bio, plotWeight: r.plot_weight,
    handle: r.handle ?? "", style: r.behavior ?? "",
    enabled: r.status !== "archived",
    updatedAt: r.updated_at,
    profileExtra: { ...(r.profile_extra ?? {}), evolution: assessPersonaEvolution({
      ...(r.profile_extra?.evolvedProfile as Record<string, unknown> ?? {}), name: r.name, persona: r.persona, bio: r.bio, behavior: r.behavior, skillAssetIds: r.profile_extra?.skillAssetIds,
    }, { kind: "user",
      assessment: r.profile_extra?.capabilityAssessment }) },
  };
}

export async function readUserAvatar(userId: string): Promise<UserAvatar | null> {
  const rows = await queryStrict<RawAvatar>(
    `SELECT ${AVATAR_COLUMNS} FROM user_assistant WHERE owner_user_id = $1`,
    [userId],
  );
  return rows[0] ? toAvatar(rows[0]) : null;
}

/** 多用户围观要的：这本书里在场的**真人**化身。 */
export async function listBookAvatars(bookId: string): Promise<ReadonlyArray<UserAvatar>> {
  // 全库禁 JOIN（用户裁决 2026-09-09）：关联表与卡表各查各的，按 ID 内存拼装。
  const bindings = await queryStrict<{ assistant_id: string }>(
    `SELECT assistant_id FROM user_assistant_book WHERE book_id = $1`,
    [bookId],
  );
  if (bindings.length === 0) return [];
  const rows = await queryStrict<RawAvatar>(
    `SELECT a.uid, a.owner_user_id, a.name, a.persona, a.bio, a.plot_weight,
            a.handle, a.behavior, a.status, a.profile_extra,
            to_char(a.updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at
     FROM user_assistant a
     WHERE a.id = ANY($1::bigint[])
       -- 关掉的化身不参与围观：它就是"我暂时不在场"的意思。
       AND a.status <> 'archived'
     ORDER BY a.name`,
    [bindings.map((row) => row.assistant_id)],
  );
  return rows.map(toAvatar);
}

/**
 * 这本书里**在场**的个人智能体：书主自己的化身（默认参与自己的书）+ 绑定进来的化身。
 * 关掉的（archived）不在场。仿真注入与仿真收口都按这一份名单，保证"进场的就是会沉淀的"。
 */
export async function listBookParticipantAvatars(bookId: string): Promise<ReadonlyArray<UserAvatar>> {
  const [owner, bound] = await Promise.all([bookOwnerId(bookId), listBookAvatars(bookId)]);
  const own = owner ? await readUserAvatar(owner) : null;
  const all = own && own.enabled ? [own, ...bound] : [...bound];
  return [...new Map(all.map((avatar) => [avatar.uid, avatar])).values()];
}

/** 写化身成长沉淀的一个键（同 `setAgentProfileExtraKey`，作用在 user_assistant）。 */
export async function setUserAssistantProfileExtraKey(uid: string, key: string, value: unknown): Promise<void> {
  await queryStrict(
    `UPDATE user_assistant SET profile_extra = jsonb_set(COALESCE(profile_extra, '{}'::jsonb), ARRAY[$2::text], $3::jsonb, true),
            updated_at = now()
      WHERE uid = $1`,
    [uid, key, JSON.stringify(value)],
  );
}

/** 用户主动选择助手参与创作；不会写入书中实体名册。 */
export async function bindUserAssistantToBook(userId: string, bookId: string): Promise<void> {
  await queryStrict(`INSERT INTO user_assistant_book(assistant_id,book_id)
    SELECT id,$2 FROM user_assistant WHERE owner_user_id=$1
    ON CONFLICT(assistant_id,book_id) DO NOTHING`, [userId,bookId]);
}
export async function unbindUserAssistantFromBook(userId: string, bookId: string): Promise<void> {
  await queryStrict(`DELETE FROM user_assistant_book WHERE book_id=$2
    AND assistant_id=(SELECT id FROM user_assistant WHERE owner_user_id=$1)`, [userId,bookId]);
}

/** 跨书结算只锁账号画像的读改写；回调不得调用模型或网络。 */
export async function updateUserAssistantProfileExtra(uid: string, update: (profile: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>> {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    const row = (await db.query("SELECT id,profile_extra FROM user_assistant WHERE uid=$1 FOR UPDATE", [uid])).rows[0];
    if (!row) throw new Error("USER_ASSISTANT_NOT_FOUND");
    const profile = update(row.profile_extra ?? {});
    await db.query("UPDATE user_assistant SET profile_extra=$2::jsonb,updated_at=now() WHERE id=$1", [row.id, JSON.stringify(profile)]);
    await db.query("COMMIT");
    return profile;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}
