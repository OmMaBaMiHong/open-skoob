/**
 * Recommendation system service.
 * 1:1 translation from wonderwall/social_platform/recsys.py (789 lines)
 *
 * Supports 5 recommendation strategies:
 * - random: Random recommendation
 * - reddit: Reddit hot-score based recommendation
 * - personalized: Content-based personalized recommendation (MiniLM embeddings)
 * - twhin-bert: TWHIN personalized recommendation (MiniLM fallback)
 * - personalized_with_trace: Personalized recommendation with user interaction traces
 */


import { FeatureExtractionPipeline } from '@xenova/transformers';
import {
  UserRecord,
  PostRecord,
  TraceRecord,
  ActionType,
  RecsysType,
  resetGlobals,
  getRecsysModel,
  getUserPreviousPostAll,
  setUserPreviousPostAll,
  getUserPreviousPost,
  setUserPreviousPost,
  getUserProfiles,
  setUserProfiles,
  getTItems,
  setTItems,
  getUItems,
  setUItems,
  getDateScore,
  setDateScore,
  calculateHotScore,
  calculateWeightedHotScore,
  calculateLikeSimilarity,
  coarseFiltering,
  cosineSimilarity,
  cosineSimilarityMatrix,
  topKIndices,
  normalizeSimilarityAdjustments,
  swapRandomPosts,
  getLikePostId,
  getTraceContents,
  generatePostVector,
  type RecsysWeights,
} from './recsys.utils.js';

export interface RecsysConfig {
  model: 'random' | 'reddit' | 'personalized' | 'twhin-bert' | 'personalized_with_trace';
  topK: number;
  swapRate?: number;
  enableLikeScore?: boolean;
  useOpenaiEmbedding?: boolean;
  latestPostCount?: number;
  /** 平台推荐算法权重(激活:参与实际排序)。 */
  weights?: RecsysWeights;
}

export class RecsysService {
  private config: RecsysConfig;
  private model: FeatureExtractionPipeline | null = null;

  constructor(config: RecsysConfig) {
    this.config = config;
  }

  // ============== Main entry point ==============

  /**
   * Main recommendation dispatcher.
   * Equivalent to the recsys function dispatch in recsys.py
   */
  async recommend(
    userTable: UserRecord[],
    postTable: PostRecord[],
    traceTable: TraceRecord[],
    recMatrix: number[][],
    currentTime?: number,
  ): Promise<number[][]> {
    switch (this.config.model) {
      case 'random':
        return this.recSysRandom(postTable, recMatrix);
      case 'reddit':
        return this.recSysReddit(postTable, recMatrix);
      case 'personalized':
        return this.recSysPersonalized(userTable, postTable, traceTable, recMatrix);
      case 'twhin-bert':
        return this.recSysPersonalizedTwh(
          userTable,
          postTable,
          this.config.latestPostCount ?? 10,
          traceTable,
          recMatrix,
          currentTime ?? Math.floor(Date.now() / 1000),
          this.config.enableLikeScore ?? false,
          this.config.useOpenaiEmbedding ?? false,
        );
      case 'personalized_with_trace':
        return this.recSysPersonalizedWithTrace(
          userTable,
          postTable,
          traceTable,
          recMatrix,
          this.config.swapRate ?? 0.1,
        );
      default:
        return this.recSysRandom(postTable, recMatrix);
    }
  }

  // ============== 1. rec_sys_random (from recsys.py lines 136-165) ==============

  private recSysRandom(
    postTable: PostRecord[],
    recMatrix: number[][],
  ): number[][] {
    const postIds = postTable.map((post) => post.post_id);
    const maxRecPostLen = this.config.topK;
    const newRecMatrix: number[][] = [];

    if (postIds.length <= maxRecPostLen) {
      for (let i = 0; i < recMatrix.length; i++) {
        newRecMatrix.push([...postIds]);
      }
    } else {
      for (let i = 0; i < recMatrix.length; i++) {
        const shuffled = [...postIds].sort(() => Math.random() - 0.5);
        newRecMatrix.push(shuffled.slice(0, maxRecPostLen));
      }
    }

    return newRecMatrix;
  }

  // ============== 2. rec_sys_reddit (from recsys.py lines 213-259) ==============

  private recSysReddit(
    postTable: PostRecord[],
    recMatrix: number[][],
  ): number[][] {
    const postIds = postTable.map((post) => post.post_id);
    const maxRecPostLen = this.config.topK;
    const newRecMatrix: number[][] = [];

    if (postIds.length <= maxRecPostLen) {
      for (let i = 0; i < recMatrix.length; i++) {
        newRecMatrix.push([...postIds]);
      }
    } else {
      const allHotScore: Array<[number, number]> = [];
      const weights = this.config.weights;
      for (const post of postTable) {
        const hotScore = weights
          ? calculateWeightedHotScore(
              post.num_likes,
              post.num_dislikes,
              post.created_at,
              weights,
            )
          : calculateHotScore(
              post.num_likes,
              post.num_dislikes,
              post.created_at,
            );
        allHotScore.push([hotScore, post.post_id]);
      }

      allHotScore.sort((a, b) => b[0] - a[0]);
      const topPostIds = allHotScore.slice(0, maxRecPostLen).map((item) => item[1]);

      for (let i = 0; i < recMatrix.length; i++) {
        newRecMatrix.push([...topPostIds]);
      }
    }

    return newRecMatrix;
  }

  // ============== 3. rec_sys_personalized (from recsys.py lines 262-353) ==============

  private async recSysPersonalized(
    userTable: UserRecord[],
    postTable: PostRecord[],
    traceTable: TraceRecord[],
    recMatrix: number[][],
  ): Promise<number[][]> {
    if (!this.model || this.model instanceof Array) {
      this.model = await getRecsysModel(RecsysType.TWITTER);
    }

    const postIds = postTable.map((post) => post.post_id);
    const maxRecPostLen = this.config.topK;
    const newRecMatrix: number[][] = [];

    if (postIds.length <= maxRecPostLen) {
      for (let i = 0; i < recMatrix.length; i++) {
        newRecMatrix.push([...postIds]);
      }
    } else {
      const userBios = userTable.map((user) =>
        user.bio && user.bio !== null ? user.bio : '',
      );
      const postContents = postTable.map((post) => post.content);

      let similarities: number[][];

      if (this.model) {
        const userEmbeddings = await generatePostVector(this.model, userBios);
        const postEmbeddings = await generatePostVector(this.model, postContents);
        similarities = cosineSimilarityMatrix(userEmbeddings, postEmbeddings);
      } else {
        similarities = [];
        for (let i = 0; i < userTable.length; i++) {
          const row: number[] = [];
          for (let j = 0; j < postTable.length; j++) {
            row.push(Math.random());
          }
          similarities.push(row);
        }
      }

      for (let userIndex = 0; userIndex < userTable.length; userIndex++) {
        const user = userTable[userIndex];

        const filteredPostIndices: number[] = [];
        for (let i = 0; i < postTable.length; i++) {
          if (postTable[i].user_id !== user.user_id) {
            filteredPostIndices.push(i);
          }
        }

        const userSimilarities = filteredPostIndices.map(
          (idx) => similarities[userIndex][idx],
        );

        const filteredPostIds = filteredPostIndices.map(
          (idx) => postTable[idx].post_id,
        );

        const { indices: topIndices } = topKIndices(
          userSimilarities,
          Math.min(maxRecPostLen, filteredPostIds.length),
        );

        const topPostIds = topIndices.map((idx) => filteredPostIds[idx]);
        newRecMatrix.push(topPostIds);
      }
    }

    return newRecMatrix;
  }

  // ============== 4. rec_sys_personalized_twh (from recsys.py lines 419-598) ==============

  private async recSysPersonalizedTwh(
    userTable: UserRecord[],
    postTable: PostRecord[],
    latestPostCount: number,
    traceTable: TraceRecord[],
    recMatrix: number[][],
    currentTime: number,
    enableLikeScore: boolean = false,
    useOpenaiEmbedding: boolean = false,
  ): Promise<number[][]> {
    if (!this.model) {
      this.model = await getRecsysModel(RecsysType.TWHIN);
    }

    const maxRecPostLen = this.config.topK;

    // ===== Global state updates (from recsys.py lines 440-473) =====
    let uItems = getUItems();
    if (Object.keys(uItems).length === 0 || Object.keys(uItems).length !== userTable.length) {
      const newUItems: Record<number, number> = {};
      for (const user of userTable) {
        newUItems[user.user_id] = user.num_followers ?? 0;
      }
      setUItems(newUItems);
      uItems = newUItems;
    }

    let userPreviousPostAll = getUserPreviousPostAll();
    let userPreviousPost = getUserPreviousPost();
    if (
      Object.keys(userPreviousPostAll).length === 0 ||
      Object.keys(userPreviousPostAll).length !== userTable.length
    ) {
      const newAll: Record<number, string[]> = {};
      const newPrev: Record<number, string> = {};
      for (let i = 0; i < userTable.length; i++) {
        newAll[i] = [];
        newPrev[i] = '';
      }
      setUserPreviousPostAll(newAll);
      setUserPreviousPost(newPrev);
      userPreviousPostAll = newAll;
      userPreviousPost = newPrev;
    }

    let userProfiles = getUserProfiles();
    if (userProfiles.length === 0 || userProfiles.length !== userTable.length) {
      const newProfiles: string[] = [];
      for (const user of userTable) {
        if (user.bio === null || user.bio === undefined) {
          newProfiles.push('This user does not have profile');
        } else {
          newProfiles.push(user.bio);
        }
      }
      setUserProfiles(newProfiles);
      userProfiles = newProfiles;
    }

    let tItems = getTItems();
    let dateScore = getDateScore();
    if (Object.keys(tItems).length < postTable.length) {
      const newTItems = { ...tItems };
      const newDateScore = [...dateScore];
      for (const post of postTable.slice(-latestPostCount)) {
        newTItems[post.post_id] = post.content;
        if (!userPreviousPostAll[post.user_id]) {
          userPreviousPostAll[post.user_id] = [];
        }
        userPreviousPostAll[post.user_id].push(post.content);
        userPreviousPost[post.user_id] = post.content;
        const createdTime = new Date(post.created_at).getTime() / 1000;
        newDateScore.push(Math.log((271.8 - (currentTime - createdTime)) / 100));
      }
      setTItems(newTItems);
      setDateScore(newDateScore);
      tItems = newTItems;
      dateScore = newDateScore;
    }

    // ===== Like score calculation (from recsys.py lines 476-485) =====
    let likePostIdsAll: number[][] = [];
    if (enableLikeScore) {
      for (const user of userTable) {
        const userId = user.agent_id ?? user.user_id;
        const likePostIds = getLikePostId(userId, ActionType.LIKE_POST, traceTable);
        likePostIdsAll.push(likePostIds);
      }
    }

    const newRecMatrix: number[][] = [];

    if (postTable.length <= maxRecPostLen) {
      const tids = postTable.map((t) => t.post_id);
      for (let i = 0; i < recMatrix.length; i++) {
        newRecMatrix.push([...tids]);
      }
    } else {
      // ===== Update user profiles with recent posts (from recsys.py lines 500-522) =====
      for (const postUserIndex of Object.keys(userPreviousPost).map(Number)) {
        try {
          const updateProfile = " # Recent post:" + userPreviousPost[postUserIndex];
          if (userPreviousPost[postUserIndex] !== "") {
            if (!userProfiles[postUserIndex].includes("# Recent post:")) {
              userProfiles[postUserIndex] += updateProfile;
            } else if (!userProfiles[postUserIndex].includes(updateProfile)) {
              userProfiles[postUserIndex] =
                userProfiles[postUserIndex].split("# Recent post:")[0] + updateProfile;
            }
          }
        } catch {
          
        }
      }
      setUserProfiles(userProfiles);

      // ===== Coarse filtering (from recsys.py lines 524-526) =====
      const filteredPosts = coarseFiltering(Object.values(tItems), 4000);
      const corpus = [...userProfiles, ...filteredPosts.elements];

      // ===== Generate embeddings (from recsys.py lines 528-540) =====
      const startTime = Date.now();
      const allPostVectorList = await generatePostVector(
        this.model!,
        corpus,
        100,
      );
      

      const userVector = allPostVectorList.slice(0, userProfiles.length);
      const postsVector = allPostVectorList.slice(userProfiles.length);

      // ===== Like score processing (from recsys.py lines 544-561) =====
      let likePostsVectors: number[][] = [];
      if (enableLikeScore) {
        for (let userIdx = 0; userIdx < likePostIdsAll.length; userIdx++) {
          const likePostIds = likePostIdsAll[userIdx];
          if (likePostIds.length !== 1 || likePostIds[0] !== 0) {
            for (const likePostId of likePostIds) {
              try {
                likePostsVectors.push(postsVector[likePostId - 1] ?? userVector[userIdx]);
              } catch {
                likePostsVectors.push(userVector[userIdx]);
              }
            }
          } else {
            for (let j = 0; j < 5; j++) {
              likePostsVectors.push(userVector[userIdx]);
            }
          }
        }
      }

      // ===== Cosine similarity calculation (from recsys.py lines 562-598) =====
      const simStartTime = Date.now();
      let cosineSimilarities = cosineSimilarityMatrix(userVector, postsVector);
      // 平台算法权重:relevance_weight 缩放内容相似度(与回声加权的相对权重变化 → 改变排序)。
      const relevance = this.config.weights?.relevance ?? 1;
      const echoStrength = this.config.weights?.echo_chamber_strength ?? 0;
      if (relevance !== 1) {
        for (let i = 0; i < cosineSimilarities.length; i++) {
          for (let j = 0; j < cosineSimilarities[i].length; j++) {
            cosineSimilarities[i][j] *= relevance;
          }
        }
      }

      // Apply like score adjustments
      if (enableLikeScore && likePostsVectors.length > 0) {
        for (let userIdx = 0; userIdx < userProfiles.length; userIdx++) {
          const userLikePostsVector = likePostsVectors.slice(
            userIdx * 5,
            (userIdx + 1) * 5,
          );
          if (userLikePostsVector.length > 0) {
            const likeScores = calculateLikeSimilarity(userLikePostsVector, postsVector);
            for (let j = 0; j < cosineSimilarities[userIdx].length; j++) {
              // echo_chamber_strength:点赞回声加权(信息茧房强度)。
              cosineSimilarities[userIdx][j] += (likeScores[j] ?? 0) * (1 + echoStrength);
            }
          }
        }
      }

      // Apply date scores to filtered posts
      const filterPostsIndex = filteredPosts.indices;
      for (let i = 0; i < cosineSimilarities.length; i++) {
        for (let j = 0; j < cosineSimilarities[i].length; j++) {
          const scoreIdx = filterPostsIndex[j];
          if (scoreIdx < dateScore.length) {
            cosineSimilarities[i][j] *= dateScore[scoreIdx];
          }
        }
      }

      // Get top-k for each user
      const postList = Object.keys(tItems).map(Number);
      for (let i = 0; i < cosineSimilarities.length; i++) {
        const { indices: topIndices } = topKIndices(
          cosineSimilarities[i],
          maxRecPostLen,
        );
        const recIds = topIndices.map((idx) => {
          const originalIdx = filterPostsIndex[idx];
          return postList[originalIdx];
        });
        newRecMatrix.push(recIds);
      }
    }

    return newRecMatrix;
  }

  // ============== 5. rec_sys_personalized_with_trace (from recsys.py lines 674-789) ==============

  private async recSysPersonalizedWithTrace(
    userTable: UserRecord[],
    postTable: PostRecord[],
    traceTable: TraceRecord[],
    recMatrix: number[][],
    swapRate: number = 0.1,
  ): Promise<number[][]> {
    if (!this.model) {
      this.model = await getRecsysModel(RecsysType.TWITTER);
    }

    const startTime = Date.now();
    const maxRecPostLen = this.config.topK;
    const newRecMatrix: number[][] = [];
    const postIds = postTable.map((post) => post.post_id);

    if (postIds.length <= maxRecPostLen) {
      for (let i = 0; i < recMatrix.length - 1; i++) {
        newRecMatrix.push([...postIds]);
      }
    } else {
      for (let idx = 1; idx < recMatrix.length; idx++) {
        const userId = userTable[idx - 1].user_id;
        const userBio = userTable[idx - 1].bio ?? '';

        // Filter out posts that belong to the user
        const availablePosts: Array<[number, string]> = [];
        for (const post of postTable) {
          if (post.user_id !== userId) {
            availablePosts.push([post.post_id, post.content]);
          }
        }

        // Filter out like-trace and dislike-trace
        const likeTraceContents = getTraceContents(
          userId,
          ActionType.LIKE_POST,
          postTable,
          traceTable,
        );
        const dislikeTraceContents = getTraceContents(
          userId,
          ActionType.UNLIKE_POST,
          postTable,
          traceTable,
        );

        // Calculate similarity between user bio and post text
        const postScores: Array<[number, number]> = [];
        for (const [postId, postContent] of availablePosts) {
          if (this.model) {
            const userEmbedding = (await generatePostVector(this.model, [userBio]))[0];
            const postEmbedding = (await generatePostVector(this.model, [postContent]))[0];
            const baseSimilarity = cosineSimilarity(userEmbedding, postEmbedding);
            postScores.push([postId, baseSimilarity]);
          } else {
            postScores.push([postId, Math.random()]);
          }
        }

        // Adjust similarity based on like and dislike traces
        const newPostScores: Array<[number, number]> = [];
        for (const [postId, baseSimilarity] of postScores) {
          const postIdx = postIds.indexOf(postId);
          const postContent = postTable[postIdx].content;

          let likeSimilarity = 0;
          if (likeTraceContents.length > 0 && this.model) {
            const postEmbedding = (await generatePostVector(this.model, [postContent]))[0];
            let sum = 0;
            for (const likeContent of likeTraceContents) {
              const likeEmbedding = (await generatePostVector(this.model, [likeContent]))[0];
              sum += cosineSimilarity(postEmbedding, likeEmbedding);
            }
            likeSimilarity = sum / likeTraceContents.length;
          }

          let dislikeSimilarity = 0;
          if (dislikeTraceContents.length > 0 && this.model) {
            const postEmbedding = (await generatePostVector(this.model, [postContent]))[0];
            let sum = 0;
            for (const dislikeContent of dislikeTraceContents) {
              const dislikeEmbedding = (await generatePostVector(this.model, [dislikeContent]))[0];
              sum += cosineSimilarity(postEmbedding, dislikeEmbedding);
            }
            dislikeSimilarity = sum / dislikeTraceContents.length;
          }

          // Normalize and apply adjustments
          const adjustedSimilarity = normalizeSimilarityAdjustments(
            postScores,
            baseSimilarity,
            likeSimilarity,
            dislikeSimilarity,
          );
          newPostScores.push([postId, adjustedSimilarity]);
        }

        // Sort posts by similarity descending
        newPostScores.sort((a, b) => b[1] - a[1]);

        // Extract post IDs
        let recPostIds = newPostScores.slice(0, maxRecPostLen).map((item) => item[0]);

        if (swapRate > 0) {
          // Swap the recommended posts with random posts
          const swapFreeIds: number[] = [];
          const userTracePostIds = new Set<number>();
          for (const trace of traceTable) {
            if (trace.user_id === userId && trace.post_id !== undefined) {
              userTracePostIds.add(trace.post_id);
            }
          }
          for (const pid of postIds) {
            if (!recPostIds.includes(pid) && !userTracePostIds.has(pid)) {
              swapFreeIds.push(pid);
            }
          }
          recPostIds = swapRandomPosts(recPostIds, swapFreeIds, swapRate);
        }

        newRecMatrix.push(recPostIds);
      }
    }

    
    return newRecMatrix;
  }

  // ============== Global state management ==============

  resetGlobals(): void {
    resetGlobals();
    this.model = null;
  }
}
