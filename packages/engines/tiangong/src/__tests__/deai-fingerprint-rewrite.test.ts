import { describe, it, expect } from "vitest";
import { rewriteFingerprint, needsFingerprintRewrite, buildFingerprintRewritePrompt } from "../fingerprint-rewrite.js";
import { analyzeFingerprint } from "../fingerprint.js";

const AI_BASE = `黄昏来得比平时早。

王平从图书馆自习室出来的时候，走廊尽头的窗已经暗成一片浑浊的灰蓝。锁屏上是三条未读消息——两条是社团催交材料的，一条来自方雨晴。

没有表情包，没有多余的话，连标点都干净得像在写通知。那话太轻，轻得像一根针落进棉絮里。

他站在门口，鼻尖钻进一股潮气，还有一丝若有若无的甜。像是什么东西腐烂之前，最后散发出来的气味。

空气里那股甜味更浓了，混着烟味和一种说不清的焦糊。火苗一窜一窜的，像是有什么东西在吹。

那张脸此刻显得陌生——颧骨的阴影太重，更像是一层皮绷着，底下有什么东西正用力往外顶。一阵剧痛从太阳穴炸开——像是有人把一根烧红的钉子钉进他脑子里。`;

const CLEAN_BASE = `黄昏来得比平时早。

王平从图书馆自习室出来的时候，走廊尽头的窗已经暗成一片浑浊的灰蓝。锁屏上是三条未读消息，两条是社团催交材料的，一条来自方雨晴。

没有表情包，没有多余的话，连标点都干净得跟写通知一个样。那话太轻，他当时没接。

他站在门口，鼻尖钻进一股潮气，水泥味，铁锈味，底下还压着一点甜，是肉放坏了那种甜。

空气里那股甜味更浓了，混着烟味和烧塑料的焦糊。火苗一窜一窜的，斜坡那头有风灌进来。

那张脸此刻显得陌生。颧骨的阴影太重，皮绷得紧，底下的骨头往外顶。太阳穴炸开一阵剧痛，他单膝跪下去。`;

// 指纹统计要 ≥300 字才可测；把样段拼两遍，密度不变、字数够。
const AI = [AI_BASE, AI_BASE].join("\n\n");
const CLEAN = [CLEAN_BASE, CLEAN_BASE].join("\n\n");

describe("指纹门禁：定向改写与验收", () => {
  it("门槛：强指纹 ≥2 项才触发", () => {
    expect(needsFingerprintRewrite(analyzeFingerprint(AI))).toBe(true);
    expect(needsFingerprintRewrite(analyzeFingerprint(CLEAN))).toBe(false);
  });

  it("prompt 带客观统计、命中样例与四条红线", () => {
    const p = buildFingerprintRewritePrompt(AI, analyzeFingerprint(AI));
    expect(p).toContain("客观统计");
    expect(p).toContain("明喻密度");
    expect(p).toContain("信息守恒");
    expect(p).toContain("白名单式");
    expect(p).toContain(AI);
  });

  it("改写稿指纹下降且字数够 → 采纳", async () => {
    const r = await rewriteFingerprint(AI, async () => CLEAN);
    expect(r.applied).toBe(true);
    expect(r.content).toBe(CLEAN);
    expect(r.after!.strongOutOfBand).toBeLessThan(r.before.strongOutOfBand);
  });

  it("改写稿字数掉太多 → 拒绝，保留原稿", async () => {
    const r = await rewriteFingerprint(AI, async () => "黄昏来得比平时早。他走了。");
    expect(r.applied).toBe(false);
    expect(r.content).toBe(AI);
    expect(r.reason).toContain("字数");
  });

  it("改写稿指纹没降 → 拒绝", async () => {
    const r = await rewriteFingerprint(AI, async () => AI);
    expect(r.applied).toBe(false);
    expect(r.reason).toContain("未降");
  });

  it("未达门槛不调模型", async () => {
    let called = 0;
    const r = await rewriteFingerprint(CLEAN, async () => { called += 1; return CLEAN; });
    expect(called).toBe(0);
    expect(r.applied).toBe(false);
  });

  it("容忍 markdown 围栏包裹的改写稿", async () => {
    const r = await rewriteFingerprint(AI, async () => "```markdown\n" + CLEAN + "\n```");
    expect(r.applied).toBe(true);
    expect(r.content).toBe(CLEAN);
  });
});
