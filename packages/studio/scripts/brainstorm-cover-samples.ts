/** 手动验收：同三条真实脑洞、同一所选图片模型，比较旧/新方案。不会修改卡片或用户模型配置。 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { loadProjectEnvFile } from "../src/api/runtime-env.js";

const root = resolve(process.argv[2] ?? "../..");
const output = join(root, ".skoob/validation/brainstorm-covers");
loadProjectEnvFile(root);
// core的资产缓存可能在加载时访问连接池，先读取项目环境再导入。
const { queryStrict, closePool } = await import("@skoob/core/db");
const { resolveCoverGenerationRequest, generateImageFromPrompt } = await import("@skoob/core");
const { installCredentialResolver } = await import("../src/api/credential-adapter.js");
const { runAsUser } = await import("../src/api/auth-context.js");
const { createCoverBriefWriter, renderBrainstormCover } = await import("../src/api/brainstorm-cover.js");
const { strategyById } = await import("../src/api/brainstorm-strategies.js");
const { getTianmoSettings } = await import("../src/api/tianmo-settings.js");
installCredentialResolver();
await mkdir(output, { recursive: true });
try {
  const [owner] = await queryStrict<{ id: string }>("SELECT id FROM app_user ORDER BY created_at ASC,id ASC LIMIT 1", []);
  if (!owner) throw new Error("没有平台属主");
  await runAsUser(owner.id, async () => {
    const request = await resolveCoverGenerationRequest({ root });
    const writer = await createCoverBriefWriter(root);
    const quality = (await getTianmoSettings()).illustrationQuality;
    const rows = await queryStrict<{ id: string; title: string; genre: string; synopsis: string; full_plan: { strategyId?: string } }>(
      "SELECT id,title,genre,synopsis,full_plan FROM tianmo_brainstorm_card ORDER BY created_at DESC,id DESC LIMIT 3", [],
    );
    const index = [];
    for (const card of rows) {
      const input = { cardId: card.id, title: card.title, genre: card.genre, synopsis: card.synopsis, strategyId: card.full_plan?.strategyId };
      const strategy = input.strategyId ? await strategyById(input.strategyId) : undefined;
      const infoPath = join(output, `${card.id}.json`);
      let cached: Record<string, unknown> | undefined;
      try { cached = JSON.parse(await readFile(infoPath, "utf8")); } catch { /* 首次运行 */ }
      if (!cached) {
        console.log(`新方案开始：${card.title}`);
        const result = await renderBrainstormCover(input, { request, strategy, quality, complete: writer.complete });
        await writeFile(join(output, `${card.id}-new.png`), result.poster);
        await writeFile(join(output, `${card.id}-raw.${result.raw.extension}`), result.raw.buffer);
        cached = { input, textModel: writer.model, imageModel: request.model, brief: result.brief, prompt: result.prompt, size: result.size, options: result.options, rawExtension: result.raw.extension };
        await writeFile(infoPath, JSON.stringify(cached, null, 2));
        console.log(`新方案已保存：${card.id}`);
      }
      const oldPath = join(output, `${card.id}-old.png`);
      try { await readFile(oldPath); }
      catch {
        console.log(`旧方案开始：${card.title}`);
        const prompt = (strategy?.imagePrompt || "网文小说封面插画，2.5D精致插画风。")
          .replaceAll("{title}", card.title).replaceAll("{genre}", card.genre).replaceAll("{synopsis}", (card.synopsis ?? "").slice(0, 120)) + "\n" + quality;
        const result = await generateImageFromPrompt(request, prompt, "1024x1360", AbortSignal.timeout(180_000));
        await writeFile(oldPath, result.buffer);
        await writeFile(join(output, `${card.id}-old-prompt.txt`), prompt);
        console.log(`旧方案已保存：${card.id}`);
      }
      index.push({ id: card.id, title: card.title, ...cached });
    }
    await writeFile(join(output, "index.json"), JSON.stringify(index, null, 2));
    const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
    await writeFile(join(output, "comparison.html"), `<!doctype html><meta charset="utf-8"><title>天魔脑洞封面对照</title>
      <style>body{background:#151515;color:#eee;font:16px system-ui;margin:32px}section{margin:32px 0}figure{margin:0}article{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;max-width:1050px}img{width:100%;aspect-ratio:3/4;object-fit:contain;background:#222}figcaption{padding:12px 0;color:#ccc}</style>
      <h1>天魔脑洞 · 封面对照</h1><p>文字策划：${escape(writer.model)}；图片：${escape(request.model)}。旧方案与新方案各生成一张，结果含随机性；下列样张未自动替换首页。</p>
      ${rows.map(c => `<section><h2>${escape(c.title)}</h2><article><figure><img src="${c.id}-old.png"><figcaption>旧提示词与旧参数</figcaption></figure><figure><img src="${c.id}-raw.png"><figcaption>完整脑洞策划＋新参数底图</figcaption></figure><figure><img src="${c.id}-new.png"><figcaption>独立书名排版</figcaption></figure></article></section>`).join("")}`);
    console.log(`对照页：${join(output, "comparison.html")}`);
  });
} finally { await closePool(); }
