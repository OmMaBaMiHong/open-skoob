/**
 * 技能接口 —— 技能跟着人走，不跟着目录走。
 *
 * 原来这组用例铺 `.skoob/skills/<id>/SKILL.md` 再断言接口能读到它，
 * 顺带断言 POST/PUT 会把文件写回磁盘。那套东西整体没了：技能存在
 * `asset` + `asset_content`，谁能用由 `user_asset_subscription` 说了算。
 * 所以这里断言的是**隔离**（别人看不见我的）与**生命周期**（建了能用、删了没了），
 * 不再有「项目本地技能」这个概念。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createStudioServer } from "../api/server.js";
import { requirePool } from "@skoob/core/db";

const root = "/not/used";
/** 登录态：token 证明「是登录的」，X-Skoob-User 说明「是谁」。 */
function as(userId: string): Record<string, string> {
  return { authorization: "Bearer test-token", "x-skoob-user": userId, "Content-Type": "application/json" };
}

describe("Studio skill endpoints", () => {
  let app: ReturnType<typeof createStudioServer>;
  let me: string;
  let other: string;
  let skillId: string;

  beforeEach(() => {
    app = createStudioServer({} as never, root);
    const tag = randomUUID().slice(0, 8);
    me = `test-user-${tag}`;
    other = `test-other-${tag}`;
    skillId = `romance-play-${tag}`;
  });

  afterEach(async () => {
    await app.request(`/api/v1/skills/${skillId}`, { method: "DELETE", headers: as(me) });
  });

  async function listIds(userId: string): Promise<string[]> {
    const res = await app.request("/api/v1/skills", { headers: as(userId) });
    expect(res.status).toBe(200);
    const json = await res.json() as { skills: Array<{ id: string }> };
    return json.skills.map((s) => s.id);
  }

  it("匿名列表保留公共内置技能，但不加载用户的私有技能", async () => {
    await app.request("/api/v1/skills", { method: "POST", headers: as(me),
      body: JSON.stringify({ id: skillId, name: "Private", description: "私有方法", whenToUse: "仅本人", body: "我的私有分析规则" }) });
    const res = await app.request("/api/v1/skills");
    expect(res.status).toBe(200);
    const skills = (await res.json() as { skills: { id: string; source: string }[] }).skills;
    expect(skills.every(skill => skill.source === "builtin")).toBe(true);
    expect(skills.map(skill => skill.id)).not.toContain(skillId);
  });

  it("建了就能用，删了就没了", async () => {
    const createRes = await app.request("/api/v1/skills", {
      method: "POST",
      headers: as(me),
      body: JSON.stringify({
        id: skillId,
        name: "Romance Play",
        description: "Relationship-focused play skill.",
        whenToUse: "Use for romance interactions.",
        triggers: ["romance"],
        sessionKinds: ["play"],
        body: "Keep emotional continuity visible.",
      }),
    });
    expect(createRes.status).toBe(200);
    expect((await createRes.json() as { skill: { id: string; editable: boolean } }).skill)
      .toMatchObject({ id: skillId, editable: true });
    expect(await listIds(me)).toContain(skillId);

    const updateRes = await app.request(`/api/v1/skills/${skillId}`, {
      method: "PUT",
      headers: as(me),
      body: JSON.stringify({
        name: "Romance Play",
        description: "Relationship-focused play skill.",
        whenToUse: "Use for romance interactions.",
        triggers: ["romance", "date"],
        sessionKinds: ["play"],
        body: "Track longing, avoidance, and revealed care.",
      }),
    });
    expect(updateRes.status).toBe(200);

    const listed = await (await app.request("/api/v1/skills", { headers: as(me) }))
      .json() as { skills: Array<{ id: string; body?: string }> };
    expect(listed.skills.find((s) => s.id === skillId)?.body ?? "")
      .toContain("Track longing, avoidance, and revealed care.");

    const deleteRes = await app.request(`/api/v1/skills/${skillId}`, { method: "DELETE", headers: as(me) });
    expect(deleteRes.status).toBe(200);
    expect(await listIds(me)).not.toContain(skillId);
  });

  /*
   * 用户隔离：A 建的技能，B 在自己的清单里看不到。
   * 这条挂了就等于「谁登录都能用全部技能」，订阅这套东西就白做了。
   */
  it("别人建的技能，我看不见", async () => {
    await app.request("/api/v1/skills", {
      method: "POST",
      headers: as(me),
      body: JSON.stringify({ id: skillId, name: "Mine", description: "d", whenToUse: "w", body: "b" }),
    });
    expect(await listIds(me)).toContain(skillId);
    expect(await listIds(other)).not.toContain(skillId);
    const assetId = String((await requirePool().query("SELECT id FROM asset WHERE type='skill' AND slug=$1 AND creator_user_id=$2", [skillId, me])).rows[0].id);
    const subscribe = await app.request(`/api/v1/capabilities/${assetId}/subscription`, { method: "PUT", headers: as(other), body: JSON.stringify({ enabled: true }) });
    expect(subscribe.status).toBe(403); expect(await subscribe.json()).toMatchObject({ error: { code: "CAPABILITY_FORBIDDEN" } });
    expect((await requirePool().query("SELECT 1 FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2", [other, assetId])).rowCount).toBe(0);
    expect(await listIds(other)).not.toContain(skillId);
  });

  it("快速表单留空的字段补默认值", async () => {
    const res = await app.request("/api/v1/skills", {
      method: "POST",
      headers: as(me),
      body: JSON.stringify({ id: skillId, name: "", description: "", whenToUse: "", body: "Use the quick skill." }),
    });

    expect(res.status).toBe(200);
    const json = await res.json() as { skill: { id: string; name: string; description: string; whenToUse: string } };
    expect(json.skill).toMatchObject({
      id: skillId,
      name: skillId,
      description: "Project runtime skill.",
      whenToUse: "Use when explicitly selected by the user.",
    });
  });
});
