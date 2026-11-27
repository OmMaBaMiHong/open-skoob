// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// 1:1 翻译自 Python wonderwall/social_agent/agent_environment.py（139 行）
// SocialEnvironment — agent 每轮观察到的社交平台环境。
// 包含 4 个 env 模板：followers / follows / posts / groups。

import type Database from 'better-sqlite3';
import { BaseEnvironment } from '../simulations/base.js';
import { SocialAction } from './social-action.js';

// ---------------------------------------------------------------------------
// 环境模板字符串 — 1:1 翻译 Python string.Template
// ---------------------------------------------------------------------------

/** 粉丝数模板 */
const FOLLOWERS_ENV_TEMPLATE = 'I have $numFollowers followers.';

/** 关注数模板 */
const FOLLOWS_ENV_TEMPLATE = 'I have $numFollows follows.';

/** posts 模板 */
const POSTS_ENV_TEMPLATE = 'After refreshing, you see some posts $posts';

/** groups 模板 */
const GROUPS_ENV_TEMPLATE =
  'And there are many group chat channels $allGroups\n' +
  'And You are already in some groups $joinedGroups\n' +
  'You receive some messages from them $messages\n' +
  'You can join the groups you are interested, ' +
  'leave the groups you already in, send messages to the group ' +
  'you already in.\n' +
  'You must make sure you can only send messages to the group you ' +
  'are already in';

/** 组合模板 — 1:1 翻译 Python env_template */
const ENV_TEMPLATE =
  '$groupsEnv\n' +
  '$postsEnv\n' +
  '$followersEnv\n' +
  '$followsEnv\n' +
  'pick one you want to perform action that best ' +
  'reflects your current inclination based on your profile and ' +
  'posts content. Do not limit your action in just `like` to like posts';

// ---------------------------------------------------------------------------
// 辅助：模板变量替换（等价于 Python string.Template.substitute）
// ---------------------------------------------------------------------------

/**
 * 简单的模板变量替换 — 将 $varName 替换为 params 中对应的值。
 * 等价于 Python string.Template.substitute()。
 */
function substituteTemplate(template: string, params: Record<string, string>): string {
  return template.replace(/\$(\w+)/g, (match, key: string) => {
    if (key in params) {
      return params[key];
    }
    return match;
  });
}

// ---------------------------------------------------------------------------
// 辅助：compact posts for agent — 1:1 翻译 Python lib/env_compact.py
// ---------------------------------------------------------------------------

/** 每条 post 保留的最大评论数（按 score 取 top-K） */
const MAX_COMMENTS_PER_POST = 3;

/** 尝试解析 ISO 时间戳字符串，失败返回 null */
function parseTimestamp(ts: unknown): Date | null {
  if (!ts) return null;
  try {
    // 兼容 "2024-05-14 12:00:00" 和 "2024-05-14T12:00:00Z" 两种格式
    const normalized = String(ts).replace(' ', 'T').substring(0, 26);
    const date = new Date(normalized);
    if (isNaN(date.getTime())) return null;
    return date;
  } catch {
    return null;
  }
}

/** 计算评论的 score（优先使用 score 字段，否则 num_likes - num_dislikes） */
function commentScore(c: Record<string, unknown>): number {
  if ('score' in c) {
    return (c.score as number) || 0;
  }
  const numLikes = (c.num_likes as number) || 0;
  const numDislikes = (c.num_dislikes as number) || 0;
  return numLikes - numDislikes;
}

/** 计算相对时间偏移字符串（如 "now", "5m", "2h"） */
function deltaString(ts: unknown, now: Date | null): string | null {
  const t = parseTimestamp(ts);
  if (!t || !now) return null;
  const secs = Math.max(0, (now.getTime() - t.getTime()) / 1000);
  if (secs < 60) return 'now';
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h`;
}

/** 压缩单条评论 — 1:1 翻译 Python _compact_comment */
function compactComment(c: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    comment_id: c.comment_id,
    user_id: c.user_id,
    content: c.content,
  };
  if ('score' in c) {
    if (c.score) {
      out.score = c.score;
    }
  } else {
    if ((c.num_likes as number) || 0) {
      out.num_likes = c.num_likes;
    }
    if ((c.num_dislikes as number) || 0) {
      out.num_dislikes = c.num_dislikes;
    }
  }
  return out;
}

/** 压缩单条 post — 1:1 翻译 Python _compact_post_for_agent */
function compactPostForAgent(
  p: Record<string, unknown>,
  now: Date | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    post_id: p.post_id,
    user_id: p.user_id,
    content: p.content,
  };

  // created_at → 相对时间偏移
  const age = deltaString(p.created_at, now);
  if (age !== null) {
    out.created_at = age;
  } else if (p.created_at !== undefined && p.created_at !== null) {
    out.created_at = p.created_at;
  }

  // score 或 num_likes / num_dislikes
  if ('score' in p) {
    if (p.score) {
      out.score = p.score;
    }
  } else {
    if ((p.num_likes as number) || 0) {
      out.num_likes = p.num_likes;
    }
    if ((p.num_dislikes as number) || 0) {
      out.num_dislikes = p.num_dislikes;
    }
  }

  if ((p.num_shares as number) || 0) {
    out.num_shares = p.num_shares;
  }
  if ((p.num_reports as number) || 0) {
    out.num_reports = p.num_reports;
  }

  // 评论按 score 取 top-K
  const comments = (p.comments as Record<string, unknown>[]) || [];
  if (comments.length > 0) {
    const total = comments.length;
    const kept = [...comments]
      .sort((a, b) => commentScore(b) - commentScore(a))
      .slice(0, MAX_COMMENTS_PER_POST);
    out.comments = kept.map(compactComment);
    if (total > kept.length) {
      out.comments_total = total;
    }
  }

  return out;
}

/** 压缩 posts 列表 — 1:1 翻译 Python _compact_posts_for_agent */
function compactPostsForAgent(posts: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!posts || posts.length === 0) {
    return posts;
  }
  const validTs = posts
    .map((p) => parseTimestamp(p.created_at))
    .filter((t): t is Date => t !== null);
  const now = validTs.length > 0
    ? new Date(Math.max(...validTs.map((t) => t.getTime())))
    : null;
  return posts.map((p) => compactPostForAgent(p, now));
}

// ---------------------------------------------------------------------------
// SocialEnvironment
// ---------------------------------------------------------------------------

/**
 * SocialEnvironment — 社交平台 agent 环境。
 * 1:1 翻译自 Python SocialEnvironment 类。
 *
 * 4 个 env 模板：
 * - followersEnv：该 agent 的粉丝数
 * - followsEnv：该 agent 关注的人数
 * - postsEnv：该 agent 刷新后看到的推荐 posts
 * - groupsEnv：该 agent 所属群组的消息
 *
 * toTextPrompt(includePosts, includeFollowers, includeFollows) 将四部分
 * 组合为最终的环境提示文本。
 */
export class SocialEnvironment extends BaseEnvironment {
  /** 可选的数据库游标 — 用于直接查询 num_followers / num_followings */
  private dbCursor?: Database.Database;

  /**
   * @param action    SocialAction 实例（封装了 agentId 和 channel）
   * @param dbCursor  可选的 better-sqlite3 数据库游标（用于直接查询粉丝/关注数）
   */
  constructor(action: SocialAction, dbCursor?: Database.Database) {
    super(action);
    this.dbCursor = dbCursor;
  }

  /** 获取底层 SocialAction */
  private get socialAction(): SocialAction {
    return this.action as SocialAction;
  }

  // ------------------------------------------------------------------
  // get_posts_env — 1:1 翻译 Python get_posts_env
  // ------------------------------------------------------------------

  /**
   * 获取 posts 环境文本。
   * 调用 action.refresh() 获取推荐 posts，压缩后填入模板。
   */
  async getPostsEnv(): Promise<string> {
    const posts = (await this.socialAction.refresh()) as Record<string, unknown>;
    if (posts && posts.success) {
      const compact = compactPostsForAgent(
        (posts.posts as Record<string, unknown>[]) || [],
      );
      // 紧凑 JSON（无缩进）— 与 Python 一致，减少 LLM token 消耗
      const postsEnv = JSON.stringify(compact);
      return substituteTemplate(POSTS_ENV_TEMPLATE, { posts: postsEnv });
    }
    return 'After refreshing, there are no existing posts.';
  }

  // ------------------------------------------------------------------
  // get_followers_env — 1:1 翻译 Python get_followers_env
  // ------------------------------------------------------------------

  /**
   * 获取粉丝数环境文本。
   * 直接查询数据库的 user 表获取 num_followers。
   * 若无数据库访问或查询失败，返回 0 个粉丝。
   */
  async getFollowersEnv(): Promise<string> {
    const agentId = this.socialAction.agentId;
    let numFollowers = 0;
    try {
      if (this.dbCursor) {
        const result = this.dbCursor
          .prepare('SELECT num_followers FROM user WHERE agent_id = ?')
          .get(agentId) as { num_followers: number } | undefined;
        numFollowers = result ? result.num_followers : 0;
      }
    } catch {
      numFollowers = 0;
    }
    return substituteTemplate(FOLLOWERS_ENV_TEMPLATE, {
      numFollowers: String(numFollowers),
    });
  }

  // ------------------------------------------------------------------
  // get_follows_env — 1:1 翻译 Python get_follows_env
  // ------------------------------------------------------------------

  /**
   * 获取关注数环境文本。
   * 直接查询数据库的 user 表获取 num_followings。
   * 若无数据库访问或查询失败，返回 0 个关注。
   */
  async getFollowsEnv(): Promise<string> {
    const agentId = this.socialAction.agentId;
    let numFollowings = 0;
    try {
      if (this.dbCursor) {
        const result = this.dbCursor
          .prepare('SELECT num_followings FROM user WHERE agent_id = ?')
          .get(agentId) as { num_followings: number } | undefined;
        numFollowings = result ? result.num_followings : 0;
      }
    } catch {
      numFollowings = 0;
    }
    return substituteTemplate(FOLLOWS_ENV_TEMPLATE, {
      numFollows: String(numFollowings),
    });
  }

  // ------------------------------------------------------------------
  // get_group_env — 1:1 翻译 Python get_group_env
  // ------------------------------------------------------------------

  /**
   * 获取群组环境文本。
   * 调用 action.listenFromGroup() 获取群组信息，填入模板。
   */
  async getGroupEnv(): Promise<string> {
    const groups = (await this.socialAction.listenFromGroup()) as Record<string, unknown>;
    if (groups && groups.success) {
      const allGroups = JSON.stringify(groups.all_groups ?? {});
      const joinedGroups = JSON.stringify(groups.joined_groups ?? []);
      const messages = JSON.stringify(groups.messages ?? {});
      return substituteTemplate(GROUPS_ENV_TEMPLATE, {
        allGroups,
        joinedGroups,
        messages,
      });
    }
    return 'No groups.';
  }

  // ------------------------------------------------------------------
  // to_text_prompt — 1:1 翻译 Python to_text_prompt
  // ------------------------------------------------------------------

  /**
   * 将环境转换为文本提示。
   *
   * 注意：1:1 翻译 Python 逻辑，包括 followers_env / follows_env 的条件
   * 互换（Python 原代码中 followers_env 使用 include_follows 判断，
   * follows_env 使用 include_followers 判断）。
   * env_template 只包含 $groups_env 和 $posts_env 占位符，
   * followers_env / follows_env 被计算但不出现在最终模板输出中
   * （与 Python string.Template.substitute 行为一致）。
   *
   * @param includePosts     是否包含 posts 环境（默认 true）
   * @param includeFollowers 是否包含 follows 环境（默认 true）
   * @param includeFollows   是否包含 followers 环境（默认 true）
   */
  async toTextPrompt(
    includePosts: boolean = true,
    includeFollowers: boolean = true,
    includeFollows: boolean = true,
  ): Promise<string> {
    // 1:1 翻译 Python 的条件逻辑（注意：条件与变量名是交叉的）
    const followersEnv = includeFollows
      ? await this.getFollowersEnv()
      : 'No followers.';
    const followsEnv = includeFollowers
      ? await this.getFollowsEnv()
      : 'No follows.';
    const postsEnv = includePosts ? await this.getPostsEnv() : '';
    const groupsEnv = await this.getGroupEnv();

    return substituteTemplate(ENV_TEMPLATE, {
      groupsEnv,
      postsEnv,
      // followers_env / follows_env 被计算但不被 env_template 引用
      // （与 Python string.Template.substitute 行为一致）
      followersEnv,
      followsEnv,
    });
  }
}
