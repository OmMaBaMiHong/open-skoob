// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// 1:1 翻译自 Python wonderwall/social_agent/agent_action.py（763 行）
// SocialAction — agent 侧可执行的社交平台动作集合。
// 每个方法通过 channel 调度到 platform 执行，platform 侧负责 SQL trace 记录。

import { engineTool as aiTool } from '../engine-tool.js';
import { z } from 'zod';
import { BaseAction } from '../simulations/base.js';
import type { Channel } from '../platform/channel.js';
import { ActionType } from '../social_platform/typing.js';

/**
 * SocialAction — 社交平台 agent 动作。
 * 1:1 翻译自 Python SocialAction 类。
 *
 * 每个公开 async 方法对应一种 ActionType，通过 channel 写入 (agentId, message, type)
 * 三元组，platform 侧接收后执行对应的数据库操作并记录 trace。
 */
export class SocialAction extends BaseAction {
  /**
   * @param agentId  agent 的唯一标识
   * @param channel  与 platform 通信的异步消息通道
   */
  constructor(agentId: number, channel: Channel) {
    super(agentId, channel);
  }

  // ------------------------------------------------------------------
  // 核心调度方法 — 1:1 翻译 Python perform_action
  // ------------------------------------------------------------------

  /**
   * 通过 channel 向 platform 发送动作并等待响应。
   * 返回 response 元组的第三个元素（即 platform 的返回结果）。
   */
  override async performAction(message: unknown, type: string): Promise<unknown> {
    const messageId = await this.channel.writeToReceiveQueue([
      this.agentId,
      message,
      type,
    ]);
    const response = await this.channel.readFromSendQueue(messageId);
    return (response.actionInfo as unknown[])[2];
  }

  // ------------------------------------------------------------------
  // 动作方法 — 每个对应一种 ActionType（snake_case → camelCase）
  // ------------------------------------------------------------------

  /**
   * 注册新用户。
   * 返回 { success: boolean, user_id: number }。
   */
  async signUp(userName: string, name: string, bio: string): Promise<unknown> {
    const userMessage = [userName, name, bio];
    return this.performAction(userMessage, ActionType.SIGNUP);
  }

  /**
   * 刷新获取推荐 posts。
   * 返回 { success: boolean, posts: Post[] }。
   */
  async refresh(): Promise<unknown> {
    return this.performAction(null, ActionType.REFRESH);
  }

  /**
   * 跳过本轮不执行任何动作。
   * 应为最常见的动作（40-60% 的轮次）。
   */
  async doNothing(): Promise<Record<string, unknown>> {
    return (await this.performAction(null, ActionType.DO_NOTHING)) as Record<string, unknown>;
  }

  /**
   * 创建新 post。
   * 返回 { success: boolean, post_id: number }。
   */
  async createPost(content: string): Promise<unknown> {
    return this.performAction(content, ActionType.CREATE_POST);
  }

  /**
   * 转发指定 post。
   * 返回 { success: boolean, post_id: number }。
   * 已转发过的 post 会返回失败。
   */
  async repost(postId: number): Promise<unknown> {
    return this.performAction(postId, ActionType.REPOST);
  }

  /**
   * 引用指定 post 并附加评论内容。
   * 返回 { success: boolean, post_id: number }。
   */
  async quotePost(postId: number, quoteContent: string): Promise<unknown> {
    const quoteMessage = [postId, quoteContent];
    return this.performAction(quoteMessage, ActionType.QUOTE_POST);
  }

  /**
   * 点赞指定 post。
   * 返回 { success: boolean, like_id: number }。
   * 已点赞过的 post 会返回失败。
   */
  async likePost(postId: number): Promise<unknown> {
    return this.performAction(postId, ActionType.LIKE_POST);
  }

  /**
   * 取消点赞指定 post。
   * 返回 { success: boolean, like_id: number }。
   */
  async unlikePost(postId: number): Promise<unknown> {
    return this.performAction(postId, ActionType.UNLIKE_POST);
  }

  /**
   * 踩指定 post。
   * 返回 { success: boolean, dislike_id: number }。
   */
  async dislikePost(postId: number): Promise<unknown> {
    return this.performAction(postId, ActionType.DISLIKE_POST);
  }

  /**
   * 取消踩指定 post。
   * 返回 { success: boolean, dislike_id: number }。
   */
  async undoDislikePost(postId: number): Promise<unknown> {
    return this.performAction(postId, ActionType.UNDO_DISLIKE_POST);
  }

  /**
   * 按关键词搜索 posts（匹配 content / post_id / user_id）。
   * 返回 { success: boolean, posts: Post[] }。
   */
  async searchPosts(query: string): Promise<unknown> {
    return this.performAction(query, ActionType.SEARCH_POSTS);
  }

  /**
   * 按关键词搜索用户（匹配 user_name / name / bio / user_id）。
   * 返回 { success: boolean, users: User[] }。
   */
  async searchUser(query: string): Promise<unknown> {
    return this.performAction(query, ActionType.SEARCH_USER);
  }

  /**
   * 关注指定用户。
   * 返回 { success: boolean, follow_id: number }。
   */
  async follow(followeeId: number): Promise<unknown> {
    return this.performAction(followeeId, ActionType.FOLLOW);
  }

  /**
   * 取消关注指定用户。
   * 返回 { success: boolean, follow_id: number }。
   */
  async unfollow(followeeId: number): Promise<unknown> {
    return this.performAction(followeeId, ActionType.UNFOLLOW);
  }

  /**
   * 屏蔽指定用户。
   * 返回 { success: boolean, mute_id: number }。
   */
  async mute(muteeId: number): Promise<unknown> {
    return this.performAction(muteeId, ActionType.MUTE);
  }

  /**
   * 取消屏蔽指定用户。
   * 返回 { success: boolean, mute_id: number }。
   */
  async unmute(muteeId: number): Promise<unknown> {
    return this.performAction(muteeId, ActionType.UNMUTE);
  }

  /**
   * 获取近期热门 posts（按点赞数排序的 top-K）。
   * 返回 { success: boolean, posts: Post[] }。
   */
  async trend(): Promise<unknown> {
    return this.performAction(null, ActionType.TREND);
  }

  /**
   * 在指定 post 下创建评论。
   * 返回 { success: boolean, comment_id: number }。
   */
  async createComment(postId: number, content: string): Promise<unknown> {
    const commentMessage = [postId, content];
    return this.performAction(commentMessage, ActionType.CREATE_COMMENT);
  }

  /**
   * 点赞指定评论。
   * 返回 { success: boolean, comment_like_id: number }。
   */
  async likeComment(commentId: number): Promise<unknown> {
    return this.performAction(commentId, ActionType.LIKE_COMMENT);
  }

  /**
   * 取消点赞指定评论。
   * 返回 { success: boolean, comment_like_id: number }。
   */
  async unlikeComment(commentId: number): Promise<unknown> {
    return this.performAction(commentId, ActionType.UNLIKE_COMMENT);
  }

  /**
   * 踩指定评论。
   * 返回 { success: boolean, comment_dislike_id: number }。
   */
  async dislikeComment(commentId: number): Promise<unknown> {
    return this.performAction(commentId, ActionType.DISLIKE_COMMENT);
  }

  /**
   * 取消踩指定评论。
   * 返回 { success: boolean, comment_dislike_id: number }。
   */
  async undoDislikeComment(commentId: number): Promise<unknown> {
    return this.performAction(commentId, ActionType.UNDO_DISLIKE_COMMENT);
  }

  /**
   * 购买商品。
   * 返回 { success: boolean, product_id: number }。
   */
  async purchaseProduct(productName: string, purchaseNum: number): Promise<unknown> {
    const purchaseMessage = [productName, purchaseNum];
    return this.performAction(purchaseMessage, ActionType.PURCHASE_PRODUCT);
  }

  /**
   * 访谈 agent — 用指定 prompt 向 agent 提问。
   * 返回 { success: boolean, interview_id: string }。
   */
  async interview(prompt: string): Promise<unknown> {
    return this.performAction(prompt, ActionType.INTERVIEW);
  }

  /**
   * 举报指定 post。
   * 返回 { success: boolean, report_id: number }。
   */
  async reportPost(postId: number, reportReason: string): Promise<unknown> {
    const reportMessage = [postId, reportReason];
    return this.performAction(reportMessage, ActionType.REPORT_POST);
  }

  /**
   * 创建新群组。
   * 返回 { success: boolean, group_id: number }。
   */
  async createGroup(groupName: string): Promise<unknown> {
    return this.performAction(groupName, ActionType.CREATE_GROUP);
  }

  /**
   * 加入指定群组。
   * 返回 { success: boolean }。
   */
  async joinGroup(groupId: number): Promise<unknown> {
    return this.performAction(groupId, ActionType.JOIN_GROUP);
  }

  /**
   * 离开指定群组。
   * 返回 { success: boolean }。
   */
  async leaveGroup(groupId: number): Promise<unknown> {
    return this.performAction(groupId, ActionType.LEAVE_GROUP);
  }

  /**
   * 向指定群组发送消息。
   * 返回 { success: boolean, message_id: number }。
   */
  async sendToGroup(groupId: number, message: string): Promise<unknown> {
    return this.performAction([groupId, message], ActionType.SEND_TO_GROUP);
  }

  /**
   * 监听所属群组的消息。
   * 返回 { success: boolean, all_groups, joined_groups, messages }。
   */
  async listenFromGroup(): Promise<unknown> {
    return this.performAction(this.agentId, ActionType.LISTEN_FROM_GROUP);
  }

  // ------------------------------------------------------------------
  // getToolList — 返回 Vercel AI SDK tool() 定义，供 SocialAgent 注入 LLM
  // ------------------------------------------------------------------

  /**
   * 返回所有动作的 Vercel AI SDK tool() 定义字典。
   * 1:1 翻译自 Python get_openai_function_list()，
   * 但使用 Vercel AI SDK 的 tool() + zod schema 替代 CAMEL FunctionTool。
   *
   * tool 名使用 snake_case（与 ActionType 枚举值一致），
   * 这样 LLM 返回的 tool_name 可直接用作 channel 动作类型。
   */
  getToolList(): Record<string, ReturnType<typeof aiTool>> {
    const tools: Record<string, ReturnType<typeof aiTool>> = {};

    // sign_up
    tools[ActionType.SIGNUP] = aiTool({
      description:
        'Sign up a new user with the provided username, name, and bio. ' +
        'Returns { success: boolean, user_id: number }.',
      parameters: z.object({
        user_name: z.string().describe('The username for the new user'),
        name: z.string().describe('The full name of the new user'),
        bio: z.string().describe('A brief biography of the new user'),
      }),
    });

    // refresh
    tools[ActionType.REFRESH] = aiTool({
      description:
        'Refresh to get recommended posts in your feed. ' +
        'Returns { success: boolean, posts: Post[] }.',
      parameters: z.object({}),
    });

    // do_nothing
    tools[ActionType.DO_NOTHING] = aiTool({
      description:
        'Skip this round and do nothing. Choose this when nothing in your ' +
        'feed is worth engaging with — the posts are irrelevant to you, ' +
        'you have nothing new to add, or you just don\'t feel like posting. ' +
        'Real users scroll past most content without interacting. ' +
        'This should be your most common action (40-60% of rounds).',
      parameters: z.object({}),
    });

    // create_post
    tools[ActionType.CREATE_POST] = aiTool({
      description:
        'Create a new post with the given content. ' +
        'Returns { success: boolean, post_id: number }.',
      parameters: z.object({
        content: z.string().describe('The content of the post to be created'),
      }),
    });

    // repost
    tools[ActionType.REPOST] = aiTool({
      description:
        'Repost a specified post. Returns { success, post_id }. ' +
        'Attempting to repost a post you already reposted will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to repost'),
      }),
    });

    // quote_post
    tools[ActionType.QUOTE_POST] = aiTool({
      description:
        'Quote a specified post with your own commentary. ' +
        'Returns { success, post_id }.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to quote'),
        quote_content: z.string().describe('Your commentary on the quoted post'),
      }),
    });

    // like_post
    tools[ActionType.LIKE_POST] = aiTool({
      description:
        'Like a post. Returns { success, like_id }. ' +
        'Attempting to like a post you already liked will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to like'),
      }),
    });

    // unlike_post
    tools[ActionType.UNLIKE_POST] = aiTool({
      description:
        'Remove a like for a post. Returns { success, like_id }. ' +
        'Attempting to unlike a post you haven\'t liked will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to unlike'),
      }),
    });

    // dislike_post
    tools[ActionType.DISLIKE_POST] = aiTool({
      description:
        'Dislike a post. Returns { success, dislike_id }. ' +
        'Attempting to dislike a post you already disliked will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to dislike'),
      }),
    });

    // undo_dislike_post
    tools[ActionType.UNDO_DISLIKE_POST] = aiTool({
      description:
        'Remove a dislike for a post. Returns { success, dislike_id }. ' +
        'Attempting to undo dislike on a post you haven\'t disliked will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to undo dislike'),
      }),
    });

    // search_posts
    tools[ActionType.SEARCH_POSTS] = aiTool({
      description:
        'Search posts by content, post ID, or user ID. ' +
        'Returns { success, posts: Post[] }.',
      parameters: z.object({
        query: z.string().describe('The search query string'),
      }),
    });

    // search_user
    tools[ActionType.SEARCH_USER] = aiTool({
      description:
        'Search users by username, name, bio, or user ID. ' +
        'Returns { success, users: User[] }.',
      parameters: z.object({
        query: z.string().describe('The search query string'),
      }),
    });

    // follow
    tools[ActionType.FOLLOW] = aiTool({
      description:
        'Follow another user. Returns { success, follow_id }.',
      parameters: z.object({
        followee_id: z.number().describe('The user ID of the user to follow'),
      }),
    });

    // unfollow
    tools[ActionType.UNFOLLOW] = aiTool({
      description:
        'Unfollow a user you are currently following. ' +
        'Returns { success, follow_id }.',
      parameters: z.object({
        followee_id: z.number().describe('The user ID of the user to unfollow'),
      }),
    });

    // mute
    tools[ActionType.MUTE] = aiTool({
      description:
        'Mute a user so their posts no longer appear in your feed. ' +
        'Returns { success, mute_id }.',
      parameters: z.object({
        mutee_id: z.number().describe('The user ID of the user to mute'),
      }),
    });

    // unmute
    tools[ActionType.UNMUTE] = aiTool({
      description:
        'Unmute a previously muted user. Returns { success, mute_id }.',
      parameters: z.object({
        mutee_id: z.number().describe('The user ID of the user to unmute'),
      }),
    });

    // trend
    tools[ActionType.TREND] = aiTool({
      description:
        'Fetch the trending posts (most liked) within a recent time period. ' +
        'Returns { success, posts: Post[] }.',
      parameters: z.object({}),
    });

    // create_comment
    tools[ActionType.CREATE_COMMENT] = aiTool({
      description:
        'Create a comment on a post. Returns { success, comment_id }. ' +
        'post_id MUST be taken from the post_id field of a post in your feed — never invent it; commenting without a valid post_id fails.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to comment on (must come from a post in your feed)'),
        content: z.string().describe('The content of your comment'),
      }),
    });

    // like_comment
    tools[ActionType.LIKE_COMMENT] = aiTool({
      description:
        'Like a comment. Returns { success, comment_like_id }. ' +
        'Attempting to like a comment you already liked will fail.',
      parameters: z.object({
        comment_id: z.number().describe('The ID of the comment to like'),
      }),
    });

    // unlike_comment
    tools[ActionType.UNLIKE_COMMENT] = aiTool({
      description:
        'Remove a like from a comment. Returns { success, comment_like_id }.',
      parameters: z.object({
        comment_id: z.number().describe('The ID of the comment to unlike'),
      }),
    });

    // dislike_comment
    tools[ActionType.DISLIKE_COMMENT] = aiTool({
      description:
        'Dislike a comment. Returns { success, comment_dislike_id }. ' +
        'Attempting to dislike a comment you already disliked will fail.',
      parameters: z.object({
        comment_id: z.number().describe('The ID of the comment to dislike'),
      }),
    });

    // undo_dislike_comment
    tools[ActionType.UNDO_DISLIKE_COMMENT] = aiTool({
      description:
        'Remove a dislike from a comment. ' +
        'Returns { success, comment_dislike_id }.',
      parameters: z.object({
        comment_id: z.number().describe('The ID of the comment to undo dislike'),
      }),
    });

    // purchase_product
    tools[ActionType.PURCHASE_PRODUCT] = aiTool({
      description: 'Purchase a product from the platform marketplace. ' +
        'Returns { success, product_id }.',
      parameters: z.object({
        product_name: z.string().describe('The name of the product to purchase'),
        purchase_num: z.number().describe('The quantity to purchase'),
      }),
    });

    // interview
    tools[ActionType.INTERVIEW] = aiTool({
      description:
        'Interview an agent with the given prompt question. ' +
        'Returns { success, interview_id }.',
      parameters: z.object({
        prompt: z.string().describe('The interview question or prompt to ask'),
      }),
    });

    // report_post
    tools[ActionType.REPORT_POST] = aiTool({
      description:
        'Report a post for violating platform rules. ' +
        'Returns { success, report_id }. ' +
        'Attempting to report a post you already reported will fail.',
      parameters: z.object({
        post_id: z.number().describe('The ID of the post to report'),
        report_reason: z.string().describe('The reason for reporting'),
      }),
    });

    // create_group
    tools[ActionType.CREATE_GROUP] = aiTool({
      description:
        'Create a new group chat on the platform. ' +
        'Returns { success, group_id }.',
      parameters: z.object({
        group_name: z.string().describe('The name of the group to create'),
      }),
    });

    // join_group
    tools[ActionType.JOIN_GROUP] = aiTool({
      description: 'Join an existing group chat. Returns { success }.',
      parameters: z.object({
        group_id: z.number().describe('The ID of the group to join'),
      }),
    });

    // leave_group
    tools[ActionType.LEAVE_GROUP] = aiTool({
      description:
        'Leave a group chat you are currently in. Returns { success }.',
      parameters: z.object({
        group_id: z.number().describe('The ID of the group to leave'),
      }),
    });

    // send_to_group
    tools[ActionType.SEND_TO_GROUP] = aiTool({
      description:
        'Send a message to a group chat you are a member of. ' +
        'Returns { success, message_id }.',
      parameters: z.object({
        group_id: z.number().describe('The ID of the target group'),
        message: z.string().describe('The content of the message to send'),
      }),
    });

    // listen_from_group — 无 LLM 入参（使用 agent_id），但保留以保持工具列表完整
    tools[ActionType.LISTEN_FROM_GROUP] = aiTool({
      description:
        'Listen for messages from groups you have joined. ' +
        'Returns { success, all_groups, joined_groups, messages }.',
      parameters: z.object({}),
    });

    return tools;
  }
}
