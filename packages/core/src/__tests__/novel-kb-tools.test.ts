/**
 * 小说知识库 Agent 工具测试。
 *
 * 重点盯 consult_expert 的**人格边界**：roleplay 模式只知道自己经历过的剧情、
 * 不许用同名原著常识补——破功比答不上更糟，而这全靠提示词钉死。
 */
import { describe, it, expect, vi } from "vitest";
import {
  createNovelKbTools, buildExpertConsultPrompt,
  type NovelKbToolDeps,
} from "../agent/novel-kb-tools.js";
import type { CharacterDossierView } from "../tianwang/kb-qa.js";

const VIEW: CharacterDossierView = {
  dossier: {
    name: "朱慈", type: "Character", tier: "major", plotWeight: 99,
    appearanceCount: 12, firstChapter: 1, agentType: "protagonist",
    summary: "穿越成贾府新主人的皇子", persona: "隐忍、擅长借势",
    appearance: "眉眼清冷", bio: "海参威值边十年", goal: "重掌权柄",
    conflict: "身份暴露即死", abilities: "过目不忘",
    relationships: "与史湘云互为倚仗", growth: "从被动戍边到主动布局",
    flowTags: ["权谋"], aliases: ["太子"],
  },
  timeline: [
    { chapter: 1, chapterTitle: "南下", summary: "赎下史湘云", emotionIntensity: 6, climaxLevel: "none", cycleTitle: "入京" },
    { chapter: 9, chapterTitle: "相认", summary: "与景国公相认", emotionIntensity: 8, climaxLevel: "medium", cycleTitle: "入京" },
  ],
  relations: [{ from: "朱慈", type: "ALLIED_WITH", to: "史湘云", description: "互为倚仗" }],
  cycles: ["入京"],
  foreshadows: [],
};

function deps(over: Partial<NovelKbToolDeps> = {}): NovelKbToolDeps {
  return {
    ask: async () => ({ answer: "答", facet: "semantic", citations: [], empty: false }),
    characterDossier: async () => VIEW,
    listBooks: async () => [],
    startDeconstruction: async () => ({ ok: true, message: "started" }),
    deconstructionStatus: async () => null,
    consultExpert: async () => ({ found: true, name: "朱慈", reply: "回话" }),
    listGenreClusters: async () => [],
    listGenreBooks: async () => ({ ok: false as const, reason: "genre-not-found" as const }),
    ...over,
  };
}

describe("人格提示词", () => {
  it("roleplay：第一人称 + 只知道经历过的事 + 禁用原著常识", () => {
    const prompt = buildExpertConsultPrompt(VIEW, "roleplay");
    expect(prompt).toContain("你现在**就是**朱慈");
    expect(prompt).toContain("只知道自己**经历过**的事");
    expect(prompt).toContain("不是同名原著");
    expect(prompt).toContain("第1章");
    expect(prompt).toContain("赎下史湘云");
    // 14 字段档案要在场——没有档案的扮演就是自由发挥
    for (const field of ["性格", "目标", "冲突", "成长弧线", "别名：太子"]) {
      expect(prompt).toContain(field);
    }
  });

  it("advice：创作者视角，不是角色本人", () => {
    const prompt = buildExpertConsultPrompt(VIEW, "advice");
    expect(prompt).toContain("专家分身");
    expect(prompt).toContain("创作咨询");
    expect(prompt).not.toContain("你现在**就是**");
  });

  it("两种模式共享硬规矩：档案没有的说不知道", () => {
    for (const mode of ["roleplay", "advice"] as const) {
      expect(buildExpertConsultPrompt(VIEW, mode)).toContain("如实说「我不知道」");
    }
  });
});

describe("consult_expert 工具", () => {
  it("找到专家时返回带署名的回话", async () => {
    const tools = createNovelKbTools(deps());
    const consult = tools.find((t) => t.name === "consult_expert")!;
    const out = await consult.execute("id", {
      slug: "b", name: "朱慈", question: "你为什么救史湘云", mode: "roleplay",
    } as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("【朱慈】");
    expect(text).toContain("回话");
  });

  it("advice 模式署名带「专家分身」——用户要分得清是谁在说话", async () => {
    const tools = createNovelKbTools(deps());
    const consult = tools.find((t) => t.name === "consult_expert")!;
    const out = await consult.execute("id", {
      slug: "b", name: "朱慈", question: "他后续怎么发展", mode: "advice",
    } as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("专家分身");
  });

  it("找不到时指路 ask_knowledge_base，不硬造角色", async () => {
    const consultExpert = vi.fn(async () => ({ found: false as const }));
    const tools = createNovelKbTools(deps({ consultExpert }));
    const consult = tools.find((t) => t.name === "consult_expert")!;
    const out = await consult.execute("id", {
      slug: "b", name: "不存在", question: "问", mode: "roleplay",
    } as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("没有「不存在」");
    expect(text).toContain("ask_knowledge_base");
  });

  it("五个工具齐全", () => {
    const names = createNovelKbTools(deps()).map((t) => t.name);
    expect(names).toEqual([
      "ask_knowledge_base", "get_character_dossier", "deconstruct_book", "consult_expert", "list_genre_books",
    ]);
  });
});

describe("list_genre_books 工具", () => {
  const CLUSTER = {
    ok: true as const, genreId: "broken-engagement", genreName: "退婚流",
    books: [{ id: "honglou", title: "红楼抄家后", agentCount: 18 }],
    agents: [{
      name: "朱慈", graphId: "honglou", tier: "major", agentType: "protagonist",
      bio: "主角", plotWeight: 99,
    }],
  };

  it("显式传流派 → 列出书目与精选智能体", async () => {
    const tools = createNovelKbTools(deps({ listGenreBooks: async () => CLUSTER }));
    const tool = tools.find((t) => t.name === "list_genre_books")!;
    const out = await tool.execute("id", { genre: "退婚流" } as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("退婚流");
    expect(text).toContain("红楼抄家后");
    expect(text).toContain("朱慈");
  });

  it("缺省参数回落当前书的流派——「这个流派」不用用户报名字", async () => {
    const seen: string[] = [];
    const tools = createNovelKbTools(deps({
      currentGenre: "废土",
      listGenreBooks: async (g) => { seen.push(g); return CLUSTER; },
    }));
    const tool = tools.find((t) => t.name === "list_genre_books")!;
    await tool.execute("id", {} as never);
    expect(seen).toEqual(["废土"]);
  });

  it("图谱挂了必须如实说——不许讲成「这个流派没有书」", async () => {
    const tools = createNovelKbTools(deps({
      listGenreBooks: async () => ({ ok: false as const, reason: "graph-unavailable" as const }),
    }));
    const tool = tools.find((t) => t.name === "list_genre_books")!;
    const out = await tool.execute("id", { genre: "退婚流" } as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("图谱暂不可用");
    expect(text).not.toContain("没有书");
  });

  it("没有流派上下文也没传参 → 给全量集群清单兜底", async () => {
    const tools = createNovelKbTools(deps({
      listGenreClusters: async () => [{ id: "xianxia", zhName: "仙侠", bookCount: 2, agentCount: 30 }],
    }));
    const tool = tools.find((t) => t.name === "list_genre_books")!;
    const out = await tool.execute("id", {} as never);
    const text = out.content.map((c) => (c as { text: string }).text).join("");
    expect(text).toContain("仙侠");
    expect(text).toContain("2 本书");
  });
});

it("get_character_dossier keeps the supplied UID and exposes readable originals plus legacy-cover provenance",async()=>{
 const view={...VIEW,dossier:{...VIEW.dossier,agentUid:"a-stable",media:{agentUid:"a-stable",name:"新名",primaryMediaId:1,media:[
  {id:1,mediaType:"image",url:"https://media.test/old-thumb",isPrimary:true,isOriginal:false},
  {id:2,mediaType:"image",url:"https://media.test/original-front",isPrimary:false,isOriginal:true},
 ]}}} as CharacterDossierView;
 const characterDossier=vi.fn(async()=>view);
 const tool=createNovelKbTools(deps({characterDossier})).find(t=>t.name==="get_character_dossier")!;
 const result=await tool.execute("id",{slug:"b",name:"旧名",agentUid:"a-stable"} as never);
 expect(characterDossier).toHaveBeenCalledWith({slug:"b",name:"旧名",agentUid:"a-stable"});
 const text=result.content.map(c=>(c as {text:string}).text).join("");
 expect(text).toContain("Agent UID：a-stable");expect(text).toContain("https://media.test/original-front");expect(text).toContain("旧头像／参考件");
 expect(result.details).toMatchObject({view:{dossier:{media:{media:[{id:1,isOriginal:false},{id:2,isOriginal:true}]}}}});
});
