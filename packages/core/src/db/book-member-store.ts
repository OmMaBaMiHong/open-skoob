/**
 * 共创成员与邀请（docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步「编剧室」模式）。
 *
 * 发起人 = book.owner_user_id；共创者 / 围观者记在 book_member。共创者与发起人
 * **共同拥有**这本书及其资产，都能写。邀请是一条带过期时间的链接：任何共创者都能发，
 * 对方登录后接受即成为成员。
 *
 * 角色判断（bookRole / canWriteBook）在 book-store.ts，这里只管成员的增删与邀请。
 */
import { randomBytes } from "node:crypto";
import { queryStrict } from "./pool.js";
import { bookOwnerId, bookRole, type BookRole } from "./book-store.js";

export type MemberRole = Exclude<BookRole, "owner">;

export interface BookMember {
  readonly userId: string;
  readonly role: BookRole;
  readonly invitedBy: string | null;
  readonly joinedAt: string | null;
}

export interface BookInvite {
  readonly token: string;
  readonly bookId: string;
  readonly role: MemberRole;
  readonly createdBy: string;
  readonly expiresAt: string;
}

/** 邀请默认 7 天有效。 */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 全体成员（发起人在最前）。 */
export async function listBookMembers(bookId: string): Promise<ReadonlyArray<BookMember>> {
  const owner = await bookOwnerId(bookId);
  const rows = await queryStrict<{ user_id: string; role: MemberRole; invited_by: string | null; created_at: Date }>(
    `SELECT user_id, role, invited_by, created_at FROM book_member WHERE book_id = $1 ORDER BY created_at, user_id`,
    [bookId],
  );
  return [
    ...(owner ? [{ userId: owner, role: "owner" as const, invitedBy: null, joinedAt: null }] : []),
    ...rows.filter((r) => r.user_id !== owner).map((r) => ({
      userId: r.user_id, role: r.role, invitedBy: r.invited_by, joinedAt: r.created_at.toISOString(),
    })),
  ];
}

/** 发一条邀请。只有能写这本书的人（发起人 / 共创者）能发。 */
export async function createBookInvite(input: {
  readonly bookId: string;
  readonly createdBy: string;
  readonly role?: MemberRole;
  readonly ttlMs?: number;
}): Promise<BookInvite> {
  const role = await bookRole(input.bookId, input.createdBy);
  if (role !== "owner" && role !== "co_creator") throw new Error("只有这本书的发起人或共创者能发邀请");
  const token = randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? INVITE_TTL_MS));
  const invite: BookInvite = {
    token, bookId: input.bookId, role: input.role ?? "co_creator", createdBy: input.createdBy, expiresAt: expiresAt.toISOString(),
  };
  await queryStrict(
    `INSERT INTO book_invite (token, book_id, role, created_by, expires_at) VALUES ($1,$2,$3,$4,$5)`,
    [invite.token, invite.bookId, invite.role, invite.createdBy, expiresAt],
  );
  return invite;
}

/** 读一条还有效的邀请（过期 / 撤销 / 不存在都返回 null）。 */
export async function readBookInvite(token: string): Promise<BookInvite | null> {
  if (!/^[0-9a-f]{32}$/u.test(token)) return null;
  const rows = await queryStrict<{ token: string; book_id: string; role: MemberRole; created_by: string; expires_at: Date }>(
    `SELECT token, book_id, role, created_by, expires_at FROM book_invite
      WHERE token = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [token],
  );
  const r = rows[0];
  return r ? { token: r.token, bookId: r.book_id, role: r.role, createdBy: r.created_by, expiresAt: r.expires_at.toISOString() } : null;
}

/**
 * 接受邀请成为成员。返回接受后的角色。
 * 已经是发起人 / 共创者的不降级；围观者接到共创邀请会升为共创者。
 */
export async function acceptBookInvite(token: string, userId: string): Promise<{ readonly bookId: string; readonly role: BookRole } | null> {
  const invite = await readBookInvite(token);
  if (!invite) return null;
  const current = await bookRole(invite.bookId, userId);
  if (current === "owner" || current === "co_creator") return { bookId: invite.bookId, role: current };
  await queryStrict(
    `INSERT INTO book_member (book_id, user_id, role, invited_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (book_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [invite.bookId, userId, invite.role, invite.createdBy],
  );
  return { bookId: invite.bookId, role: invite.role };
}

/** 撤销这本书的一条邀请。 */
export async function revokeBookInvite(bookId: string, token: string): Promise<boolean> {
  const rows = await queryStrict<{ token: string }>(
    `UPDATE book_invite SET revoked_at = now() WHERE book_id = $1 AND token = $2 AND revoked_at IS NULL RETURNING token`,
    [bookId, token],
  );
  return rows.length > 0;
}

/** 移除成员（或自己退出）。发起人不在这张表里，移不掉。 */
export async function removeBookMember(bookId: string, userId: string): Promise<boolean> {
  const rows = await queryStrict<{ user_id: string }>(
    `DELETE FROM book_member WHERE book_id = $1 AND user_id = $2 RETURNING user_id`, [bookId, userId],
  );
  return rows.length > 0;
}

/** 直接加成员（系统动作，如支线把正史的其他成员带进来当围观者）。已有更高角色的不降级。 */
export async function addBookMember(bookId: string, userId: string, role: MemberRole, invitedBy: string): Promise<void> {
  const current = await bookRole(bookId, userId);
  if (current === "owner" || current === "co_creator") return;
  await queryStrict(
    `INSERT INTO book_member (book_id, user_id, role, invited_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (book_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [bookId, userId, role, invitedBy],
  );
}

/**
 * 发起人退出：身份转给加入最早的共创者（他的成员行随之移除，书主列改成他）。
 * 没有共创者时返回 null（调用方拒绝退出——书不能没有主人）。
 */
export async function transferBookOwnership(bookId: string, leavingOwner: string): Promise<string | null> {
  const rows = await queryStrict<{ user_id: string }>(
    `SELECT user_id FROM book_member WHERE book_id = $1 AND role = 'co_creator' AND user_id <> $2 ORDER BY created_at, user_id LIMIT 1`,
    [bookId, leavingOwner],
  );
  const heir = rows[0]?.user_id;
  if (!heir) return null;
  const moved = await queryStrict<{ slug: string }>(
    `UPDATE book SET owner_user_id = $2 WHERE slug = $1 AND owner_user_id = $3 RETURNING slug`, [bookId, heir, leavingOwner],
  );
  if (moved.length === 0) return null;
  await queryStrict(`DELETE FROM book_member WHERE book_id = $1 AND user_id = $2`, [bookId, heir]);
  return heir;
}
