// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// Licensed under the Apache License, Version 2.0 (the "License");

import type Database from 'better-sqlite3';
import type { Clock } from '../clock/clock.js';
import { RecsysType } from './typing.js';

export class PlatformUtils {
  db: Database.Database;
  dbCursor: Database.Database;
  startTime: Date;
  sandboxClock: Clock;
  showScore: boolean;
  recsysType: RecsysType;
  reportThreshold: number;

  constructor(
    db: Database.Database,
    dbCursor: Database.Database,
    startTime: Date,
    sandboxClock: Clock,
    showScore: boolean,
    recsysType: RecsysType,
    reportThreshold: number = 1,
  ) {
    this.db = db;
    this.dbCursor = dbCursor;
    this.startTime = startTime;
    this.sandboxClock = sandboxClock;
    this.showScore = showScore;
    this.recsysType = recsysType;
    this.reportThreshold = reportThreshold;
  }

  static notSignupErrorMessage(agentId: number): Record<string, unknown> {
    return {
      success: false,
      error: `Agent ${agentId} has not signed up and does not have a user id.`,
    };
  }

  executeDbCommand(command: string, args: unknown[] = []): unknown {
    return this.dbCursor.prepare(command).run(...args);
  }

  executeManyDbCommand(command: string, argsList: unknown[][]): void {
    const insert = this.dbCursor.prepare(command);
    const insertMany = this.dbCursor.transaction((rows: unknown[][]) => {
      for (const row of rows) {
        insert.run(...row);
      }
    });
    insertMany(argsList);
  }

  checkAgentUserId(agentId: number): number | null {
    try {
      const row = this.dbCursor
        .prepare('SELECT user_id FROM user WHERE agent_id = ?')
        .get(agentId) as { user_id: number } | undefined;
      return row ? row.user_id : null;
    } catch (e) {
      console.error(`Error querying user_id for agent_id ${agentId}: ${e}`);
      return null;
    }
  }

  addCommentsToPosts(postsResults: unknown[][]): Record<string, unknown>[] {
    const posts: Record<string, unknown>[] = [];
    for (const row of postsResults) {
      const [
        postId, userId, originalPostId, content, quoteContent,
        createdAt, numLikes, numDislikes, numShares,
      ] = row as [number, number, number | null, string, string | null, string, number, number, number];

      const postTypeResult = this.getPostType(postId);
      if (!postTypeResult) continue;

      let postContent: string;
      let effectivePostId = postId;
      let numReports = 0;

      if (postTypeResult.type === 'repost') {
        const origUserRow = this.dbCursor
          .prepare('SELECT user_id FROM post WHERE post_id = ?')
          .get(originalPostId) as { user_id: number } | undefined;
        const originalUserId = origUserRow?.user_id;
        effectivePostId = originalPostId!;
        const origPost = this.dbCursor
          .prepare('SELECT content, quote_content, created_at, num_likes, num_dislikes, num_shares, num_reports FROM post WHERE post_id = ?')
          .get(postTypeResult.rootPostId!) as Record<string, unknown> | undefined;
        if (origPost) {
          postContent = `User ${userId} reposted a post from User ${originalUserId}. Repost content: ${origPost.content}. `;
        } else {
          postContent = content || '';
        }
      } else if (postTypeResult.type === 'quote') {
        const origUserRow = this.dbCursor
          .prepare('SELECT user_id FROM post WHERE post_id = ?')
          .get(originalPostId) as { user_id: number } | undefined;
        const originalUserId = origUserRow?.user_id;
        postContent = `User ${userId} quoted a post from User ${originalUserId}. Quote content: ${quoteContent}. Original Content: ${content}`;
        effectivePostId = postTypeResult.rootPostId!;
      } else {
        postContent = content || '';
        const reportRow = this.dbCursor
          .prepare('SELECT num_reports FROM post WHERE post_id = ?')
          .get(postId) as { num_reports: number } | undefined;
        numReports = reportRow?.num_reports || 0;
      }

      const commentsResults = this.dbCursor
        .prepare('SELECT comment_id, post_id, user_id, content, created_at, num_likes, num_dislikes FROM comment WHERE post_id = ?')
        .all(postId) as unknown[][];

      const comments = commentsResults.map((c) => {
        const [commentId, cPostId, cUserId, cContent, cCreatedAt, cNumLikes, cNumDislikes] = c as [number, number, number, string, string, number, number];
        const base: Record<string, unknown> = {
          comment_id: commentId, post_id: cPostId, user_id: cUserId,
          content: cContent, created_at: cCreatedAt,
        };
        if (this.showScore) {
          base.score = cNumLikes - cNumDislikes;
        } else {
          base.num_likes = cNumLikes;
          base.num_dislikes = cNumDislikes;
        }
        return base;
      });

      if (numReports >= this.reportThreshold) {
        postContent = `[Warning: This post has been reported ${numReports} times]\n${postContent}`;
      }

      const post: Record<string, unknown> = {
        post_id: effectivePostId, user_id: userId, content: postContent,
        created_at: createdAt, num_shares: numShares, num_reports: numReports, comments,
      };
      if (this.showScore) {
        post.score = numLikes - numDislikes;
      } else {
        post.num_likes = numLikes;
        post.num_dislikes = numDislikes;
      }
      posts.push(post);
    }
    return posts;
  }

  recordTrace(
    userId: number, actionType: string,
    actionInfo: Record<string, unknown>, currentTime?: string | number,
  ): void {
    let time: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      time = this.sandboxClock.timeTransfer(new Date(), this.startTime).getTime();
    } else {
      time = currentTime ?? this.sandboxClock.getTimeStep();
    }
    const actionInfoStr = JSON.stringify(actionInfo);
    this.dbCursor
      .prepare('INSERT INTO trace (user_id, created_at, action, info) VALUES (?, ?, ?, ?)')
      .run(userId, time, actionType, actionInfoStr);
  }

  checkSelfPostRating(postId: number, userId: number): Record<string, unknown> | null {
    const row = this.dbCursor
      .prepare('SELECT user_id FROM post WHERE post_id = ?')
      .get(postId) as { user_id: number } | undefined;
    if (row && row.user_id === userId) {
      return { success: false, error: 'Users are not allowed to like/dislike their own posts.' };
    }
    return null;
  }

  checkSelfCommentRating(commentId: number, userId: number): Record<string, unknown> | null {
    const row = this.dbCursor
      .prepare('SELECT user_id FROM comment WHERE comment_id = ?')
      .get(commentId) as { user_id: number } | undefined;
    if (row && row.user_id === userId) {
      return { success: false, error: 'Users are not allowed to like/dislike their own comments.' };
    }
    return null;
  }

  getPostType(postId: number): { type: string; rootPostId: number | null } | null {
    const row = this.dbCursor
      .prepare('SELECT original_post_id, quote_content FROM post WHERE post_id = ?')
      .get(postId) as { original_post_id: number | null; quote_content: string | null } | undefined;
    if (!row) return null;
    if (row.original_post_id === null) return { type: 'common', rootPostId: null };
    else if (row.quote_content === null) return { type: 'repost', rootPostId: row.original_post_id };
    else return { type: 'quote', rootPostId: row.original_post_id };
  }
}
