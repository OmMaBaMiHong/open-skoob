
function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
function norm(v: number[]): number {
  let sum = 0;
  for (const x of v) sum += x * x;
  return Math.sqrt(sum);
}
/**
 * Recommendation system utilities.
 * Translated from wonderwall/social_platform/recsys.py + process_recsys_posts.py + typing.py
 */

import { pipeline, FeatureExtractionPipeline } from '@xenova/transformers';

// ============== Types (from typing.py) ==============

export enum ActionType {
  EXIT = 'exit',
  REFRESH = 'refresh',
  SEARCH_USER = 'search_user',
  SEARCH_POSTS = 'search_posts',
  CREATE_POST = 'create_post',
  LIKE_POST = 'like_post',
  UNLIKE_POST = 'unlike_post',
  DISLIKE_POST = 'dislike_post',
  UNDO_DISLIKE_POST = 'undo_dislike_post',
  REPORT_POST = 'report_post',
  FOLLOW = 'follow',
  UNFOLLOW = 'unfollow',
  MUTE = 'mute',
  UNMUTE = 'unmute',
  TREND = 'trend',
  SIGNUP = 'sign_up',
  REPOST = 'repost',
  QUOTE_POST = 'quote_post',
  UPDATE_REC_TABLE = 'update_rec_table',
  CREATE_COMMENT = 'create_comment',
  LIKE_COMMENT = 'like_comment',
  UNLIKE_COMMENT = 'unlike_comment',
  DISLIKE_COMMENT = 'dislike_comment',
  UNDO_DISLIKE_COMMENT = 'undo_dislike_comment',
  DO_NOTHING = 'do_nothing',
  PURCHASE_PRODUCT = 'purchase_product',
  INTERVIEW = 'interview',
  JOIN_GROUP = 'join_group',
  LEAVE_GROUP = 'leave_group',
  SEND_TO_GROUP = 'send_to_group',
  CREATE_GROUP = 'create_group',
  LISTEN_FROM_GROUP = 'listen_from_group',
}

export enum RecsysType {
  TWITTER = 'twitter',
  TWHIN = 'twhin-bert',
  REDDIT = 'reddit',
  RANDOM = 'random',
}

// ============== Interfaces ==============

export interface UserRecord {
  user_id: number;
  agent_id?: number;
  bio?: string | null;
  num_followers?: number;
  [key: string]: unknown;
}

export interface PostRecord {
  post_id: number;
  user_id: number;
  content: string;
  created_at: string;
  num_likes: number;
  num_dislikes: number;
  [key: string]: unknown;
}

export interface TraceRecord {
  user_id: number;
  action: string;
  post_id?: number;
  info?: string;
  [key: string]: unknown;
}

// ============== Global State (from recsys.py module-level globals) ==============

// All historical tweets and the most recent tweet of each user
let userPreviousPostAll: Record<number, string[]> = {};
let userPreviousPost: Record<number, string> = {};
let userProfiles: string[] = [];
// Get the {post_id: content} dict
let tItems: Record<number, string> = {};
// Get the {uid: follower_count} dict
let uItems: Record<number, number> = {};
// Get the creation times of all tweets, assigning scores based on how recent they are
let dateScore: number[] = [];

// ML models (lazy-loaded)
let sentenceTransformerModel: FeatureExtractionPipeline | null = null;

// ============== Model Loading (from recsys.py) ==============

export async function getSentenceTransformerModel(
  modelName: string = 'Xenova/paraphrase-MiniLM-L6-v2',
): Promise<FeatureExtractionPipeline> {
  if (!sentenceTransformerModel) {
    sentenceTransformerModel = await pipeline('feature-extraction', modelName);
  }
  return sentenceTransformerModel;
}

export async function getRecsysModel(
  recsysType: string,
): Promise<FeatureExtractionPipeline | null> {
  if (recsysType === RecsysType.TWITTER) {
    return getSentenceTransformerModel('Xenova/paraphrase-MiniLM-L6-v2');
  } else if (recsysType === RecsysType.TWHIN) {
    // TWHIN-bert not available in @xenova/transformers, fall back to MiniLM
    return getSentenceTransformerModel('Xenova/paraphrase-MiniLM-L6-v2');
  } else if (recsysType === RecsysType.REDDIT || recsysType === RecsysType.RANDOM) {
    return null;
  }
  throw new Error(`Unknown recsys type: ${recsysType}`);
}

// ============== Global State Management (from recsys.py) ==============

export function resetGlobals(): void {
  userPreviousPostAll = {};
  userPreviousPost = {};
  userProfiles = [];
  tItems = {};
  uItems = {};
  dateScore = [];
}

// ============== Embedding Helpers (from process_recsys_posts.py) ==============

/**
 * Generate embeddings for a list of texts using the sentence transformer model.
 * Equivalent to generate_post_vector() in process_recsys_posts.py
 */
export async function generatePostVector(
  model: FeatureExtractionPipeline,
  texts: string[],
  batchSize: number = 100,
): Promise<number[][]> {
  const allEmbeddings: number[][] = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batchTexts = texts.slice(i, i + batchSize);
    const batchOutput = await model(batchTexts, { pooling: 'mean', normalize: true });
    // batchOutput is a Tensor-like object, convert to array
    const tensorData = batchOutput.tolist ? batchOutput.tolist() : Array.from(batchOutput as unknown as Float32Array);
    if (Array.isArray(tensorData[0])) {
      allEmbeddings.push(...(tensorData as number[][]));
    } else {
      // Single text case
      allEmbeddings.push(tensorData as number[]);
    }
  }

  return allEmbeddings;
}

// ============== Math Helpers (from recsys.py) ==============

/**
 * Calculate cosine similarity between two vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  const dotProduct = dot(a, b) as number;
  const normA = norm(a) as number;
  const normB = norm(b) as number;
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (normA * normB);
}

/**
 * Calculate cosine similarity matrix between two sets of vectors.
 * Returns a matrix of shape [a.length, b.length]
 */
export function cosineSimilarityMatrix(a: number[][], b: number[][]): number[][] {
  const result: number[][] = [];
  for (const aVec of a) {
    const row: number[] = [];
    for (const bVec of b) {
      row.push(cosineSimilarity(aVec, bVec));
    }
    result.push(row);
  }
  return result;
}

/**
 * Calculate average cosine similarity between liked vectors and target vectors.
 * Equivalent to calculate_like_similarity() in recsys.py
 */
export function calculateLikeSimilarity(
  likedVectors: number[][],
  targetVectors: number[][],
): number[] {
  // Calculate the norms
  const likedNorms = likedVectors.map((v) => norm(v) as number);
  const targetNorms = targetVectors.map((v) => norm(v) as number);

  // Calculate dot products and cosine similarities
  const averageSimilarities: number[] = [];
  for (const targetVec of targetVectors) {
    let sum = 0;
    for (let j = 0; j < likedVectors.length; j++) {
      const d = dot(targetVec, likedVectors[j]) as number;
      const cosSim = d / (targetNorms[targetVectors.indexOf(targetVec)] * likedNorms[j]);
      sum += isNaN(cosSim) ? 0 : cosSim;
    }
    averageSimilarities.push(sum / likedVectors.length);
  }

  return averageSimilarities;
}

/**
 * Coarse filtering: randomly sample elements if list exceeds scale.
 * Equivalent to coarse_filtering() in recsys.py
 */
export function coarseFiltering<T>(
  inputList: T[],
  scale: number,
): { elements: T[]; indices: number[] } {
  if (inputList.length <= scale) {
    return {
      elements: inputList,
      indices: Array.from({ length: inputList.length }, (_, i) => i),
    };
  }

  // Random sample of scale elements
  const sampledIndices: number[] = [];
  const available = Array.from({ length: inputList.length }, (_, i) => i);
  for (let i = 0; i < scale; i++) {
    const idx = Math.floor(Math.random() * available.length);
    sampledIndices.push(available[idx]);
    available.splice(idx, 1);
  }

  return {
    elements: sampledIndices.map((i) => inputList[i]),
    indices: sampledIndices,
  };
}

/**
 * Calculate hot score for a post (Reddit algorithm).
 * Equivalent to calculate_hot_score() in recsys.py
 */
export function calculateHotScore(
  numLikes: number,
  numDislikes: number,
  createdAt: string,
): number {
  const score = numLikes - numDislikes;
  const order = Math.log10(Math.max(Math.abs(score), 1));
  const sign = score > 0 ? 1 : score < 0 ? -1 : 0;

  // Parse created_at string to Date
  const createdDate = new Date(createdAt);
  const epochSeconds = createdDate.getTime() / 1000;
  const seconds = epochSeconds - 1134028003;

  return Math.round((sign * order + seconds / 45000) * 1e7) / 1e7;
}

/** 平台推荐算法权重(激活:参与实际排序)。 */
export interface RecsysWeights {
  readonly recency: number;
  readonly popularity: number;
  readonly relevance: number;
  readonly viral_threshold: number;
  readonly echo_chamber_strength: number;
}

/**
 * 加权热度分(平台算法权重生效):
 * - popularity_weight × 赞踩差热度分量
 * - recency_weight × 时间衰减分量
 * - 互动达到 viral_threshold → 热度分量放大(病毒传播)
 * 权重缺省时退化为原 calculateHotScore 行为。
 */
export function calculateWeightedHotScore(
  numLikes: number,
  numDislikes: number,
  createdAt: string,
  weights: RecsysWeights,
): number {
  const popularity = numLikes - numDislikes;
  const engagement = Math.abs(popularity);
  const order = Math.log10(Math.max(engagement, 1));
  const sign = popularity > 0 ? 1 : popularity < 0 ? -1 : 0;

  const createdDate = new Date(createdAt);
  const seconds = createdDate.getTime() / 1000 - 1134028003;

  // 病毒传播:互动达到阈值 → 热度分量放大(平台级热门加权)。
  const viralBoost = engagement >= weights.viral_threshold ? 1.5 : 1;
  const popularityTerm = weights.popularity * sign * order * viralBoost;
  const recencyTerm = weights.recency * (seconds / 45000);

  return Math.round((popularityTerm + recencyTerm) * 1e7) / 1e7;
}

/**
 * Get top-k indices from a similarity array.
 * Equivalent to torch.topk in recsys.py
 */
export function topKIndices(
  similarities: number[],
  k: number,
): { values: number[]; indices: number[] } {
  const indexed = similarities.map((val, idx) => ({ val, idx }));
  indexed.sort((a, b) => b.val - a.val);
  const topK = indexed.slice(0, Math.min(k, indexed.length));
  return {
    values: topK.map((item) => item.val),
    indices: topK.map((item) => item.idx),
  };
}

/**
 * Normalize similarity adjustments.
 * Equivalent to normalize_similarity_adjustments() in recsys.py
 */
export function normalizeSimilarityAdjustments(
  postScores: Array<[number, number]>,
  baseSimilarity: number,
  likeSimilarity: number,
  dislikeSimilarity: number,
): number {
  if (postScores.length === 0) {
    return baseSimilarity;
  }

  const maxScore = Math.max(...postScores.map((p) => p[1]));
  const minScore = Math.min(...postScores.map((p) => p[1]));
  const scoreRange = maxScore - minScore;
  const adjustment = (likeSimilarity - dislikeSimilarity) * (scoreRange / 2);
  return baseSimilarity + adjustment;
}

/**
 * Swap a percentage of recommended posts with random posts.
 * Equivalent to swap_random_posts() in recsys.py
 */
export function swapRandomPosts(
  recPostIds: number[],
  availablePostIds: number[],
  swapPercent: number = 0.1,
): number[] {
  if (availablePostIds.length === 0) return recPostIds;

  const numToSwap = Math.floor(recPostIds.length * swapPercent);
  if (numToSwap === 0) return recPostIds;

  const result = [...recPostIds];

  // Randomly select posts to swap in
  const postsToSwap: number[] = [];
  const available = [...availablePostIds];
  for (let i = 0; i < numToSwap && available.length > 0; i++) {
    const idx = Math.floor(Math.random() * available.length);
    postsToSwap.push(available[idx]);
    available.splice(idx, 1);
  }

  // Randomly select positions to replace
  const positionsToReplace: number[] = [];
  const posAvailable = Array.from({ length: result.length }, (_, i) => i);
  for (let i = 0; i < numToSwap && posAvailable.length > 0; i++) {
    const idx = Math.floor(Math.random() * posAvailable.length);
    positionsToReplace.push(posAvailable[idx]);
    posAvailable.splice(idx, 1);
  }

  for (let i = 0; i < Math.min(postsToSwap.length, positionsToReplace.length); i++) {
    result[positionsToReplace[i]] = postsToSwap[i];
  }

  return result;
}

/**
 * Get post IDs that a user has liked or unliked.
 * Equivalent to get_like_post_id() in recsys.py
 */
export function getLikePostId(
  userId: number,
  action: string,
  traceTable: TraceRecord[],
): number[] {
  const tracePostIds: number[] = [];

  for (const trace of traceTable) {
    if (trace.user_id === userId && trace.action === action) {
      if (trace.info) {
        try {
          const info = JSON.parse(trace.info);
          if (info.post_id) {
            tracePostIds.push(info.post_id);
          }
        } catch {
          // ignore parse errors
        }
      }
      if (trace.post_id !== undefined) {
        tracePostIds.push(trace.post_id);
      }
    }
  }

  // Only take the last 5 liked posts
  if (tracePostIds.length < 5 && tracePostIds.length > 0) {
    while (tracePostIds.length < 5) {
      tracePostIds.push(tracePostIds[tracePostIds.length - 1]);
    }
  } else if (tracePostIds.length > 5) {
    return tracePostIds.slice(-5);
  } else {
    return [0];
  }

  return tracePostIds;
}

/**
 * Get the contents of posts that a user has interacted with.
 * Equivalent to get_trace_contents() in recsys.py
 */
export function getTraceContents(
  userId: number,
  action: string,
  postTable: PostRecord[],
  traceTable: TraceRecord[],
): string[] {
  const tracePostIds = new Set<number>();
  for (const trace of traceTable) {
    if (trace.user_id === userId && trace.action === action && trace.post_id !== undefined) {
      tracePostIds.add(trace.post_id);
    }
  }

  return postTable
    .filter((post) => tracePostIds.has(post.post_id))
    .map((post) => post.content);
}

// ============== Exported global state accessors ==============

export function getUserPreviousPostAll(): Record<number, string[]> {
  return userPreviousPostAll;
}

export function getUserPreviousPost(): Record<number, string> {
  return userPreviousPost;
}

export function getUserProfiles(): string[] {
  return userProfiles;
}

export function getTItems(): Record<number, string> {
  return tItems;
}

export function getUItems(): Record<number, number> {
  return uItems;
}

export function getDateScore(): number[] {
  return dateScore;
}

export function setUserPreviousPostAll(value: Record<number, string[]>): void {
  userPreviousPostAll = value;
}

export function setUserPreviousPost(value: Record<number, string>): void {
  userPreviousPost = value;
}

export function setUserProfiles(value: string[]): void {
  userProfiles = value;
}

export function setTItems(value: Record<number, string>): void {
  tItems = value;
}

export function setUItems(value: Record<number, number>): void {
  uItems = value;
}

export function setDateScore(value: number[]): void {
  dateScore = value;
}