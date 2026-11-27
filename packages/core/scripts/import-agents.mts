/**
 * 存量智能体导入 —— 三处旧存储 → PG 名册（Phase 1.2）。
 *
 * 来源与优先级：
 *   1. books/<id>/story/tianyan/agent_cards.json  每本书的画像（**最全**）
 *   2. .skoob/character-cards.db                  天魔采集的公共卡（SQLite）
 *   3. .skoob/user-agent.json                     账号自己的创作化身
 *
 * 为什么不从 Neo4j 导：实测图谱是 agent_cards.json 的**子集**且会滞后
 * （「记忆猎手」JSON 里 15 张、图谱里 0 张）——图谱是从这些源写出去的，
 * 没有独有数据。从子集导等于自愿丢东西。
 *
 * 幂等：uid 由 (origin, name) 确定性派生，重跑只会更新不会造出两份；
 * 且 upsert 是「增强不抹除」，所以重跑也不会把已有画像清空。
 *
 * 用法：
 *   npm run db:import-agents -- --dry     # 只统计，不写库
 *   npm run db:import-agents              # 真的写
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closePool, getPool } from "../src/db/pool.js";
import {
  upsertAgent, bindAgentToBook, setAgentParent, agentUid,
  type AgentUpsertInput, type AgentKind,
} from "../src/db/agent-store.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dry = process.argv.includes("--dry");

/* ── .env（与迁移 CLI 同一套语义） ── */
function loadRootEnv(): void {
  const envPath = join(REPO_ROOT, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
loadRootEnv();

const url = process.env.SKOOB_DATABASE_URL?.trim();
if (!url) {
  console.error("未配置 SKOOB_DATABASE_URL。");
  process.exit(1);
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** 权重：新字段 plot_weight 优先，回落到历史别名 plot_participation。 */
const weightOf = (c: Record<string, unknown>): number | undefined =>
  num(c.plot_weight) ?? num(c.plot_participation);

const KINDS = new Set<AgentKind>([
  "character", "organization", "faction", "artifact", "ability", "creature", "concept",
]);
const asKind = (v: unknown): AgentKind | undefined => {
  const s = str(v);
  return KINDS.has(s as AgentKind) ? (s as AgentKind) : undefined;
};

interface Pending {
  readonly input: AgentUpsertInput;
  /** 要挂到哪本书（agent_cards.json 来的都要挂）。 */
  readonly bookId?: string;
}

/* ── 1. 每本书的 agent_cards.json ── */

function collectBookCards(): Pending[] {
  const booksDir = join(REPO_ROOT, "books");
  if (!existsSync(booksDir)) return [];
  const out: Pending[] = [];

  for (const bookId of readdirSync(booksDir)) {
    const path = join(booksDir, bookId, "story", "tianyan", "agent_cards.json");
    if (!existsSync(path)) continue;
    let cards: unknown;
    try {
      cards = JSON.parse(readFileSync(path, "utf-8"));
    } catch {
      console.warn(`⚠ ${bookId}/agent_cards.json 解析失败，跳过`);
      continue;
    }
    if (!Array.isArray(cards)) continue;

    for (const raw of cards) {
      if (!raw || typeof raw !== "object") continue;
      const c = raw as Record<string, unknown>;
      const name = str(c.name);
      if (!name) continue;
      out.push({
        bookId,
        input: {
          name,
          origin: `book:${bookId}`,
          // 历史别名：老档案里分类可能存在 agent_type、权重存在 plot_participation
          ...(asKind(c.kind) ? { kind: asKind(c.kind)! } : {}),
          agentType: str(c.type) || str(c.agent_type),
          tier: str(c.tier),
          ...(weightOf(c) !== undefined ? { plotWeight: weightOf(c)! } : {}),
          persona: str(c.persona),
          // content 是老字段，只有它有内容时拿来兜 bio
          bio: str(c.bio) || str(c.content),
          appearance: str(c.appearance),
          goal: str(c.goal),
          conflict: str(c.conflict),
          abilities: str(c.abilities),
          relationships: str(c.relationships),
          growth: str(c.growth),
          behavior: str(c.behavior),
          flowTags: Array.isArray(c.flow_tags)
            ? c.flow_tags.filter((t): t is string => typeof t === "string")
            : [],
          ...(str(c.fromTemplate) ? { fromTemplate: str(c.fromTemplate) } : {}),
        },
      });
    }
  }
  return out;
}

/* ── 2. character-cards.db（天魔采集的公共卡） ── */

interface CardRow {
  id: string; name: string; kind: string; persona: string; bio: string;
  agentType: string | null; plotParticipation: number | null; tagsJson: string | null;
  origin: string; status: string | null; parentId: string | null; fromTemplate: string | null;
}

function collectSqliteCards(): { pending: Pending[]; parents: Map<string, string> } {
  const path = join(REPO_ROOT, ".skoob", "character-cards.db");
  const parents = new Map<string, string>();   // 旧 cardId → 新 uid
  if (!existsSync(path)) return { pending: [], parents };

  const db = new DatabaseSync(path, { readOnly: true });
  let rows: CardRow[] = [];
  try {
    rows = db.prepare("SELECT * FROM character_cards").all() as unknown as CardRow[];
  } catch {
    return { pending: [], parents };
  } finally {
    db.close();
  }

  const pending: Pending[] = [];
  for (const r of rows) {
    const name = str(r.name);
    if (!name) continue;
    const origin = str(r.origin) || "tianmo";
    parents.set(r.id, agentUid(origin, name));

    let tags: string[] = [];
    try {
      const parsed = r.tagsJson ? JSON.parse(r.tagsJson) : [];
      if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
    } catch { /* 标签坏了不影响这张卡本身 */ }

    pending.push({
      input: {
        name,
        origin,
        ...(asKind(r.kind) ? { kind: asKind(r.kind)! } : {}),
        agentType: str(r.agentType),
        ...(r.plotParticipation !== null ? { plotWeight: r.plotParticipation } : {}),
        persona: str(r.persona),
        bio: str(r.bio),
        flowTags: tags,
        ...(r.status === "draft" ? { status: "draft" as const } : {}),
        ...(str(r.fromTemplate) ? { fromTemplate: str(r.fromTemplate) } : {}),
      },
    });
  }
  return { pending, parents };
}

/** 派生链要等父卡先入库，所以单独走一遍（只有 SQLite 那批有 parentId）。 */
function collectSqliteParentLinks(parents: ReadonlyMap<string, string>): Array<{ uid: string; parentUid: string }> {
  const path = join(REPO_ROOT, ".skoob", "character-cards.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT id, name, origin, parentId FROM character_cards WHERE parentId IS NOT NULL AND parentId <> ''",
    ).all() as unknown as Array<{ id: string; name: string; origin: string; parentId: string }>;
    const links: Array<{ uid: string; parentUid: string }> = [];
    for (const r of rows) {
      const parentUid = parents.get(r.parentId);
      if (!parentUid) continue;          // 父卡不在库里（历史脏数据），链断了就断了，不编
      links.push({ uid: agentUid(str(r.origin) || "tianmo", str(r.name)), parentUid });
    }
    return links;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/* ── 3. user-agent.json（账号化身） ── */

function collectUserAgent(): Pending[] {
  const path = join(REPO_ROOT, ".skoob", "user-agent.json");
  if (!existsSync(path)) return [];
  try {
    const c = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    const name = str(c.name);
    if (!name) return [];
    return [{
      input: {
        name,
        origin: "user",
        kind: "character",
        // 账号化身默认近主角（沿用 user-agent.json 的 plotParticipation 语义）
        ...(num(c.plotParticipation) !== undefined ? { plotWeight: num(c.plotParticipation)! } : {}),
        persona: str(c.persona),
        bio: str(c.bio),
        // 引导风格没有对应字段，并进 behavior——它描述的正是「怎么参与剧情」
        behavior: str(c.style),
        ...(str(c.owner) ? { ownerUserId: str(c.owner) } : {}),
        ...(c.enabled === false ? { status: "draft" as const } : {}),
      },
    }];
  } catch {
    return [];
  }
}

/* ── 主流程 ── */

async function main(): Promise<void> {
  // 不自己建池：`getPool()` 是惰性的，.env 已在上面加载好，它读到的就是对的连接串。
  if (!getPool()) throw new Error("拿不到数据库连接池。");

  const bookCards = collectBookCards();
  const { pending: sqliteCards, parents } = collectSqliteCards();
  const userCards = collectUserAgent();
  const all = [...bookCards, ...sqliteCards, ...userCards];

  console.log(
    `待导入：书内画像 ${bookCards.length} · 公共卡 ${sqliteCards.length} · 账号化身 ${userCards.length}`
    + `　合计 ${all.length}`,
  );
  if (dry) {
    const books = new Set(bookCards.map((p) => p.bookId).filter(Boolean));
    console.log(`（--dry，不写库）涉及 ${books.size} 本书：${[...books].join("、")}`);
    return;
  }

  let ok = 0;
  let bound = 0;
  const failed: string[] = [];
  for (const p of all) {
    try {
      const rec = await upsertAgent(p.input);
      ok += 1;
      if (p.bookId) {
        await bindAgentToBook({ uid: rec.uid, bookId: p.bookId, role: "cast" });
        bound += 1;
      }
    } catch (error) {
      failed.push(`${p.input.origin}/${p.input.name}: ${(error as Error).message}`);
    }
  }

  // 派生链最后补：父卡这时都已入库。链断了（父卡是历史脏数据）就跳过，不编一条出来。
  let linked = 0;
  for (const link of collectSqliteParentLinks(parents)) {
    try {
      await setAgentParent(link.uid, link.parentUid);
      linked += 1;
    } catch {
      // 单条派生链接不上不影响别的
    }
  }

  console.log(`已导入 ${ok} 张，绑定到书 ${bound} 条${linked ? `，派生链 ${linked} 条` : ""}`);
  if (failed.length > 0) {
    console.warn(`失败 ${failed.length} 张：`);
    for (const f of failed.slice(0, 10)) console.warn(`  - ${f}`);
  }
}

main()
  .then(() => closePool())
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    await closePool().catch(() => undefined);
    process.exit(1);
  });
