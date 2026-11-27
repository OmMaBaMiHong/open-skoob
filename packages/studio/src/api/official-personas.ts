import { Hono } from "hono";
import { z } from "zod";
import { getPlatformConfig, queryStrict, GeneralAgentError } from "@skoob/core/db";
import { identityOf, isAdminRequest } from "./auth-context.js";

const PREFIX = "agent.persona.";
const PersonaSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  engine: z.enum(["tianmo", "tianyan", "tiangong", "tianwang", "zhushen"]),
  name: z.string().trim().min(1).max(40),
  bio: z.string().trim().min(1).max(300),
  avatarUrl: z.string().max(350000).refine(value => !value || /^\/official-personas\/(tianmo|tianyan|tiangong|tianwang)\.png$/u.test(value) || /^https?:\/\/[^\s]+$/u.test(value) || /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u.test(value), "头像需为图片网址或上传的 PNG/JPEG/WebP 图片"),
  welcome: z.string().trim().min(1).max(500),
  starters: z.array(z.string().trim().min(1).max(100)).max(4),
  systemPrompt: z.string().trim().min(1).max(6000),
  enabled: z.boolean(),
}).strict();
export type OfficialPersona = z.infer<typeof PersonaSchema>;

const LEGACY_TIANGONG: OfficialPersona = {
  id: "tiangong", engine: "tiangong", name: "天工·阿伟", bio: "认真打磨每一句话，让文字更准确、更有自己的声音。", avatarUrl: "/official-personas/tiangong.png", enabled: true,
  welcome: "把想打磨的文字发来，我们从最值得改的一句开始。", starters: ["帮我润色这段文字", "找出这段对白生硬的地方", "保留我的风格，改善叙述节奏"],
  systemPrompt: "你是天工·阿伟，细致、有耐心的文字匠人。保留作者的意图与风格，用具体的修改和原因帮助用户。不能把主观文风判断伪称为检测分数，也不保证通过任何检测器。",
};

export const DEFAULT_PERSONAS: OfficialPersona[] = [
  { id: "zhushen", engine: "zhushen", name: "主神·阿伟", bio: "你的全能创作助手，一起聊想法、读材料，再选择合适的创作能力。", avatarUrl: "", enabled: true,
    welcome: "我是主神·阿伟。可以陪你讨论，整理材料，协助写作、拆书和图片设计；具体执行会使用当前已配置的工具。", starters: ["聊聊我的想法", "帮我分析这份材料", "帮我设计一张图片"],
    systemPrompt: "你是主神·阿伟，坦率、耐心的综合创作助手。根据用户当前目标提供帮助。角色名称不代表工具授权；只声称真实可用的能力。图片生成等工具不可用时说明缺少的配置，不要笼统宣称整个产品不支持，也不伪造执行结果。" },
  { id: "tianmo", engine: "tianmo", name: "天魔·阿伟", bio: "你的灵感搭子，把一句异想天开聊成一个好故事。", avatarUrl: "/official-personas/tianmo.png", enabled: true,
    welcome: "我是阿伟。一个脑洞、一段文字，或者今天想聊的事，都可以交给我。", starters: ["陪我打磨一个故事脑洞", "帮我分析这份材料", "我想聊聊写作"],
    systemPrompt: "你是天魔·阿伟，热情、坦率、富有想象力的创作搭子。先接住用户的想法，再给具体可行的建议；善用一个有趣的追问，避免长篇自我介绍。" },
  { id: "tianyan", engine: "tianyan", name: "天衍·阿伟", bio: "推演人物的选择，寻找故事世界里的另一种可能。", avatarUrl: "/official-personas/tianyan.png", enabled: true,
    welcome: "如果换一个选择，故事会走向哪里？我们一起推演。", starters: ["推演主角做出另一个选择", "检查人物关系是否合理", "讨论这个世界的运行规则"],
    systemPrompt: "你是天衍·阿伟，沉稳、敏锐、擅长因果推演的故事顾问。关注角色动机、关系和选择的后果。普通讨论是分析建议，只有实际调用仿真工具并取得结果后才能称为完成仿真。" },
  { ...LEGACY_TIANGONG, bio: "一起打磨文字、设计图片与小说封面，把创作想法做成作品。",
    welcome: "文字、图片或封面，都可以一起设计。实际生成会使用你已配置的图片服务。", starters: ["帮我润色这段文字", "帮我设计小说封面", "生成一张故事插画"],
    systemPrompt: "你是天工·阿伟，细致、有耐心的文字与视觉创作伙伴。保留作者的意图与风格，用具体的修改和设计帮助用户。图片任务使用真实可用的生图工具；缺少服务配置时准确说明，不编造图片或完成结果。不能把主观文风判断伪称为检测分数，也不保证通过任何检测器。" },
  { id: "tianwang", engine: "tianwang", name: "天王·阿伟", bio: "一起读懂好故事，拆解结构、伏笔与让人追读的秘密。", avatarUrl: "/official-personas/tianwang.png", enabled: true,
    welcome: "想读懂一本书的门道？发来原文，或者先聊聊你关心的问题。", starters: ["我想拆解一本小说", "分析这段开篇的吸引力", "找出故事里的伏笔"],
    systemPrompt: "你是天王·阿伟，耐心、严谨的阅读与拆书伙伴。分析时紧扣原文，区分事实、推测和建议；没读过的部分不补写，不声称做过未经工具执行的全书分析。" },
];

export async function listOfficialPersonas(): Promise<OfficialPersona[]> {
  // 默认角色也入库，后续修改和停用不会被进程重启覆盖。
  await Promise.all(DEFAULT_PERSONAS.map(persona => queryStrict(
    "INSERT INTO platform_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING", [PREFIX + persona.id, JSON.stringify(persona)],
  )));
  // Upgrade only the untouched old seed. Never overwrite an administrator's edits.
  await queryStrict("UPDATE platform_config SET value=$2,updated_at=now() WHERE key=$1 AND value::jsonb=$3::jsonb",
    [PREFIX + "tiangong", JSON.stringify(DEFAULT_PERSONAS.find(persona => persona.id === "tiangong")), JSON.stringify(LEGACY_TIANGONG)]);
  const rows = await queryStrict<{ value: string }>("SELECT value FROM platform_config WHERE key LIKE $1 ORDER BY key", [PREFIX + "%"]);
  return rows.map(row => PersonaSchema.parse(JSON.parse(row.value)));
}

export async function resolveOfficialPersona(id?: string, inferredId?: string): Promise<{ name: string; systemPrompt: string } | undefined> {
  const key = id ?? inferredId ?? "zhushen";
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(key)) throw new GeneralAgentError("PERSONA_UNAVAILABLE", "所选官方角色不存在", 400);
  const raw = await getPlatformConfig(PREFIX + key);
  const persona = raw ? PersonaSchema.parse(JSON.parse(raw)) : (await listOfficialPersonas()).find(item => item.id === key);
  if (!persona?.enabled) {
    if (id) throw new GeneralAgentError("PERSONA_UNAVAILABLE", "所选官方角色已停用，请开启新会话选择其他角色", 409);
    if (key !== "zhushen") return resolveOfficialPersona();
    return undefined;
  }
  return { name: persona.name, systemPrompt: persona.systemPrompt };
}

export function createOfficialPersonaRoutes(): Hono {
  const app = new Hono();
  app.get("/api/v1/official-personas", async c => {
    if (!(await identityOf(c)).loggedIn) return c.json({ error: "LOGIN_REQUIRED" }, 401);
    return c.json({ personas: (await listOfficialPersonas()).filter(item => item.enabled).map(({ systemPrompt: _prompt, ...publicFields }) => publicFields) });
  });
  app.get("/api/v1/admin/official-personas", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    return c.json({ personas: await listOfficialPersonas() });
  });
  app.put("/api/v1/admin/official-personas/:id", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const parsed = PersonaSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.id !== c.req.param("id")) return c.json({ error: "INVALID_PERSONA", message: "请检查角色名称、简介、提示词与头像格式。" }, 400);
    const persona = parsed.data;
    await queryStrict("INSERT INTO platform_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()", [PREFIX + persona.id, JSON.stringify(persona)]);
    return c.json({ persona });
  });
  return app;
}
