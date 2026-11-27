import { expect, it } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { DEFAULT_PERSONAS, listOfficialPersonas, resolveOfficialPersona } from "./official-personas.js";

it("upgrades only the old untouched text-only welcome to include images and covers", async () => {
  await listOfficialPersonas();
  const legacy = { ...DEFAULT_PERSONAS.find(persona => persona.id === "tiangong")!,
    bio: "认真打磨每一句话，让文字更准确、更有自己的声音。", welcome: "把想打磨的文字发来，我们从最值得改的一句开始。",
    starters: ["帮我润色这段文字", "找出这段对白生硬的地方", "保留我的风格，改善叙述节奏"],
    systemPrompt: "你是天工·阿伟，细致、有耐心的文字匠人。保留作者的意图与风格，用具体的修改和原因帮助用户。不能把主观文风判断伪称为检测分数，也不保证通过任何检测器。" };
  await queryStrict("UPDATE platform_config SET value=$2 WHERE key=$1", ["agent.persona.tiangong", JSON.stringify(legacy)]);
  expect((await listOfficialPersonas()).find(persona => persona.id === "tiangong")?.welcome).toContain("图片或封面");
});

it("keeps administrator customization and uses the general fallback for disabled automatic roles", async () => {
  const custom = { ...DEFAULT_PERSONAS.find(persona => persona.id === "tiangong")!, welcome: "管理员定制的介绍" };
  await listOfficialPersonas();
  await queryStrict("UPDATE platform_config SET value=$2 WHERE key=$1", ["agent.persona.tiangong", JSON.stringify(custom)]);
  expect((await listOfficialPersonas()).find(persona => persona.id === "tiangong")?.welcome).toBe(custom.welcome);
  await queryStrict("UPDATE platform_config SET value=$2 WHERE key=$1", ["agent.persona.tiangong", JSON.stringify({ ...custom, enabled: false })]);
  expect((await resolveOfficialPersona(undefined, "tiangong"))?.name).toBe("主神·阿伟");
  await expect(resolveOfficialPersona("tiangong")).rejects.toMatchObject({ code: "PERSONA_UNAVAILABLE" });
});
