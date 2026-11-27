/**
 * Adapted from Graphiti's exact edge deduplication fast path and string normalization.
 * Copyright 2024, Zep Software, Inc. Licensed under the Apache License, Version 2.0.
 * https://www.apache.org/licenses/LICENSE-2.0
 * Source: getzep/graphiti@16cdf7045378c8d53ae01f94e2fa60d238cb0f68,
 * graphiti_core/utils/maintenance/{edge_operations,dedup_helpers}.py.
 * Modified for TypeScript: preserve novel chapter intervals, assertion and event identity in the key.
 * Distributed on an AS IS BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.
 */
export interface RelationFact {
  readonly summary: string;
  readonly rawKind: string;
  /** 持续关系的一次观察，还是一次性事件。老数据缺省按关系。 */
  readonly nature?: "relation" | "event";
  readonly assertion?: "affirmed" | "negated" | "uncertain";
  readonly sense?: string;
  readonly eventId?: string;
  readonly validFromChapter?: number;
  readonly validToChapter?: number;
  readonly evidenceRanges: readonly {readonly start:number;readonly end:number}[];
}
export function uniqueRelationFacts(facts:readonly RelationFact[]):RelationFact[] {
  const seen=new Map<string,RelationFact>();
  for(const fact of facts) {
    const key=JSON.stringify([fact.summary.toLowerCase().replace(/\s+/gu," ").trim(),fact.rawKind,fact.nature??"relation",
      fact.assertion??"affirmed",fact.sense??"",fact.eventId??"",fact.validFromChapter??null,fact.validToChapter??null,
      [...fact.evidenceRanges].sort((a,b)=>a.start-b.start||a.end-b.end)]);
    if(!seen.has(key)) seen.set(key,fact);
  }
  return [...seen.values()];
}
