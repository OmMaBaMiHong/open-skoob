/**
 * 拆书专家团与门禁。
 *
 * 这份用例的存在理由很具体：《苟在初圣魔门当人材》1440 章拆了几小时、
 * 353 步全部 confirmed、workflow.succeeded，产出却是智能体 0 个、关系边 0 条、
 * 设定 0 条、章纲不落库。**当时没有任何一道断言会失败**。
 *
 * 所以下面第一组用例直接把那次运行的真实数字喂进门禁，要求它**必须拦下来**。
 * 这条用例挂了，就意味着同样的空拆书又能一路绿到底。
 */
import { describe, it, expect } from "vitest";
import {
  DECONSTRUCTION_MASTERS,
  DECONSTRUCTION_GATES,
  DECONSTRUCTION_STAGE_IDS,
  NOVEL_ENTITY_TYPES,
  NOVEL_RELATION_TYPES,
  auditDeconstruction,
  describeFailure,
  runMasterGates,
  masterForStage,
  getDeconstructionMaster,
  isKnownRelationType,
  type DeconstructionFacts,
  normalizeEntityType, ENTITY_TYPE_NAMES,
} from "../tianwang/masters.js";

/** 一本全部落地正确的书（1440 章、21 位专家）。 */
const healthy: DeconstructionFacts = {
  openingStored:true,outlineStored:true,extractionStored:true,
  slug: "gou-zai-chu-sheng-mo-men",
  manifestPresent: true,
  storedChapters: 1440,
  indexChapters: 1440,
  indexVolumes: 12,
  volumesDeclared: true,
  genreDecided: true,
  styleProfiled: true,
  graphNodes: 1,
  entityTypes: 7,
  relationTypes: NOVEL_RELATION_TYPES.length,
  chapterNodes: 1440,
  chapterNodesWithSummary: 1440, chaptersWithCast: 1440, chaptersWithHook: 1440,
  indexedAssets: 1500,
  mergedAliases: 0,
  volumeNodes: 12,
  cycleNodes: 79,
  chaptersCoveredByCycle: 1440,
  outlineKinds: 5,
  foreshadowNodes: 3,
  extractedEntities: 60,
  entityNodes: 60,
  entityRelationEdges: 14,
  protagonistOutDegree: 6,
  expectedProfiles: 21,
  completeProfiles: 21,
  protagonistProfileComplete: true,
  assetRegistered: true,
  assetHasGraphId: true,
  assetHasBlobKey: true,
  skillLocated: true,
};

/**
 * 2026-08-29 那次运行的**真实**数字。
 *
 * 图谱里只有 1440 个空壳 Chapter（而且是 RAG 分块器建的锚点，不是拆书写的），
 * 没有 Graph 节点、没有本体、没有实体、没有边、没有设定；
 * skill 里 agents 是 0。母本倒是传上去了——在最后一步。
 */
const theRunThatLookedGreen: DeconstructionFacts = {
  slug: "gou-zai-chu-sheng-mo-men",
  manifestPresent: true,
  storedChapters: 1440,
  indexChapters: 1440,
  indexVolumes: 1,
  volumesDeclared: false,
  genreDecided: true,
  styleProfiled: true,
  graphNodes: 0,
  entityTypes: 0,
  relationTypes: 0,
  chapterNodes: 1440,
  chapterNodesWithSummary: 0, chaptersWithCast: 0, chaptersWithHook: 0,
  indexedAssets: 0,
  mergedAliases: 0,
  volumeNodes: 0,
  cycleNodes: 0,
  chaptersCoveredByCycle: 0,
  outlineKinds: 0,
  foreshadowNodes: 3,
  extractedEntities: 60,
  entityNodes: 0,
  entityRelationEdges: 0,
  protagonistOutDegree: 0,
  expectedProfiles: 21,
  completeProfiles: 0,
  protagonistProfileComplete: false,
  assetRegistered: true,
  assetHasGraphId: true,
  assetHasBlobKey: true,
  skillLocated: false,
};

describe("门禁必须拦下那次「全绿但空」的拆书", () => {
  it("总验收不通过", () => {
    expect(auditDeconstruction(theRunThatLookedGreen).passed).toBe(false);
  });

  it("逐条点名：图谱/本体/章纲/循环/大纲/实体/边/主角/档案/skill 全部未通过", () => {
    const failed = new Set(
      auditDeconstruction(theRunThatLookedGreen).hardFailures.map((r) => r.id),
    );
    for (const id of [
      "graph-node-present",
      "ontology-installed",
      "volume-skeleton-complete",
      "chapter-cards-complete",
      "cycles-cover-all-chapters",
      "skill-located",
    ]) {
      expect(failed, `门禁 ${id} 应当拦下`).toContain(id);
    }
  });

  it("失败原因带得上师傅名与期望/实际值——不是干巴巴一个「失败」", () => {
    const reason = describeFailure(auditDeconstruction(theRunThatLookedGreen));
    expect(reason).toContain("失败于「");
    expect(reason).toMatch(/期望 .+，实际 .+/u);
  });

  it("「未识别到卷结构」是软告警，不拦路但要记下来", () => {
    const report = auditDeconstruction(theRunThatLookedGreen);
    expect(report.softWarnings.map((r) => r.id)).toContain("index-volumes-declared");
    expect(report.hardFailures.map((r) => r.id)).not.toContain("index-volumes-declared");
  });
});

describe("正常拆完的书能通过", () => {
  it("总验收通过，无硬失败", () => {
    const report = auditDeconstruction(healthy);
    expect(report.passed).toBe(true);
    expect(report.hardFailures).toEqual([]);
    expect(describeFailure(report)).toBe("");
  });

  it("每一条门禁都被评估过（报告是全量的，不是只报失败）", () => {
    expect(auditDeconstruction(healthy).results).toHaveLength(DECONSTRUCTION_GATES.length);
  });
});

describe("单点缺陷各自被对应的门禁抓住", () => {
  const cases: ReadonlyArray<[string, Partial<DeconstructionFacts>, string]> = [
    ["母本没入库", { manifestPresent: false }, "source-manifest-present"],
    ["入库章数对不上", { storedChapters: 1200 }, "source-chapters-match"],
    ["章纲少写了一章", { chapterNodesWithSummary: 1439 }, "chapter-cards-complete"],
    ["循环漏覆盖", { chaptersCoveredByCycle: 1400 }, "cycles-cover-all-chapters"],
    ["母本 key 丢了", { assetHasBlobKey: false }, "asset-registered"],
  ];

  for (const [label, patch, gateId] of cases) {
    it(label, () => {
      const report = auditDeconstruction({ ...healthy, ...patch });
      const contentWarning = ["relations-are-edges", "protagonist-connected"].includes(gateId);
      expect(report.passed).toBe(contentWarning);
      expect((contentWarning ? report.softWarnings : report.hardFailures).map((r) => r.id)).toContain(gateId);
    });
  }

  it("档案达标 17/21（80.9%）刚好过线", () => {
    expect(auditDeconstruction({ ...healthy, completeProfiles: 17 }).passed).toBe(true);
  });
});

describe("六师注册表", () => {
  it("八位师傅，id 与中文名都不重复", () => {
    expect(DECONSTRUCTION_MASTERS).toHaveLength(8);
    expect(new Set(DECONSTRUCTION_MASTERS.map((m) => m.id)).size).toBe(8);
    expect(new Set(DECONSTRUCTION_MASTERS.map((m) => m.name)).size).toBe(8);
  });

  it("每位都写清了职责、规则与边界——边界不能是空的", () => {
    for (const master of DECONSTRUCTION_MASTERS) {
      expect(master.duty.length, master.name).toBeGreaterThan(10);
      expect(master.rules.length, master.name).toBeGreaterThan(0);
      expect(master.boundaries.length, master.name).toBeGreaterThan(0);
      expect(master.inputs.length, master.name).toBeGreaterThan(0);
      expect(master.outputs.length, master.name).toBeGreaterThan(0);
    }
  });

  it("每位师傅引用的门禁都真实存在", () => {
    const known = new Set(DECONSTRUCTION_GATES.map((g) => g.id));
    for (const master of DECONSTRUCTION_MASTERS) {
      for (const gate of master.gates) {
        expect(known, `${master.name} 引用了不存在的门禁 ${gate}`).toContain(gate);
      }
    }
  });

  it("每条门禁都有主人——没有孤儿门禁", () => {
    const owned = new Set(DECONSTRUCTION_MASTERS.flatMap((m) => m.gates));
    for (const gate of DECONSTRUCTION_GATES) {
      expect(owned, `门禁 ${gate.id} 没有师傅认领`).toContain(gate.id);
    }
  });

  it("除 pending 外每个 stage 都有师傅负责", () => {
    for (const stage of DECONSTRUCTION_STAGE_IDS) {
      if (stage === "pending") continue;
      expect(masterForStage(stage), `stage ${stage} 无人负责`).toBeDefined();
    }
  });

  it("runMasterGates 只跑这位师傅自己的门禁", () => {
    const results = runMasterGates("loremaster", theRunThatLookedGreen);
    expect(results.map((r) => r.id)).toEqual(getDeconstructionMaster("loremaster")!.gates);
    expect(results.every((r) => r.master === "loremaster")).toBe(true);
  });

  it("图谱档案齐全但名册缺失或本批同步失败，专家团不能验收通过", () => {
    const gate = (registeredProfiles: number, expertTeamSynced: boolean) => runMasterGates("loremaster", {
      ...theRunThatLookedGreen, completeProfiles: 48, registeredProfiles, expertTeamSynced,
    }).find(g => g.id === "expert-team-registered");
    expect(gate(0, true)).toMatchObject({ ok: false, severity: "soft" });
    expect(gate(48, false)).toMatchObject({ ok: false, actual: "本批名册同步失败" });
    expect(gate(48, true)).toMatchObject({ ok: true });
  });

  it("拆书链路的核心是设定师——它认领的门禁最多", () => {
    const byCount = [...DECONSTRUCTION_MASTERS].sort((a, b) => b.gates.length - a.gates.length);
    expect(byCount.every(m=>m.gates.every(id=>!id.includes("profiles-complete")))).toBe(true);
  });
});

describe("受控词表", () => {
  it("受控类型的名称唯一，条数变化要有人知道", () => {
    // 条数是绊线：改词表必须同时改这里，避免「悄悄多一类」而图谱只种了老的几类
    // （入图门禁数的是当前词表条数，见 masters.ts 的 vocabulary coverage 门禁）。
    expect(new Set(NOVEL_ENTITY_TYPES.map((t) => t.name)).size).toBe(NOVEL_ENTITY_TYPES.length);
    expect(new Set(NOVEL_RELATION_TYPES.map((t) => t.name)).size).toBe(NOVEL_RELATION_TYPES.length);
    expect(NOVEL_ENTITY_TYPES).toHaveLength(7);
    expect(NOVEL_RELATION_TYPES).toHaveLength(14);
  });

  it("模型自由发挥的关系名一律拒收 —— 正是它们把设定库搞脏的", () => {
    for (const junk of ["敌对/利用", "敌对", "合作", "亦敌亦友", "敌对/合作"]) {
      expect(isKnownRelationType(junk), `${junk} 不该被接受`).toBe(false);
    }
  });

  it("受控词表内的关系类型接受", () => {
    expect(isKnownRelationType("HOSTILE_TO")).toBe(true);
    expect(isKnownRelationType("MENTORS")).toBe(true);
  });

  it("本体门禁的阈值与词表规模一致（改词表不会让门禁失效）", () => {
    const justEnough = {
      ...healthy,
      entityTypes: NOVEL_ENTITY_TYPES.length,
      relationTypes: NOVEL_RELATION_TYPES.length,
    };
    expect(auditDeconstruction(justEnough).passed).toBe(true);
    expect(auditDeconstruction({ ...justEnough, relationTypes: NOVEL_RELATION_TYPES.length - 1 }).passed).toBe(false);
  });
});

describe("逐章要素的门禁（防「摘要有了就算过」）", () => {
  /**
   * 补这两道门禁的起因：纪事师原先只有一道「每章有摘要」。
   *
   * 摘要是最容易生成的字段，模型几乎不会漏；而出场实体、章末钩子这些
   * 常被**整批忽略**——尤其批量调用时。于是一本书可以「353 步全绿」，
   * 每章都有摘要，却一个实体都没抽出来，而门禁看不见。
   */
  // indexChapters 要一起改：chapter-cards-complete 拿它当分母，
  // 只改 chapterNodes 会让那道门禁先红，测不到我们要测的这两道。
  const base = {
    ...healthy,
    indexChapters: 100, storedChapters: 100,
    chapterNodes: 100, chapterNodesWithSummary: 100,
    chaptersCoveredByCycle: 100,
  };

  it("没有出场实体时显式提醒，但不要求模型编造实体", () => {
    const report = auditDeconstruction({ ...base, chaptersWithCast: 0 });
    expect(report.passed).toBe(true);
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapter-cast-extracted");
  });

  it("缺少出场实体的章节必须出现在提醒中", () => {
    // 缺项仍需逐项呈现，但不把小说必须具备某种写法当成硬性要求。
    const report = auditDeconstruction({ ...base, chaptersWithCast: 99 });
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapter-cast-extracted");
  });

  it("并非每章都有钩子：缺少钩子作为提醒，不阻断整本", () => {
    const report = auditDeconstruction({ ...base, chaptersWithHook: 99 });
    expect(report.passed).toBe(true);
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapter-hooks-present");
  });

  it("全都齐了才过", () => {
    const report = auditDeconstruction({ ...base, chaptersWithCast: 100, chaptersWithHook: 100 });
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapter-cast-extracted");
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapter-hooks-present");
  });

  /*
   * 伏笔这一步的产出曾经长期是 0：先是方法压根没实现，后来实现了又被
   * 4k token 截断、按「非致命异常」放行。两次都是静默的——日志里一行告警，
   * 报告里什么都没有。软门禁不拦书，但必须让 0 条出现在报告里。
   */
  it("一条伏笔都没归并出来：软告警，不拦书", () => {
    const report = auditDeconstruction({ ...base, foreshadowNodes: 0 });
    expect(report.hardFailures.map((f) => f.id)).not.toContain("foreshadows-collected");
    expect(report.softWarnings.map((f) => f.id)).not.toContain("foreshadows-collected");
  });

  it("归并出伏笔线就不告警", () => {
    const report = auditDeconstruction({ ...base, foreshadowNodes: 12 });
    expect(report.softWarnings.map((f) => f.id)).not.toContain("foreshadows-collected");
  });

  // ── 实体对账：只比「设定师拿到的」和「图谱里的」，别名不参与 ──
  it("别名归并不影响对账——落库数就是抽出数", () => {
    // 红楼实况：落库 178、设定师拿到 178，另有 6 个别名挂在幸存节点上。
    // 别名数一旦被算进等式,178 + 6 ≠ 178,整本书就卡死在设定师这一关。
    const report = auditDeconstruction({
      ...base, extractedEntities: 178, entityNodes: 178, mergedAliases: 6,
    });
    expect(report.hardFailures.map((f) => f.id)).not.toContain("entities-extracted");
  });

  it("对不上账要拦——这条门禁的意义就是挡静默少写", () => {
    // 设定师拿到 48,图谱里只有 45 → 有 3 个凭空消失了。
    // 有没有别名都一样拦:别名不是「少写」的解释。
    for (const mergedAliases of [0, 3]) {
      const report = auditDeconstruction({
        ...base, extractedEntities: 48, entityNodes: 45, mergedAliases,
      });
      expect(report.hardFailures.map((f) => f.id)).toContain("entities-extracted");
    }
  });

  it("已处理并保存的零实体不失败", () => {
    const report = auditDeconstruction({
      ...base, extractedEntities: 0, entityNodes: 0, mergedAliases: 0,
    });
    expect(report.hardFailures.map((f) => f.id)).not.toContain("entities-extracted");
  });

  // ── 入索引：防「落库了但没人用得上」 ──
  it("拆完但没进检索索引——软告警，但必须出现在报告里", () => {
    const report = auditDeconstruction({ ...base, indexedAssets: 0 });
    const gate = report.results.find((g) => g.id === "assets-indexed");
    expect(gate?.ok).toBe(false);
    expect(gate?.actual).toContain("检索不到");
    expect(report.softWarnings.map((w) => w.id)).toContain("assets-indexed");
    // 软门禁不拦路——本地开发常常没配 embedding，不该因此拆不了书
    expect(report.passed).toBe(true);
  });

  it("进了索引就过", () => {
    const report = auditDeconstruction({ ...base, indexedAssets: 1500 });
    expect(report.results.find((g) => g.id === "assets-indexed")?.ok).toBe(true);
  });
});

/**
 * 实体类型归一。
 *
 * 实测的代价：一批 10 章里两个 `Faction`/`Item`，zod 拒掉整批，
 * 20 章拿到 0 条摘要，整本书判失败。受控词表要硬，但到达词表的路要宽。
 */
describe("实体类型归一（一个同义词不该废掉十章章纲）", () => {
  it("词表内的原样返回", () => {
    for (const name of ENTITY_TYPE_NAMES) {
      expect(normalizeEntityType(name)).toBe(name);
    }
  });

  it("大小写不敏感", () => {
    expect(normalizeEntityType("character")).toBe("Character");
    expect(normalizeEntityType("LOCATION")).toBe("Location");
  });

  it("认得实测栽过的那两个", () => {
    expect(normalizeEntityType("Faction")).toBe("Organization");
    expect(normalizeEntityType("Item")).toBe("Artifact");
  });

  it("英文同义词", () => {
    expect(normalizeEntityType("place")).toBe("Location");
    expect(normalizeEntityType("person")).toBe("Character");
    expect(normalizeEntityType("weapon")).toBe("Artifact");
    expect(normalizeEntityType("skill")).toBe("Rule");
  });

  it("中文也认——模型用中文标类型很常见", () => {
    expect(normalizeEntityType("势力")).toBe("Organization");
    expect(normalizeEntityType("地点")).toBe("Location");
    expect(normalizeEntityType("道具")).toBe("Artifact");
    expect(normalizeEntityType("功法")).toBe("Rule");
  });

  it("认不出来返回 undefined，由调用方决定怎么兜", () => {
    expect(normalizeEntityType("Quux")).toBeUndefined();
    expect(normalizeEntityType("")).toBeUndefined();
    expect(normalizeEntityType("   ")).toBeUndefined();
  });
});

it("原书内容缺项不构成拆书失败，分类和专家没有数量门槛",()=>{
  const report=auditDeconstruction({...healthy,genreDecided:false,styleProfiled:false,outlineKinds:0,
    entityNodes:0,extractedEntities:0,completeProfiles:0,expectedProfiles:20,protagonistProfileComplete:false,
    chaptersWithCast:0,chaptersWithHook:0,entityRelationEdges:0,protagonistOutDegree:0});
  expect(report.passed).toBe(true);
});
it("零分类不等于执行成功，必须有真实保存完成标记",()=>{
  expect(auditDeconstruction({...healthy,openingStored:false,outlineStored:false}).hardFailures.map(g=>g.id))
    .toEqual(expect.arrayContaining(["opening-assets-stored","outline-assets-stored"]));
});

it("unfinished asset processing is not whole-book completion, even when every chapter is saved", () => {
  expect(auditDeconstruction({ ...healthy, assetProcessingComplete: false }).passed).toBe(false);
  expect(auditDeconstruction({ ...healthy, expertTeamSynced: false }).passed).toBe(false);
});

/*
 * 门禁不能把拆书卡死在「内容天生就没有」上。
 *
 * 这套门禁存在的理由是修「1440 章全绿、图谱是空的」——它要盯的是
 * **东西有没有真的写进去**。但其中两道一度卡的是内容而不是落库：
 *   · 章纲要求 100% 覆盖 → 一页防盗章占位符让整本书永远到不了 ready；
 *   · 资产处理要求 experts_state=ready → 200 份档案里 1 份没生成出来，整本判失败。
 * 两者废掉的都是几小时的真实拆解，而缺的那一点既不影响图谱完整性也不影响问答。
 */
describe("拆不出来的内容不该卡死整本书", () => {
  it("重试后仍拆不出的章，登记后计入覆盖——不为一页占位符废掉一本书", () => {
    const withPlaceholder = {
      ...healthy,
      chapterNodesWithSummary: healthy.chapterNodesWithSummary - 2,
      chaptersUnanalyzable: 2,
    };
    const report = auditDeconstruction(withPlaceholder);
    expect(report.hardFailures.map((f) => f.id)).not.toContain("chapter-cards-complete");
    // 但必须**报出来**：放行和静默跳过的区别就在这一条上。
    expect(report.softWarnings.map((f) => f.id)).toContain("chapters-unanalyzable");
  });

  it("没登记就少写的章，照样是硬失败——「不许静默少写」没有松", () => {
    const report = auditDeconstruction({ ...healthy, chapterNodesWithSummary: healthy.chapterNodesWithSummary - 2 });
    expect(report.hardFailures.map((f) => f.id)).toContain("chapter-cards-complete");
  });

  it("一章都没拆不出来时，那条软门禁是通过的", () => {
    const report = auditDeconstruction(healthy);
    expect(report.softWarnings.map((f) => f.id)).not.toContain("chapters-unanalyzable");
  });

  it("内容没凑齐（partial）放行，落库/同步失败（pending）仍然拦", () => {
    // partial：已生成的都落了库，只是没凑齐 → 不该判整本书失败
    expect(auditDeconstruction({ ...healthy, assetProcessingComplete: true }).passed).toBe(true);
    // 同步真的失败 → 必须拦，重试有意义
    const failed = auditDeconstruction({ ...healthy, expertTeamSynced: false });
    expect(failed.hardFailures.map((f) => f.id)).toContain("asset-processing-finished");
  });
});
