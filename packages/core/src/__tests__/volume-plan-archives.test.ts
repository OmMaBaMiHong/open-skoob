import { describe, expect, it } from "vitest";
import { buildVolumePlanBase, planningArchives } from "../creation-loop/volume-cycle-plan.js";

const role = (name: string, extra: Record<string, unknown> = {}) => ({
  name, type: "supporting", tier: "major", plot_weight: 60,
  persona: `${name}的人设`, goal: `${name}的目标`, relationships: `${name}的关系`,
  content: `# ${name}\n\n- 外貌与形态：${name}的外貌\n- 定义与特征：${name}的人设\n` + "设定".repeat(1600), ...extra,
});

describe("卷规划角色档案分层（2026-09-24 A/B：输入 -25%，盲评不降质）", () => {
  const roles = [role("沈砚", { type: "protagonist" }), role("阿南"), role("反派", { type: "antagonist" }), role("高权重", { plot_weight: 95 }), role("后卷人物"), role("远方势力")];
  const volumeText = JSON.stringify({ goal: "沈砚在101号房遇到阿南" });

  it("本卷提到的、主角、反派、高权重保留完整档案（去外貌）；其余压成卡片", () => {
    const out = planningArchives({ roles }, volumeText) as { roles: Array<{ name: string; content: string }>; otherRoles: { roles: Array<{ name: string; 概要: string }> } };
    expect(out.roles.map(r => r.name)).toEqual(["沈砚", "阿南", "反派", "高权重"]);
    expect(out.roles[0]!.content).not.toContain("外貌与形态");
    expect(out.otherRoles.roles.map(r => r.name)).toEqual(["后卷人物", "远方势力"]);
    expect(out.otherRoles.roles[0]!.概要).toBe("后卷人物的人设");
  });

  it("名册小的书不分层", () => {
    const small = [role("甲"), role("乙")].map(r => ({ ...r, content: "短" }));
    expect(planningArchives({ roles: small }, "")).toEqual({ roles: small });
  });

  it("去掉世界观里重复的人物清单，保留冲突与本卷档案", () => {
    const request = { worldview: { coreConflict: "冲突", roles: [{ name: "重复人物清单" }] }, titleSynopsis: {}, outline: {}, character: { roles }, reviewFeedback: "", tianyanContext: "" };
    const common = { request, volume: { goal: "沈砚" }, frozen: { state: "", recent: "" }, simulation: "" };
    const prompt = buildVolumePlanBase(common);
    expect(prompt).not.toContain("重复人物清单");
    expect(prompt).toContain("冲突");
    expect(prompt).toContain("沈砚的人设");
  });
});
