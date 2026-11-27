// Product Hunt 每日榜:配置 PRODUCTHUNT_API_TOKEN 时走官方 GraphQL(洛杉矶当日),否则/失败降级官方 RSS。
import type { HotboardItem } from "../types.js";
import { fetchHotboardRss } from "../rss.js";

const FEED_URL = "https://www.producthunt.com/feed";
const GRAPHQL_URL = "https://api.producthunt.com/v2/api/graphql";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const TIMEOUT_MS = 10_000;

interface ProductHuntPostNode {
  id?: string;
  name?: string;
  tagline?: string;
  votesCount?: number;
  url?: string;
  slug?: string;
}

interface ProductHuntGraphQLResponse {
  data?: {
    posts?: {
      edges?: ReadonlyArray<{ node?: ProductHuntPostNode }>;
    };
  };
}

/** 洛杉矶时区当日零点的 ISO 串(替代 newsnow 的 dayjs tz 插件)。 */
function losAngelesDayStartIso(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const offset = value("timeZoneName").replace("GMT", "") || "+00:00";
  return `${value("year")}-${value("month")}-${value("day")}T00:00:00.000${offset}`;
}

async function fetchFromGraphql(apiToken: string): Promise<ReadonlyArray<HotboardItem>> {
  const query = `
    query($postedAfter: DateTime!) {
      posts(first: 30, order: RANKING, postedAfter: $postedAfter) {
        edges {
          node {
            id
            name
            tagline
            votesCount
            url
            slug
          }
        }
      }
    }
  `;
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "user-agent": USER_AGENT,
      "authorization": `Bearer ${apiToken}`,
      "content-type": "application/json",
      "accept": "application/json",
    },
    body: JSON.stringify({ query, variables: { postedAfter: losAngelesDayStartIso() } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  const payload = await response.json() as ProductHuntGraphQLResponse;
  const posts = (payload.data?.posts?.edges ?? [])
    .map((edge) => edge.node)
    .filter((node): node is ProductHuntPostNode & { id: string; name: string } => Boolean(node?.id && node?.name))
    .map((node) => ({
      id: node.id,
      title: node.name,
      url: node.url || `https://www.producthunt.com/posts/${node.slug}`,
      heat: node.votesCount || 0,
      heatLabel: ` △︎ ${node.votesCount || 0}`,
      ...(node.tagline ? { summary: node.tagline } : {}),
    }));
  return posts.length > 0 ? posts : fetchHotboardRss(FEED_URL);
}

export const producthuntHotboard = async (): Promise<ReadonlyArray<HotboardItem>> => {
  const apiToken = process.env.PRODUCTHUNT_API_TOKEN;
  if (!apiToken) return fetchHotboardRss(FEED_URL);
  try {
    return await fetchFromGraphql(apiToken);
  } catch {
    return fetchHotboardRss(FEED_URL);
  }
};
