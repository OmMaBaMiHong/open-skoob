// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// Licensed under the Apache License, Version 2.0 (the "License");

import type Database from 'better-sqlite3';
import { createDb, fetchTableFromDb, fetchRecTableAsMatrix } from './database.js';
import { PlatformUtils } from './platform_utils.js';
import { ActionType, RecsysType } from './typing.js';
import type { Channel } from '../platform/channel.js';
import type { Clock } from '../clock/clock.js';
import { RecsysService } from '../platform/recsys/recsys.service.js';
import type { RecsysWeights } from '../platform/recsys/recsys.utils.js';

function recsysTypeToModel(recsysType: RecsysType): 'random' | 'reddit' | 'personalized' | 'twhin-bert' | 'personalized_with_trace' {
  switch (recsysType) {
    case RecsysType.RANDOM: return 'random';
    case RecsysType.REDDIT: return 'reddit';
    case RecsysType.TWITTER: return 'personalized_with_trace';
    case RecsysType.TWHIN: return 'twhin-bert';
    default: return 'random';
  }
}

export class Platform {
  dbPath: string;
  db: Database.Database;
  dbCursor: Database.Database;
  channel: Channel;
  sandboxClock: Clock;
  startTime: Date;
  showScore: boolean;
  allowSelfRating: boolean;
  recsysType: RecsysType;
  refreshRecPostCount: number;
  followingPostCount: number;
  maxRecPostLen: number;
  recProb: number;
  useOpenaiEmbedding: boolean;
  trendNumDays: number;
  trendTopK: number;
  reportThreshold: number;
  plUtils: PlatformUtils;
  recsysService: RecsysService;

  constructor(
    dbPath: string,
    channel: Channel,
    sandboxClock: Clock,
    startTime: Date,
    showScore: boolean = false,
    allowSelfRating: boolean = true,
    recsysType: RecsysType = RecsysType.REDDIT,
    refreshRecPostCount: number = 1,
    maxRecPostLen: number = 2,
    followingPostCount: number = 3,
    useOpenaiEmbedding: boolean = false,
    /** 平台推荐算法权重(recsysWeights)——激活:参与实际排序。 */
    recsysWeights?: RecsysWeights,
  ) {
    this.dbPath = dbPath;
    this.recsysType = recsysType;

    this.startTime = startTime;
    this.sandboxClock = sandboxClock;

    const { db, dbCursor } = createDb(this.dbPath);
    this.db = db;
    this.dbCursor = dbCursor;
    this.db.pragma('synchronous = OFF');

    this.channel = channel;

    this.showScore = showScore;
    this.allowSelfRating = allowSelfRating;

    this.refreshRecPostCount = refreshRecPostCount;
    this.followingPostCount = followingPostCount;
    this.maxRecPostLen = maxRecPostLen;
    this.recProb = 0.7;
    this.useOpenaiEmbedding = useOpenaiEmbedding;

    this.trendNumDays = 7;
    this.trendTopK = 1;

    this.reportThreshold = 2;

    this.plUtils = new PlatformUtils(
      this.db,
      this.dbCursor,
      this.startTime,
      this.sandboxClock,
      this.showScore,
      this.recsysType,
      this.reportThreshold,
    );

    this.recsysService = new RecsysService({
      model: recsysTypeToModel(this.recsysType),
      topK: this.maxRecPostLen,
      useOpenaiEmbedding: this.useOpenaiEmbedding,
      weights: recsysWeights,
    });
  }

  async running(): Promise<void> {
    while (true) {
      const received = await this.channel.receiveFrom();
      const messageId = received.messageId;
      const [agentId, message, action] = received.actionInfo as [number, unknown, string];

      try {
        const actionType = action as ActionType;
        if (!Object.values(ActionType).includes(actionType)) {
          console.error(`platform.running: unknown action type ${action}`);
          await this.channel.sendTo({ messageId, actionInfo: [agentId, null, null] });
          continue;
        }
      } catch {
        console.error(`platform.running: unknown action type ${action}`);
        await this.channel.sendTo({ messageId, actionInfo: [agentId, null, null] });
        continue;
      }

      if (action === ActionType.EXIT) {
        if (this.dbPath === ':memory:') {
          const dst = new (require('better-sqlite3'))('mock.db');
          this.db.backup(dst);
          dst.close();
        }
        this.dbCursor.close();
        this.db.close();
        break;
      }

      const method = (this as Record<string, unknown>)[action] as
        | ((agentId: number, message: unknown) => Promise<Record<string, unknown>>)
        | undefined;

      try {
        if (method) {
          const result = await method.call(this, agentId, message);
          await this.channel.sendTo({ messageId, actionInfo: [agentId, null, result] });
        } else {
          console.error(`Action ${action} is not supported`);
          await this.channel.sendTo({ messageId, actionInfo: [agentId, null, null] });
        }
      } catch (exc) {
        console.error(`platform.running: error handling action ${action}: ${exc}`);
        try {
          await this.channel.sendTo({ messageId, actionInfo: [agentId, null, null] });
        } catch {
          // ignore send errors
        }
      }
    }
  }

  // ============== sign_up ==============
  async sign_up(agentId: number, userMessage: unknown): Promise<Record<string, unknown>> {
    const [userName, name, bio] = userMessage as [string, string, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userInsertQuery =
        'INSERT INTO user (user_id, agent_id, user_name, name, bio, created_at, num_followings, num_followers) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
      this.plUtils.executeDbCommand(userInsertQuery, [
        agentId, agentId, userName, name, bio, currentTime, 0, 0,
      ]);
      const userId = agentId;

      const actionInfo: Record<string, unknown> = { name, user_name: userName, bio };
      this.plUtils.recordTrace(userId, ActionType.SIGNUP, actionInfo, currentTime);

      return { success: true, user_id: userId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // camelCase alias for sign_up
  async signUp(agentId: number, userMessage: unknown): Promise<Record<string, unknown>> {
    return this.sign_up(agentId, userMessage);
  }

  // ============== sign_up_product ==============
  async sign_up_product(productId: number, productName: string): Promise<Record<string, unknown>> {
    try {
      const productInsertQuery = 'INSERT INTO product (product_id, product_name) VALUES (?, ?)';
      this.plUtils.executeDbCommand(productInsertQuery, [productId, productName]);
      return { success: true, product_id: productId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== purchase_product ==============
  async purchase_product(agentId: number, purchaseMessage: unknown): Promise<Record<string, unknown>> {
    const [productName, purchaseNum] = purchaseMessage as [string, number];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    const userId = agentId;

    const productCheckQuery = "SELECT * FROM 'product' WHERE product_name = ?";
    const checkResult = this.dbCursor.prepare(productCheckQuery).get(productName) as Record<string, unknown> | undefined;
    if (!checkResult) {
      return { success: false, error: 'No such product.' };
    }
    const productId = checkResult['product_id'] as number;

    const productUpdateQuery = 'UPDATE product SET sales = sales + ? WHERE product_name = ?';
    this.plUtils.executeDbCommand(productUpdateQuery, [purchaseNum, productName]);

    const actionInfo: Record<string, unknown> = { product_name: productName, purchase_num: purchaseNum };
    this.plUtils.recordTrace(userId, ActionType.PURCHASE_PRODUCT, actionInfo, currentTime);

    return { success: true, product_id: productId };
  }

  // ============== refresh ==============
  async refresh(agentId: number): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;

      const recQuery = 'SELECT post_id FROM rec WHERE user_id = ?';
      const recResults = this.dbCursor.prepare(recQuery).all(userId) as { post_id: number }[];
      let postIds = recResults.map((row) => row.post_id);

      let selectedPostIds = postIds;
      if (selectedPostIds.length >= this.refreshRecPostCount) {
        // Randomly sample
        const shuffled = [...selectedPostIds].sort(() => Math.random() - 0.5);
        selectedPostIds = shuffled.slice(0, this.refreshRecPostCount);
      }

      if (this.recsysType !== RecsysType.REDDIT) {
        const queryFollowingPost =
          'SELECT post.post_id, post.user_id, post.content, post.created_at, post.num_likes FROM post ' +
          'JOIN follow ON post.user_id = follow.followee_id ' +
          'WHERE follow.follower_id = ? ' +
          'ORDER BY post.num_likes DESC LIMIT ?';
        const followingPosts = this.dbCursor.prepare(queryFollowingPost).all(userId, this.followingPostCount) as { post_id: number }[];
        const followingPostsIds = followingPosts.map((row) => row.post_id);

        selectedPostIds = [...followingPostsIds, ...selectedPostIds];
        selectedPostIds = Array.from(new Set(selectedPostIds));
      }

      if (selectedPostIds.length === 0) {
        return { success: false, message: 'No posts found.' };
      }

      const placeholders = selectedPostIds.map(() => '?').join(', ');
      const postQuery =
        `SELECT post_id, user_id, original_post_id, content, quote_content, created_at, num_likes, num_dislikes, num_shares FROM post WHERE post_id IN (${placeholders})`;
      const results = this.dbCursor.prepare(postQuery).all(...selectedPostIds) as unknown[][];

      if (!results || results.length === 0) {
        return { success: false, message: 'No posts found.' };
      }

      const resultsWithComments = this.plUtils.addCommentsToPosts(results);

      const actionInfo: Record<string, unknown> = { posts: resultsWithComments };
      this.plUtils.recordTrace(userId, ActionType.REFRESH, actionInfo, currentTime);

      return { success: true, posts: resultsWithComments };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== update_rec_table ==============
  /**
   * 驼峰别名——环境每轮循环调用 updateRecTable(wonderwall-env.ts:83),
   * 实现却是下划线 update_rec_table(TS 迁移命名不一致)——方法名不匹配导致
   * 每轮推荐表不更新 → agent refresh 永远看不到帖子 → 零互动(只发帖不回帖)。
   */
  async updateRecTable(): Promise<unknown> {
    return this.update_rec_table();
  }

  async update_rec_table(): Promise<Record<string, unknown>> {
    console.log('Starting to refresh recommendation system cache...');
    const userTable = fetchTableFromDb(this.dbCursor, 'user') as any[];
    const postTable = fetchTableFromDb(this.dbCursor, 'post') as any[];
    const traceTable = fetchTableFromDb(this.dbCursor, 'trace') as any[];
    const recMatrix = fetchRecTableAsMatrix(this.dbCursor);

    let newRecMatrix: number[][];

    if (this.recsysType === RecsysType.RANDOM) {
      newRecMatrix = await this.recsysService.recommend(userTable, postTable, traceTable, recMatrix);
    } else if (this.recsysType === RecsysType.TWITTER) {
      newRecMatrix = await this.recsysService.recommend(userTable, postTable, traceTable, recMatrix);
    } else if (this.recsysType === RecsysType.TWHIN) {
      try {
        const latestPostTime = postTable.length > 0 ? postTable[postTable.length - 1]['created_at'] as string : '';
        const secondLatestPostTime = postTable.length > 1 ? postTable[postTable.length - 2]['created_at'] as string : latestPostTime;

        const postCountQuery = 'SELECT COUNT(*) as cnt FROM post WHERE created_at = ? OR created_at = ?';
        const result = this.dbCursor.prepare(postCountQuery).get(latestPostTime, secondLatestPostTime) as { cnt: number } | undefined;
        const latestPostCount = result?.cnt ?? 0;
        if (!latestPostCount) {
          return { success: false, message: 'Fail to get latest posts count' };
        }

        // Create a new RecsysService with latestPostCount for TWHIN
        const twhService = new RecsysService({
          model: 'twhin-bert',
          topK: this.maxRecPostLen,
          useOpenaiEmbedding: this.useOpenaiEmbedding,
          latestPostCount,
        });
        newRecMatrix = await twhService.recommend(
          userTable, postTable, traceTable, recMatrix,
          Number(this.sandboxClock.getTimeStep()),
        );
      } catch (e) {
        console.error(String(e));
        return { success: false, error: String(e) };
      }
    } else if (this.recsysType === RecsysType.REDDIT) {
      newRecMatrix = await this.recsysService.recommend(userTable, postTable, traceTable, recMatrix);
    } else {
      throw new Error('Unsupported recommendation system type, please check the `RecsysType`.');
    }

    const sqlQuery = 'DELETE FROM rec';
    this.plUtils.executeDbCommand(sqlQuery);

    const insertValues: number[][] = [];
    for (let userId = 0; userId < newRecMatrix.length; userId++) {
      for (const postId of newRecMatrix[userId]) {
        insertValues.push([userId, postId]);
      }
    }
    this.plUtils.executeManyDbCommand('INSERT INTO rec (user_id, post_id) VALUES (?, ?)', insertValues);

    return { success: true };
  }

  // ============== create_post ==============
  async create_post(agentId: number, content: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const contentStr = content as string;

      const postInsertQuery =
        'INSERT INTO post (user_id, content, created_at, num_likes, num_dislikes, num_shares) VALUES (?, ?, ?, ?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(postInsertQuery, [
        userId, contentStr, currentTime, 0, 0, 0,
      ]) as { lastInsertRowid: number | bigint };
      const postId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { content: contentStr, post_id: postId };
      this.plUtils.recordTrace(userId, ActionType.CREATE_POST, actionInfo, currentTime);

      return { success: true, post_id: postId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== repost ==============
  async repost(agentId: number, postId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const postIdNum = postId as number;

      // Check if already reposted by this user
      const repostCheckQuery = "SELECT * FROM 'post' WHERE original_post_id = ? AND user_id = ?";
      const existing = this.dbCursor.prepare(repostCheckQuery).get(postIdNum, userId);
      if (existing) {
        return { success: true, noop: true, reason: 'Repost record already exists.' };
      }

      const postTypeResult = this.plUtils.getPostType(postIdNum);
      const postInsertQuery = 'INSERT INTO post (user_id, original_post_id, created_at) VALUES (?, ?, ?)';
      const updateSharesQuery = 'UPDATE post SET num_shares = num_shares + 1 WHERE post_id = ?';

      let insertResult: { lastInsertRowid: number | bigint };

      if (!postTypeResult) {
        return { success: false, error: "Post not found." };
      } else if (postTypeResult.type === "common" || postTypeResult.type === "quote") {
        insertResult = this.plUtils.executeDbCommand(postInsertQuery, [userId, postIdNum, currentTime]) as { lastInsertRowid: number | bigint };
        this.plUtils.executeDbCommand(updateSharesQuery, [postIdNum]);
      } else if (postTypeResult.type === "repost") {
        const rootPostId = postTypeResult.rootPostId!;
        const rootCheck = this.dbCursor.prepare(repostCheckQuery).get(rootPostId, userId);
        if (rootCheck) {
          return { success: true, noop: true, reason: "Repost record already exists." };
        }
        insertResult = this.plUtils.executeDbCommand(postInsertQuery, [userId, rootPostId, currentTime]) as { lastInsertRowid: number | bigint };
        this.plUtils.executeDbCommand(updateSharesQuery, [rootPostId]);
      }

      const newPostId = Number(insertResult!.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { reposted_id: postIdNum, new_post_id: newPostId };
      this.plUtils.recordTrace(userId, ActionType.REPOST, actionInfo, currentTime);

      return { success: true, post_id: newPostId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== quote_post ==============
  async quote_post(agentId: number, quoteMessage: unknown): Promise<Record<string, unknown>> {
    const [postId, quoteContent] = quoteMessage as [number, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;

      const postQuery = 'SELECT content FROM post WHERE post_id = ?';
      const postTypeResult = this.plUtils.getPostType(postId);
      const postInsertQuery =
        'INSERT INTO post (user_id, original_post_id, content, quote_content, created_at) VALUES (?, ?, ?, ?, ?)';
      const updateSharesQuery = 'UPDATE post SET num_shares = num_shares + 1 WHERE post_id = ?';

      let insertResult: { lastInsertRowid: number | bigint };

      if (!postTypeResult) {
        return { success: false, error: "Post not found." };
      } else if (postTypeResult.type === "common") {
        const postRow = this.dbCursor.prepare(postQuery).get(postId) as { content: string };
        const postContent = postRow.content;
        insertResult = this.plUtils.executeDbCommand(postInsertQuery, [userId, postId, postContent, quoteContent, currentTime]) as { lastInsertRowid: number | bigint };
        this.plUtils.executeDbCommand(updateSharesQuery, [postId]);
      } else if (postTypeResult.type === "repost" || postTypeResult.type === "quote") {
        const rootPostId = postTypeResult.rootPostId!;
        const postRow = this.dbCursor.prepare(postQuery).get(rootPostId) as { content: string };
        const postContent = postRow.content;
        insertResult = this.plUtils.executeDbCommand(postInsertQuery, [userId, rootPostId, postContent, quoteContent, currentTime]) as { lastInsertRowid: number | bigint };
        this.plUtils.executeDbCommand(updateSharesQuery, [rootPostId]);
      }

      const newPostId = Number(insertResult!.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { quoted_id: postId, new_post_id: newPostId };
      this.plUtils.recordTrace(userId, ActionType.QUOTE_POST, actionInfo, currentTime);

      return { success: true, post_id: newPostId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== like_post ==============
  async like_post(agentId: number, postId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      let postIdNum = postId as number;
      const postTypeResult = this.plUtils.getPostType(postIdNum);
      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }
      if (postTypeResult.type === 'repost') {
        postIdNum = postTypeResult.rootPostId!;
      }
      const userId = agentId;

      // Check if already liked
      const likeCheckQuery = "SELECT * FROM 'like' WHERE post_id = ? AND user_id = ?";
      const existing = this.dbCursor.prepare(likeCheckQuery).get(postIdNum, userId);
      if (existing) {
        return { success: true, noop: true, reason: 'Like record already exists.' };
      }

      // Check self-rating
      if (!this.allowSelfRating) {
        const checkResult = this.plUtils.checkSelfPostRating(postIdNum, userId);
        if (checkResult) {
          return checkResult;
        }
      }

      // Update likes count
      const postUpdateQuery = 'UPDATE post SET num_likes = num_likes + 1 WHERE post_id = ?';
      this.plUtils.executeDbCommand(postUpdateQuery, [postIdNum]);

      // Insert like record
      const likeInsertQuery = "INSERT INTO 'like' (post_id, user_id, created_at) VALUES (?, ?, ?)";
      const runResult = this.plUtils.executeDbCommand(likeInsertQuery, [postIdNum, userId, currentTime]) as { lastInsertRowid: number | bigint };
      const likeId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { post_id: postIdNum, like_id: likeId };
      this.plUtils.recordTrace(userId, ActionType.LIKE_POST, actionInfo, currentTime);

      return { success: true, like_id: likeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== unlike_post ==============
  async unlike_post(agentId: number, postId: unknown): Promise<Record<string, unknown>> {
    try {
      let postIdNum = postId as number;
      const postTypeResult = this.plUtils.getPostType(postIdNum);
      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }
      if (postTypeResult.type === 'repost') {
        postIdNum = postTypeResult.rootPostId!;
      }
      const userId = agentId;

      // Check if like exists
      const likeCheckQuery = "SELECT * FROM 'like' WHERE post_id = ? AND user_id = ?";
      const result = this.dbCursor.prepare(likeCheckQuery).get(postIdNum, userId) as Record<string, unknown> | undefined;
      if (!result) {
        return { success: true, noop: true, reason: 'Like record does not exist.' };
      }
      const likeId = result['like_id'] as number;

      // Update likes count
      const postUpdateQuery = 'UPDATE post SET num_likes = num_likes - 1 WHERE post_id = ?';
      this.plUtils.executeDbCommand(postUpdateQuery, [postIdNum]);

      // Delete like record
      const likeDeleteQuery = "DELETE FROM 'like' WHERE like_id = ?";
      this.plUtils.executeDbCommand(likeDeleteQuery, [likeId]);

      const actionInfo: Record<string, unknown> = { post_id: postIdNum, like_id: likeId };
      this.plUtils.recordTrace(userId, ActionType.UNLIKE_POST, actionInfo);

      return { success: true, like_id: likeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== dislike_post ==============
  async dislike_post(agentId: number, postId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      let postIdNum = postId as number;
      const postTypeResult = this.plUtils.getPostType(postIdNum);
      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }
      if (postTypeResult.type === 'repost') {
        postIdNum = postTypeResult.rootPostId!;
      }
      const userId = agentId;

      // Check if already disliked
      const dislikeCheckQuery = "SELECT * FROM 'dislike' WHERE post_id = ? AND user_id = ?";
      const existing = this.dbCursor.prepare(dislikeCheckQuery).get(postIdNum, userId);
      if (existing) {
        return { success: true, noop: true, reason: 'Dislike record already exists.' };
      }

      // Check self-rating
      if (!this.allowSelfRating) {
        const checkResult = this.plUtils.checkSelfPostRating(postIdNum, userId);
        if (checkResult) {
          return checkResult;
        }
      }

      // Update dislikes count
      const postUpdateQuery = 'UPDATE post SET num_dislikes = num_dislikes + 1 WHERE post_id = ?';
      this.plUtils.executeDbCommand(postUpdateQuery, [postIdNum]);

      // Insert dislike record
      const dislikeInsertQuery = "INSERT INTO 'dislike' (post_id, user_id, created_at) VALUES (?, ?, ?)";
      const runResult = this.plUtils.executeDbCommand(dislikeInsertQuery, [postIdNum, userId, currentTime]) as { lastInsertRowid: number | bigint };
      const dislikeId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { post_id: postIdNum, dislike_id: dislikeId };
      this.plUtils.recordTrace(userId, ActionType.DISLIKE_POST, actionInfo, currentTime);

      return { success: true, dislike_id: dislikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== undo_dislike_post ==============
  async undo_dislike_post(agentId: number, postId: unknown): Promise<Record<string, unknown>> {
    try {
      let postIdNum = postId as number;
      const postTypeResult = this.plUtils.getPostType(postIdNum);
      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }
      if (postTypeResult.type === 'repost') {
        postIdNum = postTypeResult.rootPostId!;
      }
      const userId = agentId;

      // Check if dislike exists
      const dislikeCheckQuery = "SELECT * FROM 'dislike' WHERE post_id = ? AND user_id = ?";
      const result = this.dbCursor.prepare(dislikeCheckQuery).get(postIdNum, userId) as Record<string, unknown> | undefined;
      if (!result) {
        return { success: true, noop: true, reason: 'Dislike record does not exist.' };
      }
      const dislikeId = result['dislike_id'] as number;

      // Update dislikes count
      const postUpdateQuery = 'UPDATE post SET num_dislikes = num_dislikes - 1 WHERE post_id = ?';
      this.plUtils.executeDbCommand(postUpdateQuery, [postIdNum]);

      // Delete dislike record
      const dislikeDeleteQuery = "DELETE FROM 'dislike' WHERE dislike_id = ?";
      this.plUtils.executeDbCommand(dislikeDeleteQuery, [dislikeId]);

      const actionInfo: Record<string, unknown> = { post_id: postIdNum, dislike_id: dislikeId };
      this.plUtils.recordTrace(userId, ActionType.UNDO_DISLIKE_POST, actionInfo);

      return { success: true, dislike_id: dislikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== search_posts ==============
  async search_posts(agentId: number, query: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const queryStr = query as string;

      const sqlQuery =
        'SELECT post_id, user_id, original_post_id, content, quote_content, created_at, num_likes, num_dislikes, num_shares FROM post WHERE content LIKE ? OR CAST(post_id AS TEXT) LIKE ? OR CAST(user_id AS TEXT) LIKE ?';
      const likePattern = `%${queryStr}%`;
      const results = this.dbCursor.prepare(sqlQuery).all(likePattern, likePattern, likePattern) as unknown[][];

      const actionInfo: Record<string, unknown> = { query: queryStr };
      this.plUtils.recordTrace(userId, ActionType.SEARCH_POSTS, actionInfo);

      if (!results || results.length === 0) {
        return { success: false, message: 'No posts found matching the query.' };
      }

      const resultsWithComments = this.plUtils.addCommentsToPosts(results);
      return { success: true, posts: resultsWithComments };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== search_user ==============
  async search_user(agentId: number, query: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const queryStr = query as string;

      const sqlQuery =
        'SELECT user_id, user_name, name, bio, created_at, num_followings, num_followers FROM user WHERE user_name LIKE ? OR name LIKE ? OR bio LIKE ? OR CAST(user_id AS TEXT) LIKE ?';
      const likePattern = `%${queryStr}%`;
      const results = this.dbCursor.prepare(sqlQuery).all(likePattern, likePattern, likePattern, likePattern) as unknown[][];

      const actionInfo: Record<string, unknown> = { query: queryStr };
      this.plUtils.recordTrace(userId, ActionType.SEARCH_USER, actionInfo);

      if (!results || results.length === 0) {
        return { success: false, message: 'No users found matching the query.' };
      }

      const users = results.map((row) => {
        const [uid, userName, name, bio, createdAt, numFollowings, numFollowers] = row as [number, string, string, string, string, number, number];
        return { user_id: uid, user_name: userName, name, bio, created_at: createdAt, num_followings: numFollowings, num_followers: numFollowers };
      });

      return { success: true, users };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== follow ==============
  async follow(agentId: number, followeeId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const followeeIdNum = followeeId as number;

      // Check if already following
      const followCheckQuery = 'SELECT * FROM follow WHERE follower_id = ? AND followee_id = ?';
      const existing = this.dbCursor.prepare(followCheckQuery).get(userId, followeeIdNum);
      if (existing) {
        return { success: true, noop: true, reason: 'Follow record already exists.' };
      }

      // Insert follow record
      const followInsertQuery = 'INSERT INTO follow (follower_id, followee_id, created_at) VALUES (?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(followInsertQuery, [userId, followeeIdNum, currentTime]) as { lastInsertRowid: number | bigint };
      const followId = Number(runResult.lastInsertRowid);

      // Update follower's following count
      const userUpdateQuery1 = 'UPDATE user SET num_followings = num_followings + 1 WHERE user_id = ?';
      this.plUtils.executeDbCommand(userUpdateQuery1, [userId]);

      // Update followee's follower count
      const userUpdateQuery2 = 'UPDATE user SET num_followers = num_followers + 1 WHERE user_id = ?';
      this.plUtils.executeDbCommand(userUpdateQuery2, [followeeIdNum]);

      const actionInfo: Record<string, unknown> = { follow_id: followId };
      this.plUtils.recordTrace(userId, ActionType.FOLLOW, actionInfo, currentTime);

      return { success: true, follow_id: followId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== unfollow ==============
  async unfollow(agentId: number, followeeId: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const followeeIdNum = followeeId as number;

      // Check if follow exists
      const followCheckQuery = 'SELECT follow_id FROM follow WHERE follower_id = ? AND followee_id = ?';
      const followRecord = this.dbCursor.prepare(followCheckQuery).get(userId, followeeIdNum) as { follow_id: number } | undefined;
      if (!followRecord) {
        return { success: true, noop: true, reason: 'Follow record does not exist.' };
      }
      const followId = followRecord.follow_id;

      // Delete follow record
      const followDeleteQuery = 'DELETE FROM follow WHERE follow_id = ?';
      this.plUtils.executeDbCommand(followDeleteQuery, [followId]);

      // Update follower's following count
      const userUpdateQuery1 = 'UPDATE user SET num_followings = num_followings - 1 WHERE user_id = ?';
      this.plUtils.executeDbCommand(userUpdateQuery1, [userId]);

      // Update followee's follower count
      const userUpdateQuery2 = 'UPDATE user SET num_followers = num_followers - 1 WHERE user_id = ?';
      this.plUtils.executeDbCommand(userUpdateQuery2, [followeeIdNum]);

      const actionInfo: Record<string, unknown> = { followee_id: followeeIdNum };
      this.plUtils.recordTrace(userId, ActionType.UNFOLLOW, actionInfo);

      return { success: true, follow_id: followId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== mute ==============
  async mute(agentId: number, muteeId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const muteeIdNum = muteeId as number;

      // Check if already muted
      const muteCheckQuery = 'SELECT * FROM mute WHERE muter_id = ? AND mutee_id = ?';
      const existing = this.dbCursor.prepare(muteCheckQuery).get(userId, muteeIdNum);
      if (existing) {
        return { success: true, noop: true, reason: 'Mute record already exists.' };
      }

      // Insert mute record
      const muteInsertQuery = 'INSERT INTO mute (muter_id, mutee_id, created_at) VALUES (?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(muteInsertQuery, [userId, muteeIdNum, currentTime]) as { lastInsertRowid: number | bigint };
      const muteId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { mutee_id: muteeIdNum };
      this.plUtils.recordTrace(userId, ActionType.MUTE, actionInfo, currentTime);

      return { success: true, mute_id: muteId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== unmute ==============
  async unmute(agentId: number, muteeId: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const muteeIdNum = muteeId as number;

      // Check if mute exists
      const muteCheckQuery = 'SELECT mute_id FROM mute WHERE muter_id = ? AND mutee_id = ?';
      const muteRecord = this.dbCursor.prepare(muteCheckQuery).get(userId, muteeIdNum) as { mute_id: number } | undefined;
      if (!muteRecord) {
        return { success: false, error: 'No mute record exists.' };
      }
      const muteId = muteRecord.mute_id;

      // Delete mute record
      const muteDeleteQuery = 'DELETE FROM mute WHERE mute_id = ?';
      this.plUtils.executeDbCommand(muteDeleteQuery, [muteId]);

      const actionInfo: Record<string, unknown> = { mutee_id: muteeIdNum };
      this.plUtils.recordTrace(userId, ActionType.UNMUTE, actionInfo);

      return { success: true, mute_id: muteId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== trend ==============
  async trend(agentId: number): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;

      let startTime: string | number;
      if (this.recsysType === RecsysType.REDDIT) {
        const trendStart = new Date(currentTime as string);
        trendStart.setDate(trendStart.getDate() - this.trendNumDays);
        startTime = trendStart.toISOString();
      } else {
        startTime = Number(currentTime) - this.trendNumDays * 24 * 60;
      }

      const sqlQuery =
        'SELECT post_id, user_id, original_post_id, content, quote_content, created_at, num_likes, num_dislikes, num_shares FROM post WHERE created_at >= ? ORDER BY num_likes DESC LIMIT ?';
      const results = this.dbCursor.prepare(sqlQuery).all(startTime, this.trendTopK) as unknown[][];

      if (!results || results.length === 0) {
        return { success: false, message: 'No trending posts in the specified period.' };
      }

      const resultsWithComments = this.plUtils.addCommentsToPosts(results);

      const actionInfo: Record<string, unknown> = { posts: resultsWithComments };
      this.plUtils.recordTrace(userId, ActionType.TREND, actionInfo, currentTime);

      return { success: true, posts: resultsWithComments };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== create_comment ==============
  async create_comment(agentId: number, commentMessage: unknown): Promise<Record<string, unknown>> {
    const [postId, content] = commentMessage as [number, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      let effectivePostId = postId;
      const postTypeResult = this.plUtils.getPostType(postId);
      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }
      if (postTypeResult.type === 'repost') {
        effectivePostId = postTypeResult.rootPostId!;
      }
      const userId = agentId;

      const commentInsertQuery = 'INSERT INTO comment (post_id, user_id, content, created_at) VALUES (?, ?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(commentInsertQuery, [effectivePostId, userId, content, currentTime]) as { lastInsertRowid: number | bigint };
      const commentId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { content, comment_id: commentId };
      this.plUtils.recordTrace(userId, ActionType.CREATE_COMMENT, actionInfo, currentTime);

      return { success: true, comment_id: commentId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== like_comment ==============
  async like_comment(agentId: number, commentId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const commentIdNum = commentId as number;

      // Check if already liked
      const likeCheckQuery = 'SELECT * FROM comment_like WHERE comment_id = ? AND user_id = ?';
      const existing = this.dbCursor.prepare(likeCheckQuery).get(commentIdNum, userId);
      if (existing) {
        return { success: true, noop: true, reason: 'Comment like record already exists.' };
      }

      // Check self-rating
      if (!this.allowSelfRating) {
        const checkResult = this.plUtils.checkSelfCommentRating(commentIdNum, userId);
        if (checkResult) {
          return checkResult;
        }
      }

      // Update comment likes count
      const commentUpdateQuery = 'UPDATE comment SET num_likes = num_likes + 1 WHERE comment_id = ?';
      this.plUtils.executeDbCommand(commentUpdateQuery, [commentIdNum]);

      // Insert comment_like record
      const likeInsertQuery = 'INSERT INTO comment_like (comment_id, user_id, created_at) VALUES (?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(likeInsertQuery, [commentIdNum, userId, currentTime]) as { lastInsertRowid: number | bigint };
      const commentLikeId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { comment_id: commentIdNum, comment_like_id: commentLikeId };
      this.plUtils.recordTrace(userId, ActionType.LIKE_COMMENT, actionInfo, currentTime);

      return { success: true, comment_like_id: commentLikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== unlike_comment ==============
  async unlike_comment(agentId: number, commentId: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const commentIdNum = commentId as number;

      // Check if like exists
      const likeCheckQuery = 'SELECT * FROM comment_like WHERE comment_id = ? AND user_id = ?';
      const result = this.dbCursor.prepare(likeCheckQuery).get(commentIdNum, userId) as Record<string, unknown> | undefined;
      if (!result) {
        return { success: true, noop: true, reason: 'Comment like record does not exist.' };
      }
      const commentLikeId = result['comment_like_id'] as number;

      // Update comment likes count
      const commentUpdateQuery = 'UPDATE comment SET num_likes = num_likes - 1 WHERE comment_id = ?';
      this.plUtils.executeDbCommand(commentUpdateQuery, [commentIdNum]);

      // Delete comment_like record
      const likeDeleteQuery = 'DELETE FROM comment_like WHERE comment_like_id = ?';
      this.plUtils.executeDbCommand(likeDeleteQuery, [commentLikeId]);

      const actionInfo: Record<string, unknown> = { comment_id: commentIdNum, comment_like_id: commentLikeId };
      this.plUtils.recordTrace(userId, ActionType.UNLIKE_COMMENT, actionInfo);

      return { success: true, comment_like_id: commentLikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== dislike_comment ==============
  async dislike_comment(agentId: number, commentId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const commentIdNum = commentId as number;

      // Check if already disliked
      const dislikeCheckQuery = 'SELECT * FROM comment_dislike WHERE comment_id = ? AND user_id = ?';
      const existing = this.dbCursor.prepare(dislikeCheckQuery).get(commentIdNum, userId);
      if (existing) {
        return { success: true, noop: true, reason: 'Comment dislike record already exists.' };
      }

      // Check self-rating
      if (!this.allowSelfRating) {
        const checkResult = this.plUtils.checkSelfCommentRating(commentIdNum, userId);
        if (checkResult) {
          return checkResult;
        }
      }

      // Update comment dislikes count
      const commentUpdateQuery = 'UPDATE comment SET num_dislikes = num_dislikes + 1 WHERE comment_id = ?';
      this.plUtils.executeDbCommand(commentUpdateQuery, [commentIdNum]);

      // Insert comment_dislike record
      const dislikeInsertQuery = 'INSERT INTO comment_dislike (comment_id, user_id, created_at) VALUES (?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(dislikeInsertQuery, [commentIdNum, userId, currentTime]) as { lastInsertRowid: number | bigint };
      const commentDislikeId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { comment_id: commentIdNum, comment_dislike_id: commentDislikeId };
      this.plUtils.recordTrace(userId, ActionType.DISLIKE_COMMENT, actionInfo, currentTime);

      return { success: true, comment_dislike_id: commentDislikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== undo_dislike_comment ==============
  async undo_dislike_comment(agentId: number, commentId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const commentIdNum = commentId as number;

      // Check if dislike exists
      const dislikeCheckQuery = 'SELECT comment_dislike_id FROM comment_dislike WHERE comment_id = ? AND user_id = ?';
      const dislikeRecord = this.dbCursor.prepare(dislikeCheckQuery).get(commentIdNum, userId) as { comment_dislike_id: number } | undefined;
      if (!dislikeRecord) {
        return { success: true, noop: true, reason: 'Comment dislike record does not exist.' };
      }
      const commentDislikeId = dislikeRecord.comment_dislike_id;

      // Delete comment_dislike record
      const dislikeDeleteQuery = 'DELETE FROM comment_dislike WHERE comment_id = ? AND user_id = ?';
      this.plUtils.executeDbCommand(dislikeDeleteQuery, [commentIdNum, userId]);

      // Update comment dislikes count
      const commentUpdateQuery = 'UPDATE comment SET num_dislikes = num_dislikes - 1 WHERE comment_id = ?';
      this.plUtils.executeDbCommand(commentUpdateQuery, [commentIdNum]);

      const actionInfo: Record<string, unknown> = { comment_id: commentIdNum, comment_dislike_id: commentDislikeId };
      this.plUtils.recordTrace(userId, ActionType.UNDO_DISLIKE_COMMENT, actionInfo, currentTime);

      return { success: true, comment_dislike_id: commentDislikeId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== do_nothing ==============
  async do_nothing(agentId: number): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const actionInfo: Record<string, unknown> = {};
      this.plUtils.recordTrace(userId, ActionType.DO_NOTHING, actionInfo, currentTime);
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== interview ==============
  async interview(agentId: number, interviewData: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      let prompt: string;
      let response: string | null = null;
      let actionInfo: Record<string, unknown>;

      const interviewId = `${currentTime}_${userId}`;

      if (typeof interviewData === 'string') {
        prompt = interviewData;
        actionInfo = { prompt, interview_id: interviewId };
      } else {
        const data = interviewData as Record<string, unknown>;
        prompt = (data.prompt as string) || '';
        response = (data.response as string) || '';
        actionInfo = { prompt, response, interview_id: interviewId };
      }

      this.plUtils.recordTrace(userId, ActionType.INTERVIEW, actionInfo, currentTime);

      return { success: true, interview_id: interviewId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== report_post ==============
  async report_post(agentId: number, reportMessage: unknown): Promise<Record<string, unknown>> {
    const [postId, reportReason] = reportMessage as [number, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const postTypeResult = this.plUtils.getPostType(postId);

      // Check if already reported
      const checkReportQuery = 'SELECT * FROM report WHERE user_id = ? AND post_id = ?';
      const existing = this.dbCursor.prepare(checkReportQuery).get(userId, postId);
      if (existing) {
        return { success: true, noop: true, reason: 'Report record already exists.' };
      }

      if (!postTypeResult) {
        return { success: false, error: 'Post not found.' };
      }

      // Update num_reports on post
      const updateReportsQuery = 'UPDATE post SET num_reports = num_reports + 1 WHERE post_id = ?';
      this.plUtils.executeDbCommand(updateReportsQuery, [postId]);

      // Insert report record
      const reportInsertQuery = 'INSERT INTO report (post_id, user_id, report_reason, created_at) VALUES (?, ?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(reportInsertQuery, [postId, userId, reportReason, currentTime]) as { lastInsertRowid: number | bigint };
      const reportId = Number(runResult.lastInsertRowid);

      const actionInfo: Record<string, unknown> = { post_id: postId, report_id: reportId };
      this.plUtils.recordTrace(userId, ActionType.REPORT_POST, actionInfo, currentTime);

      return { success: true, report_id: reportId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== send_to_group ==============
  async send_to_group(agentId: number, message: unknown): Promise<Record<string, unknown>> {
    const [groupId, content] = message as [number, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;

      // Check if user is a member of the group
      const checkQuery = 'SELECT * FROM group_members WHERE group_id = ? AND agent_id = ?';
      const memberCheck = this.dbCursor.prepare(checkQuery).get(groupId, userId);
      if (!memberCheck) {
        return { success: false, error: 'User is not a member of this group.' };
      }

      // Insert the message
      const insertQuery = 'INSERT INTO group_messages (group_id, sender_id, content, sent_at) VALUES (?, ?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(insertQuery, [groupId, userId, content, currentTime]) as { lastInsertRowid: number | bigint };
      const messageId = Number(runResult.lastInsertRowid);

      // Get group members (excluding sender)
      const membersQuery = 'SELECT agent_id FROM group_members WHERE group_id = ? AND agent_id != ?';
      const members = (this.dbCursor.prepare(membersQuery).all(groupId, userId) as { agent_id: number }[]).map((row) => row.agent_id);

      const actionInfo: Record<string, unknown> = { group_id: groupId, message_id: messageId, content };
      this.plUtils.recordTrace(userId, ActionType.SEND_TO_GROUP, actionInfo, currentTime);

      return { success: true, message_id: messageId, to: members };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== send_dm ==============
  // 私信(密谋线):只写 dm 表,不进 post/rec/trace(不走推荐算法,不进公开时间线),
  // 收发双方可见——供仿真循环轮首投递进 agent 观察区。
  // message = [receiverName, content]:agent 只认名字不认 id,这里做名字→user_id 解析。
  async send_dm(agentId: number, dmMessage: unknown): Promise<Record<string, unknown>> {
    const [receiverName, rawContent] = dmMessage as [string, string];
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const content = String(rawContent ?? '').trim();
      if (!content) {
        return { success: false, error: '私信内容为空。' };
      }
      const nameStr = String(receiverName ?? '').trim();
      if (!nameStr) {
        return { success: false, error: '缺少私信对象。' };
      }
      const userQuery = 'SELECT user_id FROM user WHERE name = ? OR user_name = ?';
      const target = this.dbCursor.prepare(userQuery).get(nameStr, nameStr) as { user_id: number } | undefined;
      if (!target) {
        return { success: false, error: `找不到用户「${nameStr}」,私信未送达。` };
      }
      if (target.user_id === userId) {
        return { success: false, error: '不能给自己发私信。' };
      }

      const insertQuery = 'INSERT INTO dm (sender_id, receiver_id, content, created_at) VALUES (?, ?, ?, ?)';
      const runResult = this.plUtils.executeDbCommand(insertQuery, [userId, target.user_id, content, currentTime]) as { lastInsertRowid: number | bigint };

      return { success: true, dm_id: Number(runResult.lastInsertRowid), receiver: nameStr };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== create_group ==============
  async create_group(agentId: number, groupName: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const groupNameStr = groupName as string;

      // Insert the group
      const insertQuery = 'INSERT INTO chat_group (name, created_at) VALUES (?, ?)';
      const runResult = this.plUtils.executeDbCommand(insertQuery, [groupNameStr, currentTime]) as { lastInsertRowid: number | bigint };
      const groupId = Number(runResult.lastInsertRowid);

      // Insert the creator as a member
      const joinQuery = 'INSERT INTO group_members (group_id, agent_id, joined_at) VALUES (?, ?, ?)';
      this.plUtils.executeDbCommand(joinQuery, [groupId, userId, currentTime]);

      const actionInfo: Record<string, unknown> = { group_id: groupId, group_name: groupNameStr };
      this.plUtils.recordTrace(userId, ActionType.CREATE_GROUP, actionInfo, currentTime);

      return { success: true, group_id: groupId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== join_group ==============
  async join_group(agentId: number, groupId: unknown): Promise<Record<string, unknown>> {
    let currentTime: string | number;
    if (this.recsysType === RecsysType.REDDIT) {
      currentTime = this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
    } else {
      currentTime = this.sandboxClock.getTimeStep();
    }
    try {
      const userId = agentId;
      const groupIdNum = groupId as number;

      // Check if group exists
      const checkGroupQuery = 'SELECT * FROM chat_group WHERE group_id = ?';
      const groupExists = this.dbCursor.prepare(checkGroupQuery).get(groupIdNum);
      if (!groupExists) {
        return { success: false, error: 'Group does not exist.' };
      }

      // Check if user is already in the group
      const checkMemberQuery = 'SELECT * FROM group_members WHERE group_id = ? AND agent_id = ?';
      const memberExists = this.dbCursor.prepare(checkMemberQuery).get(groupIdNum, userId);
      if (memberExists) {
        return { success: false, error: 'User is already in the group.' };
      }

      // Join the group
      const joinQuery = 'INSERT INTO group_members (group_id, agent_id, joined_at) VALUES (?, ?, ?)';
      this.plUtils.executeDbCommand(joinQuery, [groupIdNum, userId, currentTime]);

      const actionInfo: Record<string, unknown> = { group_id: groupIdNum };
      this.plUtils.recordTrace(userId, ActionType.JOIN_GROUP, actionInfo, currentTime);

      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== leave_group ==============
  async leave_group(agentId: number, groupId: unknown): Promise<Record<string, unknown>> {
    try {
      const userId = agentId;
      const groupIdNum = groupId as number;

      // Check if user is a member of the group
      const checkQuery = 'SELECT * FROM group_members WHERE group_id = ? AND agent_id = ?';
      const memberExists = this.dbCursor.prepare(checkQuery).get(groupIdNum, userId);
      if (!memberExists) {
        return { success: false, error: 'User is not a member of this group.' };
      }

      // Delete the member record
      const deleteQuery = 'DELETE FROM group_members WHERE group_id = ? AND agent_id = ?';
      this.plUtils.executeDbCommand(deleteQuery, [groupIdNum, userId]);

      const actionInfo: Record<string, unknown> = { group_id: groupIdNum };
      this.plUtils.recordTrace(userId, ActionType.LEAVE_GROUP, actionInfo);

      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  // ============== listen_from_group ==============
  async listen_from_group(agentId: number): Promise<Record<string, unknown>> {
    try {
      // Get all groups
      const allGroupsQuery = 'SELECT * FROM chat_group';
      const allGroupsRows = this.dbCursor.prepare(allGroupsQuery).all() as { group_id: number; name: string }[];
      const allGroups: Record<number, string> = {};
      for (const row of allGroupsRows) {
        allGroups[row.group_id] = row.name;
      }

      // Get groups the user is a member of
      const inQuery = 'SELECT group_id FROM group_members WHERE agent_id = ?';
      const joinedGroupIds = (this.dbCursor.prepare(inQuery).all(agentId) as { group_id: number }[]).map((row) => row.group_id);

      // Get messages from those groups
      const messages: Record<number, Record<string, unknown>[]> = {};
      for (const groupId of joinedGroupIds) {
        const selectQuery = 'SELECT message_id, content, sender_id, sent_at FROM group_messages WHERE group_id = ?';
        const groupMessages = (this.dbCursor.prepare(selectQuery).all(groupId) as { message_id: number; content: string; sender_id: number; sent_at: string }[]).map((row) => ({
          message_id: row.message_id,
          content: row.content,
          sender_id: row.sender_id,
          sent_at: row.sent_at,
        }));
        messages[groupId] = groupMessages;
      }

      return {
        success: true,
        all_groups: allGroups,
        joined_groups: joinedGroupIds,
        messages,
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }
}
