/**
 * simulation-theater/types —— 仿真剧场后端类型。
 *
 * 群聊（自动群 / 自建群 / 私聊）与消息的唯一存储是 PG `chat_session` / `chat_message`
 * （core/db/chat-store.ts）。下面的 TheaterGroup / TheaterGroupMessage
 * 只描述**旧的** `theater-groups.json` 形状，供 legacy-import.ts 一次性导入用。
 */

/** 旧存储里用户拉角色建的群。 */
export interface TheaterGroup {
  readonly id: string;
  readonly title: string;
  /** 成员用**智能体名**标识——仿真流里没有别的稳定 id。 */
  readonly memberNames: ReadonlyArray<string>;
  /** 建群时跑到哪一步（群名与上下文靠它）。 */
  readonly stage: string;
  readonly chapter: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 群里的一条留痕消息（导演发言 / 角色回话 / 系统提示）。 */
export interface TheaterGroupMessage {
  readonly id: string;
  /** "user" = 导演；"system" = 系统提示；否则是**智能体名**。 */
  readonly senderId: string;
  readonly senderName: string;
  readonly kind: "user" | "agent" | "system";
  readonly content: string;
  /** 用户当时的身份：参与（建议）还是引导（指令）。 */
  readonly userMode?: string;
  /** 这句话点名了谁。 */
  readonly mentions?: ReadonlyArray<string>;
  readonly createdAt: number;
}

/**
 * 群聊分享快照。
 *
 * 存的是**快照不是引用**：分享出去的是「这场戏当时的样子」，之后群里再说什么
 * 都不会漏给拿到链接的人。分享页是公开的（不需要登录），所以只放这一个群的
 * 消息，不带书 id、不带其他会话、不带任何账号信息。
 */
export interface TheaterShareSnapshot {
  readonly token: string;
  /** 分享的是什么。老快照没有这个字段 → 读侧按 "theater" 兜底。 */
  readonly kind?: "theater";
  readonly groupId: string;
  readonly title: string;
  readonly bookTitle: string;
  readonly memberNames: ReadonlyArray<string>;
  readonly members?: ReadonlyArray<{ id: string; name: string; hue: number; agentType?: string; portraitUrl?: string }>;
  readonly messages: ReadonlyArray<{
    readonly senderId: string;
    readonly senderName: string;
    readonly kind: string;
    readonly content: string;
    readonly round: number;
    readonly ts: number;
  }>;
  readonly createdAt: number;
}

/**
 * 影游分享快照 —— 分享的是「**我走的那条路线**」。
 *
 * 与剧场分享的区别正在这：剧场分享出去别人只能**看**一段戏；影游分享出去别人
 * 能**自己玩一遍**。所以快照里要带整张图（否则对方只能看到一串选项文字，
 * 玩不了），加上分享者走过的选择序列与结局。
 *
 * 带整张图也意味着：分享出去之后作者再改图，已发出的链接仍然是当时那一版 ——
 * 这与剧场分享「存快照不存引用」是同一条原则。
 */
export interface FilmShareSnapshot {
  readonly token: string;
  readonly kind: "film";
  readonly filmId: string;
  readonly title: string;
  /** 整张分支图（StoryGraph）。形状由 core/interactive-film/graph-schema 定。 */
  readonly graph: unknown;
  /** 分享者走过的选择序列。 */
  readonly steps: ReadonlyArray<{
    readonly nodeId: string;
    readonly choiceId: string;
    readonly choiceText: string;
  }>;
  /** 走到的结局 id（没走到结局就分享时为空）。 */
  readonly endingId: string;
  readonly createdAt: number;
}

export type ShareSnapshot = TheaterShareSnapshot | FilmShareSnapshot;
