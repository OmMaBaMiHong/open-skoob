import { describe, it, expect } from "vitest";
import { analyzeFingerprint, fingerprintAiProbability, formatFingerprintReport, STRONG_FINGERPRINTS } from "../fingerprint.js";
import { detectDeAi } from "../detector.js";
import { buildJudgePrompt } from "../judge.js";

const LITERARY_AI = `黄昏来得比平时早。

王平从图书馆自习室出来的时候，走廊尽头的窗已经暗成一片浑浊的灰蓝。他低头看了一眼手机，六点十七分，屏幕亮得刺眼，锁屏上是三条未读消息——两条是社团催交材料的，一条来自方雨晴。

方雨晴。

没有表情包，没有多余的话，连标点都干净得像在写通知。可偏偏就是这个语气，让他站在窗边多看了三遍。

王平盯着那四个字，忽然觉得指尖发凉。那话太轻，轻得像一根针落进棉絮里。

他站在门口，鼻尖钻进一股潮气，混着水泥和铁锈的味道，还有一丝若有若无的甜。像是什么东西腐烂之前，最后散发出来的气味。

车库比他想的大。天花板很低，压得人肩头发沉，顶上挂着一盏老式日光灯，嗡嗡作响，灯光白得发青。空气里那股甜味更浓了，混着烟味和一种说不清的焦糊。

她面前的地上用红烛摆了一个圆，蜡烛还没全点着，有几根已经燃出黑烟，火苗一窜一窜的，像是有什么东西在吹。

那张白天看惯了的脸，此刻在烛火映照下显得陌生——颧骨的阴影太重，眼窝太深，更像是一层皮绷着，底下有什么东西正用力往外顶。

冰凉的触感让他猛地清醒。一阵剧痛从太阳穴炸开——像是有人把一根烧红的钉子钉进他脑子里。`;

const HUMAN = `老陈把烟按灭在窗台上，烟灰蹭了一手。楼下的麻将声还没停，哗啦一下，又哗啦一下。

"你到底去不去？"他老婆在厨房里喊。

"去，去，催命呢。"

他没动。那张单子还在茶几上，医院的抬头，红章盖歪了半截。三万二。他数过三遍，每遍都是三万二。

儿子的房门关着，里头没动静。上礼拜还在吵着要换手机，这礼拜安静得跟没人似的。老陈知道，小子听见了。

楼下有人胡牌，一桌子人嚷起来。老陈站起来，又坐下，把单子折了两折塞进兜里。

"我去趟老周那儿。"

"大晚上的去干嘛？"

"借点钱。"

厨房里没声了。水龙头哗哗地开着，一直没关。老陈穿鞋的时候鞋带断了，他蹲那儿愣了一会儿，把断的那截拔掉，剩下半截凑合系上。门一开，楼道里的声控灯没亮，他跺了两脚才亮。`;

describe("文学腔指纹", () => {
  it("文学腔 AI 段落：明喻 / 破折号 / 含混套语全部越界，强指纹 ≥2", () => {
    const r = analyzeFingerprint(LITERARY_AI);
    expect(r.measurable).toBe(true);
    const by = Object.fromEntries(r.metrics.map((m) => [m.id, m]));
    expect(by["simile-density"]!.excess).toBeGreaterThan(0);
    expect(by["dash-density"]!.excess).toBeGreaterThan(0);
    expect(by["vague-formula"]!.excess).toBeGreaterThan(0);
    expect(r.strongOutOfBand).toBeGreaterThanOrEqual(2);
    expect(fingerprintAiProbability(r)!).toBeGreaterThanOrEqual(0.8);
    // 命中样例带原文片段
    expect(by["simile-density"]!.samples.length).toBeGreaterThan(0);
  });

  it("人写市井片段：强指纹零越界", () => {
    const r = analyzeFingerprint(HUMAN);
    expect(r.measurable).toBe(true);
    expect(r.strongOutOfBand).toBe(0);
    expect(fingerprintAiProbability(r)!).toBeLessThan(0.5);
  });

  it("太短的文本不可测", () => {
    const r = analyzeFingerprint("像是有什么东西。");
    expect(r.measurable).toBe(false);
    expect(fingerprintAiProbability(r)).toBeNull();
  });

  it("「像」的排除：好像 / 想像 / 像素 / 像样 不算明喻", () => {
    const text = ("他好像没听见。这张像素很低。像样的饭都没吃上。想像不到。" + "他走了。".repeat(20) + "\n").repeat(6);
    const r = analyzeFingerprint(text);
    const simile = r.metrics.find((m) => m.id === "simile-density")!;
    expect(simile.value).toBe(0);
  });

  it("报告文本标出强指纹与越界幅度", () => {
    const report = formatFingerprintReport(analyzeFingerprint(LITERARY_AI));
    expect(report).toContain("【强指纹】明喻密度");
    expect(report).toContain("超人类上界");
    expect(STRONG_FINGERPRINTS.has("simile-density")).toBe(true);
  });
});

describe("指纹接入检测器与审校师", () => {
  it("detectDeAi 带 fingerprint 与 surfaceAiProbability，文学腔 AI 不通过", () => {
    const d = detectDeAi(LITERARY_AI);
    expect(d.fingerprint.strongOutOfBand).toBeGreaterThanOrEqual(2);
    expect(d.surfaceAiProbability).toBeGreaterThanOrEqual(0.8);
    expect(d.passed).toBe(false);
    expect(d.issues.some((i) => i.category === "fingerprint" && i.severity !== "low")).toBe(true);
    expect(d.summary.strongFingerprints).toBe(d.fingerprint.strongOutOfBand);
  });

  it("人写片段 surfaceAiProbability 低", () => {
    const d = detectDeAi(HUMAN);
    expect(d.fingerprint.strongOutOfBand).toBe(0);
  });

  it("审校师 prompt 注入客观统计与下限提示", () => {
    const fp = analyzeFingerprint(LITERARY_AI);
    const prompt = buildJudgePrompt(LITERARY_AI, "zh", fp);
    expect(prompt).toContain("客观统计");
    expect(prompt).toContain("【强指纹】");
    expect(prompt).toContain("不应低于 0.6");
    expect(prompt).toContain("短句独立成段");
  });
});
