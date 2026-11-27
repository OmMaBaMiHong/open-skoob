import { useEffect, useState } from "react";
import { fetchDeconstructionVocabulary } from "./api";

/**
 * 关系类型 → 中文的**内置兜底**。
 *
 * 受控词表活在库里、可以新增，所以这张表不再是事实源，只是接口没回来之前
 * （或没登录、离线）的垫底。真正的展示名走 `useRelationTypeLabels()`。
 */
export const BUILTIN_REL_TYPE_ZH: Readonly<Record<string, string>> = {
  KIN_OF: "亲属", LOVES: "婚恋", MENTORS: "师徒", FELLOW_OF: "同门",
  SUBORDINATE_TO: "从属", MEMBER_OF: "成员", ALLIED_WITH: "同盟", FRIEND_OF: "朋友",
  HOSTILE_TO: "敌对", TRADES_WITH: "交易", EXPLOITS: "利用", OWNS: "持有",
  LOCATED_IN: "位于", RELATED_TO: "其他关联",
  HAS_ENTITY: "包含",
};

/** 全进程取一次就够：词表是平台级的，不随书、不随用户变。 */
let pending: Promise<Readonly<Record<string, string>>> | undefined;

function load(): Promise<Readonly<Record<string, string>>> {
  return (pending ??= fetchDeconstructionVocabulary().then((v) => {
    if (!v) return BUILTIN_REL_TYPE_ZH;
    const map: Record<string, string> = { ...BUILTIN_REL_TYPE_ZH };
    // 库里有 zh 的才覆盖：新增类型如果还没填中文名，显示英文原名比显示空白强。
    for (const t of v.relations) if (t.zh) map[t.name] = t.zh;
    return map;
  }).catch(() => BUILTIN_REL_TYPE_ZH));
}

/**
 * 取关系类型的展示名。
 *
 * 返回的函数在词表到货前用内置兜底，到货后组件重渲染换成库里那份——
 * 不阻塞首屏，也不会让新增的类型一直显示成英文编码。
 */
export function useRelationTypeLabels(): (name: string) => string {
  const [map, setMap] = useState<Readonly<Record<string, string>>>(BUILTIN_REL_TYPE_ZH);
  useEffect(() => {
    let alive = true;
    void load().then((next) => { if (alive) setMap(next); });
    return () => { alive = false; };
  }, []);
  return (name: string) => map[name] ?? name;
}
