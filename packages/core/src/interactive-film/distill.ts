/**
 * 剧场 → 影游：把已经定稿的内容凝练成一张 StoryGraph。
 *
 * 方向是**单向的**。剧场（多智能体推演）是发散的，影游（有限分支图）是收敛的；
 * 剧场能给影游素材，影游给不了剧场任何东西——一张预先画好的图对推演没有用。
 * 所以这里只做「凝练」，没有反向。
 *
 * 素材对应关系（都是现成的料，不是新生成）：
 *
 *   StoryNode        一场仿真 = 一个群聊 = 一个节点（已按章节/步骤命名）
 *   DialogueLine     群里的一条发言 —— 形状本来就一模一样
 *   Choice           六步编排的闸门，以及导演在群里做过的干预
 *   Character        天衍画像（14 字段），voiceProfile 从该角色历史发言里提
 *   Variable         角色关系（relationship）
 *   Ending           章节/卷的定稿点
 *
 * 这一层是**纯函数**：进来的是已经取好的素材，出去的是 StoryGraph。
 * 取数据（PG 的群聊、对象存储的正文、图谱的画像）在调用方做——
 * 那样这里的映射规则能单测，不必起库。
 */
import {
  StoryGraphSchema,
  type StoryGraph, type StoryNode, type Character, type Choice,
  type DialogueLine, type Ending, type Variable,
} from "./graph-schema.js";

/** 一场戏：剧场里的一个群聊。 */
export interface TheaterScene {
  /** 群聊 uid —— 节点 id 用它，保证凝练可重复执行不产生新图。 */
  readonly id: string;
  readonly title: string;
  /** 属于哪一步（worldview / outline / chapter_write…）。 */
  readonly stage: string;
  /** 章号（有的话）。用来把戏排进正文顺序。 */
  readonly chapter: number | null;
  readonly lines: ReadonlyArray<{
    readonly speaker: string;
    readonly text: string;
    /** 智能体的情绪/动作标签，没有就空。 */
    readonly emotion?: string;
    /** 导演（用户）说的话 —— 它会变成分支，不是台词。 */
    readonly isDirector?: boolean;
  }>;
}

/** 一个闸门决策：六步编排里停下来让人确认的那一下。 */
export interface TheaterGate {
  readonly stepId: string;
  readonly stepType: string;
  readonly title: string;
  /** confirm = 走下去；reject = 当时被打回，是一条**没走的**分支。 */
  readonly decision: "confirm" | "reject";
}

/** 天衍画像。 */
export interface TheaterAgent {
  readonly name: string;
  readonly type: string;
  readonly persona: string;
  readonly goal: string;
  readonly plotWeight: number;
}

export interface DistillInput {
  readonly projectId: string;
  readonly title: string;
  readonly genre: string;
  /** 世界观总纲，进 worldAnchor.storyCore。 */
  readonly storyCore: string;
  readonly scenes: ReadonlyArray<TheaterScene>;
  readonly gates: ReadonlyArray<TheaterGate>;
  readonly agents: ReadonlyArray<TheaterAgent>;
  /** 定稿章节：用来生成结局节点。 */
  readonly chapters: ReadonlyArray<{ readonly number: number; readonly title: string }>;
}

/** 天衍的智能体类型 → 影游的角色档位。 */
function roleOf(agentType: string): Character["role"] {
  if (agentType === "protagonist") return "protagonist";
  if (agentType === "antagonist") return "antagonist";
  if (agentType === "ally_mentor" || agentType === "supporting" || agentType === "faction_leader") return "support";
  return "other";
}

/**
 * 从这个角色说过的话里提「怎么说话」。
 *
 * 不调模型：样本就在手上，而 voiceProfile 要的正是**实际说过的句子**。
 * 让模型再编一遍，编出来的和他真实的语气对不上，那就白提了。
 */
function voiceOf(name: string, scenes: ReadonlyArray<TheaterScene>): Character["voiceProfile"] {
  const said = scenes
    .flatMap((s) => s.lines)
    .filter((l) => l.speaker === name && !l.isDirector)
    .map((l) => l.text.trim())
    .filter((t) => t.length > 0);
  if (said.length === 0) return undefined;
  const lengths = said.map((t) => t.length);
  const avg = Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length);
  return {
    speakingRhythm: avg <= 30 ? "短句、干脆" : avg <= 80 ? "中等长度、有铺陈" : "长句、绕",
    vocabulary: "",
    // 取最长的三句：短句多半是应答，长句才带得出语气。
    sampleLines: [...said].sort((a, b) => b.length - a.length).slice(0, 3),
  };
}

function sceneOrder(a: TheaterScene, b: TheaterScene): number {
  // 有章号的按章排，没有的（世界观/大纲阶段的推演）排在前面——它们是铺垫。
  const ca = a.chapter ?? -1;
  const cb = b.chapter ?? -1;
  return ca - cb;
}

/**
 * 凝练。
 *
 * 节点顺序即正文顺序；相邻两场之间连一条「继续」。
 * 闸门变成**额外的**分支：被 reject 过的那一步说明当时有第二条路，
 * 那正是影游最该给玩家的选择——它不是编出来的，是真的犹豫过的地方。
 */
export function distillTheaterToStoryGraph(input: DistillInput): StoryGraph {
  const scenes = [...input.scenes].filter((s) => s.lines.length > 0).sort(sceneOrder);

  const characters: Character[] = input.agents
    .slice()
    .sort((a, b) => b.plotWeight - a.plotWeight)
    .map((agent) => {
      const voice = voiceOf(agent.name, scenes);
      return {
        id: agent.name,
        name: agent.name,
        role: roleOf(agent.type),
        motivation: agent.goal || agent.persona,
        ...(voice ? { voiceProfile: voice } : {}),
      };
    });

  /* 关系变量：主要角色各一个，初值 0。剧场里他们的互动会推动它，
     但那是播放期的事——这里只声明。 */
  const variables: Variable[] = characters
    .filter((c) => c.role !== "other")
    .map((c) => ({
      name: `rel_${c.id}`,
      type: "relationship" as const,
      default: 0,
      desc: `与${c.name}的关系`,
    }));

  const rejectedByType = new Map(
    input.gates.filter((g) => g.decision === "reject").map((g) => [g.stepType, g]),
  );

  const nodes: StoryNode[] = scenes.map((scene, index) => {
    const dialogue: DialogueLine[] = scene.lines
      .filter((l) => !l.isDirector && l.text.trim().length > 0)
      .map((l) => ({ speaker: l.speaker, text: l.text.trim(), emotion: l.emotion ?? "" }));

    const next = scenes[index + 1];
    const choices: Choice[] = [];
    if (next) {
      choices.push({
        id: `${scene.id}-continue`,
        text: "继续",
        targetNodeId: next.id,
        effects: [],
      });
      /*
       * 导演在这一场说过话 → 那是一次真实的干预，做成第二个选项。
       * 目标仍是下一场：影游这一版不改剧情走向，只把「当时可以插手」
       * 这件事保留下来（分叉到不同结局是后续的事，不该在凝练里编）。
       */
      const directorLine = scene.lines.find((l) => l.isDirector && l.text.trim());
      if (directorLine) {
        choices.push({
          id: `${scene.id}-direct`,
          text: directorLine.text.trim().slice(0, 40),
          targetNodeId: next.id,
          effects: characters.slice(0, 1).map((c) => ({
            var: `rel_${c.id}`, op: "add" as const, value: 1,
          })),
          weight: "light",
        });
      }
      // 这一步当时被打回过 → 真的犹豫过，给玩家同样的犹豫。
      const rejected = rejectedByType.get(scene.stage);
      if (rejected) {
        choices.push({
          id: `${scene.id}-alt`,
          text: `换一种走法（${rejected.title}）`,
          targetNodeId: next.id,
          effects: [],
          weight: "heavy",
        });
      }
    }

    return {
      id: scene.id,
      title: scene.title,
      type: index === 0 ? "start" : choices.length > 1 ? "branch" : "normal",
      sceneDesc: "",
      dialogue,
      choices,
      act: scene.stage,
    };
  });

  /* 结局：最后一场之后接一个收束节点。
     章节定稿点是「这一版走完了」，不是多结局——多结局要靠重玩时的分支积累，
     现在编出三个结局只是假的。 */
  const endings: Ending[] = [];
  const lastScene = scenes[scenes.length - 1];
  if (lastScene) {
    const endNodeId = `${lastScene.id}-ending`;
    const lastChapter = input.chapters[input.chapters.length - 1];
    nodes.push({
      id: endNodeId,
      title: lastChapter ? `第${lastChapter.number}章 ${lastChapter.title}` : "收束",
      type: "ending",
      sceneDesc: "",
      dialogue: [],
      choices: [],
      act: lastScene.stage,
    });
    const lastNode = nodes[nodes.length - 2];
    if (lastNode && lastNode.choices.length === 0) {
      lastNode.choices.push({
        id: `${lastScene.id}-finish`, text: "走到这里", targetNodeId: endNodeId, effects: [],
      });
    }
    endings.push({
      id: "ending-main",
      nodeId: endNodeId,
      title: lastChapter ? `第${lastChapter.number}章` : "当前进度",
      type: "neutral",
      description: "剧场推演走到的地方。重玩时的选择会把它推向别处。",
    });
  }

  return StoryGraphSchema.parse({
    schemaVersion: 1,
    projectId: input.projectId,
    title: input.title,
    worldAnchor: {
      storyCore: input.storyCore,
      theme: "",
      genre: input.genre,
      worldRules: "",
      durationMinutes: Math.max(1, Math.round(nodes.length * 1.5)),
    },
    characters,
    variables,
    nodes,
    endings,
  });
}
