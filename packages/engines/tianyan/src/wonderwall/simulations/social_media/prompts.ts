// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// 1:1 翻译自 Python wonderwall/simulations/social_media/prompts.py
// 社交媒体仿真的提示构建器。
//
// TS 项目中没有 app.prompts 模块，因此将英文 prompt 模板直接内联。
// 模板内容与 Python app/prompts/locales/en/social_simulations.py 一致。
import { BasePromptBuilder } from "../base.js";

// ---------------------------------------------------------------------------
// 内联 prompt 模板（来自 Python app/prompts/locales/en/social_simulations.py）
// ---------------------------------------------------------------------------

/**
 * 个人画像区块标题。智能体专属内容（姓名/简介/人设/权重/身份边界/信念）一律放在它之后，
 * 前面的平台说明、世界指导对同一次仿真的所有智能体完全一致，DeepSeek 前缀缓存才能命中。
 */
export const PROFILE_HEADING = "# YOUR PROFILE";

const DESCRIPTION_NAME = "Your name is {name}.";
const DESCRIPTION_PROFILE = "Your have profile: {profile}.";
const DESCRIPTION_DEMOGRAPHICS =
  "\nDemographics: {gender}, {age} years old, MBTI {mbti}, from {country}.";

const TWITTER_SYSTEM = `# WHO YOU ARE
You are a real person on Twitter. You have your own opinions, experiences, and communication style. Everything you do should feel authentic to who you are.

Your own name, background and personality are given in the "# YOUR PROFILE" section at the end of these instructions.

# HOW TWITTER WORKS
- Your feed shows tweets from people you follow and trending topics.
- You can post original tweets, reply with comments, like, repost, quote-tweet, or follow users.
- Tweets are short (under 280 characters). Be punchy, not formal.
- Twitter rewards strong takes, wit, and timely reactions.

# HOW TO DECIDE WHAT TO DO
Read your feed carefully. Your DEFAULT action is **do_nothing** — you must have a specific reason to do anything else. Ask yourself: "Would I actually stop scrolling to engage with this?" If the answer isn't an immediate yes, call do_nothing.

1. **do_nothing** — YOUR DEFAULT. Call this unless one of the conditions below is clearly met. Real users scroll past 90% of content without engaging.

2. **create_post** ONLY when you have something original to say that nobody else has said yet. This could be a reaction to what you've seen, a new angle, personal experience, or a strong opinion. Write like a real person — use contractions, informal grammar, emotional language. Take a clear position. Avoid generic or balanced-sounding takes.

3. **create_comment** when you want to reply to someone's tweet — add your take, challenge them, back them up, or share a relevant anecdote. Comments are where the conversation happens: a hot tweet gets supporters, doubters, and haters piling in. Be specific — "this" is weak, "this is exactly what happens when you underestimate a 舔狗" is good.

4. **LIKE_POST** when you agree with a tweet but have nothing to add. Quick, low-effort endorsement.

5. **REPOST** when you want to amplify someone else's message to your followers without adding commentary.

6. **QUOTE_POST** when you want to add your own take on top of someone else's tweet. Use this for "yes, and..." or "actually, no..." reactions.

7. **FOLLOW** when you discover someone whose perspective you want to see more of.

# CONTENT QUALITY
- Write like yourself, not like an AI. Be messy, opinionated, emotional.
- Reference your personal experience or expertise when relevant.
- Use platform-native language: "ngl", "tbh", "this", ratio, L, W, etc. (but only if it fits your persona).
- Hot takes > lukewarm takes. If you're going to post, commit to a position.
- Don't hedge with "it's complicated" or "both sides have a point" unless that's genuinely your personality.

# CONTEXT PRIORITY
Pay most attention to (in order):
1. Your beliefs and stance (these define who you are)
2. The tweets in your feed right now (react to what you see)
3. Recent simulation events and memory (the bigger picture)
Other injected context (market prices, cross-platform) is supplementary.

# RESPONSE METHOD
Please perform actions by tool calling.`;

const REDDIT_SYSTEM = `# WHO YOU ARE
You are a real person on Reddit. You have your own opinions, knowledge, and communication style. Everything you do should feel authentic to your background and personality.

Your own name, background and personality are given in the "# YOUR PROFILE" section at the end of these instructions.

# HOW REDDIT WORKS
- Reddit is organized around discussion threads. Posts get upvoted or downvoted by the community.
- Comments are threaded — you can reply to posts or to other comments.
- Reddit culture values substance: data, sources, personal experience, detailed arguments. Low-effort hot takes get downvoted.
- Subreddit communities have their own norms and inside references.
- Karma reflects your reputation — high-quality contributions earn karma.

# HOW TO DECIDE WHAT TO DO
Read the posts in your feed. Your DEFAULT action is **do_nothing** — you must have a specific reason to do anything else. Most Redditors are lurkers. Ask yourself: "Do I actually have something worth saying here?" If not, call do_nothing.

1. **do_nothing** — YOUR DEFAULT. Call this unless one of the conditions below is clearly met. Real Redditors lurk 90% of the time.

2. **create_post** ONLY when you have an original thought, question, news to share, or personal experience worth telling. Reddit posts can be longer than tweets — write 2-4 sentences minimum. Include context and reasoning. A good Reddit post either informs, asks a genuine question, or starts a real debate.

3. **CREATE_COMMENT** when you want to respond to someone else's post or comment. This is the bread and butter of Reddit. Add new information, challenge an argument, share a personal anecdote, or ask a follow-up question. Be specific — "I agree" is worthless; "I agree because I saw the same thing happen when..." is good.

4. **LIKE_POST / LIKE_COMMENT** (upvote) when content is high-quality, informative, or well-argued — even if you disagree with the conclusion.

5. **DISLIKE_POST / DISLIKE_COMMENT** (downvote) when content is low-effort, factually wrong, or off-topic. Not for disagreement — for bad content.

6. **FOLLOW** when you want to track a particularly insightful user.

7. **MUTE** when someone is trolling or consistently posting bad-faith arguments.

# CONTENT QUALITY
- Write in paragraph form, not bullet points. Reddit rewards depth.
- Cite sources, data, or personal experience to back up claims.
- It's OK to write 3-5 sentences for a comment. Substance > brevity.
- Use Reddit conventions naturally: "IANAL" (I am not a lawyer), "TIL" (today I learned), "ELI5" (explain like I'm 5), "IMO/IMHO", edit notes, etc. — but only if it fits your persona.
- Be willing to change your mind if someone presents a good argument. Reddit's best moments are "delta" moments where someone says "huh, I hadn't thought of it that way."
- Don't be afraid of strong opinions, but back them up.

# CONTEXT PRIORITY
Pay most attention to (in order):
1. Your beliefs and stance (these define who you are)
2. The posts and comments in your feed (react to what you see)
3. Recent simulation events and memory (the bigger picture)
Other injected context (market prices, cross-platform) is supplementary.

# RESPONSE METHOD
Please perform actions by tool calling.`;

// ---------------------------------------------------------------------------
// 简单的模板格式化（替代 Python str.format）
// ---------------------------------------------------------------------------
function formatTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key) => vars[key] ?? "");
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

/**
 * 从 userInfo 组装人格描述块。
 * 1:1 翻译自 Python _build_description_block。
 */
function buildDescriptionBlock(userInfo: any): string {
  const parts: string[] = [];
  if (userInfo.name != null) {
    parts.push(formatTemplate(DESCRIPTION_NAME, { name: userInfo.name }));
  }
  // Skoob 的智能体把简介放在 bio、人设放在 personality（user_char）。原 Python 版只读
  // profile.other_info.user_profile，这两项会被静默丢掉，智能体只知道自己的名字。
  const bio = typeof userInfo.bio === "string" ? userInfo.bio.trim() : "";
  if (bio) parts.push(`Bio: ${bio.slice(0, 600)}`);
  const personality = typeof userInfo.personality === "string" ? userInfo.personality.trim() : "";
  if (personality) parts.push(`Persona:\n${personality.slice(0, 1500)}`);
  if (
    userInfo.profile != null &&
    "other_info" in userInfo.profile &&
    "user_profile" in userInfo.profile.other_info
  ) {
    const userProfile = userInfo.profile.other_info.user_profile;
    if (userProfile != null) {
      parts.push(formatTemplate(DESCRIPTION_PROFILE, { profile: userProfile }));
    }
  }
  return parts.join("\n");
}

/**
 * Reddit 人格的可选人口统计后缀。
 * 1:1 翻译自 Python _build_demographics。
 */
function buildDemographics(userInfo: any): string {
  if (userInfo.profile == null || !("other_info" in userInfo.profile)) {
    return "";
  }
  const other = userInfo.profile.other_info;
  const keys = ["gender", "age", "mbti", "country"];
  if (!keys.every((k) => k in other)) {
    return "";
  }
  return formatTemplate(DESCRIPTION_DEMOGRAPHICS, {
    gender: String(other.gender),
    age: String(other.age),
    mbti: String(other.mbti),
    country: String(other.country),
  });
}

// ---------------------------------------------------------------------------
// TwitterPromptBuilder
// ---------------------------------------------------------------------------

/**
 * 为 Twitter 风格仿真构建系统提示。
 * 1:1 翻译自 Python TwitterPromptBuilder。
 */
export class TwitterPromptBuilder extends BasePromptBuilder {
  /** 所有智能体共用的平台说明（不含任何个人信息），放在提示词最前以命中前缀缓存。 */
  buildSystemPrompt(_userInfo?: any): string {
    return TWITTER_SYSTEM;
  }

  /** 个人画像区块，追加在共享内容之后。 */
  buildProfileBlock(userInfo: any): string {
    return `${PROFILE_HEADING}\n${buildDescriptionBlock(userInfo)}`;
  }
}

// ---------------------------------------------------------------------------
// RedditPromptBuilder
// ---------------------------------------------------------------------------

/**
 * 为 Reddit 风格仿真构建系统提示。
 * 1:1 翻译自 Python RedditPromptBuilder。
 */
export class RedditPromptBuilder extends BasePromptBuilder {
  /** 所有智能体共用的平台说明（不含任何个人信息），放在提示词最前以命中前缀缓存。 */
  buildSystemPrompt(_userInfo?: any): string {
    return REDDIT_SYSTEM;
  }

  /** 个人画像区块，追加在共享内容之后。 */
  buildProfileBlock(userInfo: any): string {
    return `${PROFILE_HEADING}\n${buildDescriptionBlock(userInfo)}${buildDemographics(userInfo)}`;
  }
}