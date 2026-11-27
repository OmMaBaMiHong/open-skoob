import type { TianwangCompleteAssetBundle } from "../tianwang/assets.js";

export function assetBundle(): TianwangCompleteAssetBundle {
  const evidenceRefs = [{
    nodeId: "chapter-1",
    sourcePath: "chapters/1.md",
    startOffset: 0,
    endOffset: 10,
    contentSha256: "a".repeat(64),
  }];
  const domain = (id: string, type: string, name: string) => ({ id, type, name, summary: `${name}摘要`, evidenceRefs });
  return {
    schemaVersion: 1,
    opening: {
      premise: "调查与暴露同步升级",
      openingHook: "玄镜映出不存在的赤塔",
      incitingIncident: "林簿被迫持有玄镜",
      protagonistInitialState: "失忆且被监视",
      centralMystery: "赤塔为何只在镜中出现",
      evidenceRefs,
    },
    worldview: {
      era: "架空近现代",
      setting: "常年降雨的封闭城市",
      socialOrder: "守夜会控制异常信息",
      powerSystem: "异常物品通过代价换取能力",
      hardRules: ["使用玄镜必然留下回声"],
      evidenceRefs,
    },
    style: {
      perspective: "第三人称限知",
      narrativeDistance: "贴近主角感知",
      proseRhythm: "短句推进，关键处留白",
      dialoguePattern: "信息不对称式对话",
      suspensePattern: "先展示异常结果，再追查原因",
      evidenceRefs,
    },
    foreshadows: [{
      id: "foreshadow-red-tower",
      title: "赤塔显影",
      setup: "玄镜首次映出赤塔",
      payoff: "赤塔被确认是真实地点",
      status: "paid-off",
      chapterStart: 1,
      chapterEnd: 3,
      evidenceRefs,
    }],
    domain: {
      characters: [domain("character-lin", "character", "林簿")],
      factions: [domain("faction-watch", "faction", "守夜会")],
      locations: [domain("location-rain-city", "location", "雨城")],
      artifacts: [domain("artifact-mirror", "artifact", "玄镜")],
      rules: [domain("rule-echo", "rule", "回声律")],
      resources: [],
      relations: [{
        id: "relation-lin-mirror",
        sourceAssetId: "character-lin",
        targetAssetId: "artifact-mirror",
        kind: "holds",
        summary: "林簿被迫持有玄镜",
        evidenceRefs,
      }],
      timelines: [domain("timeline-opening", "timeline", "开局时间线")],
    },
    reverseOutline: [{
      id: "engine",
      type: "story-engine",
      title: "调查与暴露",
      summary: "每次取得线索都会增加身份暴露风险",
      evidenceRefs,
    }],
  } as TianwangCompleteAssetBundle;
}
