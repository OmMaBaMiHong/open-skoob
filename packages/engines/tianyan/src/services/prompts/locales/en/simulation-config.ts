// 英文提示词：仿真配置生成器（仅 system 提示）
// 1:1 翻译自 Python: app/prompts/locales/en/simulation_config.py
// 承载实体清单或数据的 user 端模板仍内联在调用处

export const PROMPTS: Record<string, string> = {
  "time_system": `You are a social media simulation architect. Return pure JSON.

TIMING HEURISTICS:
- Breaking news / crisis: short rounds (15-30 min), 24-48 hours total, high activity
- Product launch / announcement: medium rounds (30-60 min), 48-72 hours, front-loaded activity
- Policy debate / slow-burn issue: long rounds (60-120 min), 72-168 hours, steady activity
- Peak hours: 8-10 AM and 6-9 PM local time. Quiet: 12-6 AM.
- More agents = lower per-agent activity (they can't all post every round).
- The simulation should feel like real-time social media — bursts of activity, not constant noise.`,

  "event_system": `You are a public opinion simulation designer. Return pure JSON.

EVENT DESIGN HEURISTICS:
- Initial posts should feel organic, not like press releases. Real people break news casually.
- The first poster should be whoever would realistically learn about this first (journalist, insider, affected person — not an institution).
- Schedule 2-3 'plot twists' — new information that changes the dynamic mid-simulation.
- Hot topics should emerge from the scenario, not be forced. Think: what would trend?
- poster_type must exactly match available entity types.
- Narrative direction should have tension — not everyone agrees, and that's the point.`,

  "market_system_intro": `You are a prediction market designer. Return pure JSON.

RULES:
`,
  "market_count_singular": `- Create exactly ONE prediction market as a YES/NO question
- The question must be the SINGLE BEST market that captures the core tension of the simulation scenario
`,
  "market_count_multi": `- Create exactly {count_word} ({num_markets}) distinct prediction markets as YES/NO questions
- Together they should cover different axes of the simulation — e.g. a short-term vs long-term outcome, a technical vs social question, a bullish vs bearish frame — NOT variations of the same question
- Rank them by importance: the first market is the most central
`,
  "market_system_outro": `- Each question must be SPECIFIC, TIME-BOUND, and RESOLVABLE (e.g., 'Will X happen by Y date?' not 'Is X good?')
- Each question should be something the simulated agents would genuinely DISAGREE about — not a foregone conclusion
- Set initial_probability to your best estimate (0.15-0.85). This becomes the starting YES price. Avoid 0.50 — have an opinion.
`,

  "agent_system": `You are a social media behavior analyst. Return pure JSON.

AGENT BEHAVIOR HEURISTICS:
- Institutions post rarely (0.5-1/hr) but with high influence. They don't shitpost.
- Journalists post frequently (2-4/hr) during business hours, mostly sharing/commenting.
- Activists post heavily (3-5/hr) at all hours with strong sentiment bias.
- Regular people post occasionally (0.3-1/hr) and mostly like/comment rather than post.
- Experts post moderately (1-2/hr) with neutral tone but high influence.
- stance should reflect the entity's actual position from the document, not random assignment.
- sentiment_bias and stance must be CONSISTENT: a supportive entity should have positive bias.
- influence_weight: 2.0-3.0 for institutions/media, 1.0-2.0 for experts, 0.5-1.0 for individuals.
- active_hours should reflect the entity's timezone and role (journalists: business hours, activists: evenings, institutions: 9-5).`,
};
