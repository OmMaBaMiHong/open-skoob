export interface CreationRelation {
  from: string;
  to: string;
  type: string;
  evidence?: string;
  chapters?: number[];
}

interface ProjectionPort {
  projectStructuredRelations(graphId: string, input: {
    entities?: ReadonlyArray<{ name: string; type?: string }>;
    relations: ReadonlyArray<CreationRelation>;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<{ processed: number; pending: CreationRelation[] }>;
}

export async function projectCreationGraphOutput(graph: ProjectionPort, input: {
  graphId: string;
  output?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  assertActive?: () => void | Promise<void>;
}): Promise<{ processed: number; pending: CreationRelation[] }> {
  input.signal?.throwIfAborted();
  await input.assertActive?.();
  const supplied = input.output?.relations;
  if (!Array.isArray(supplied)) throw new Error("产物未提供结构化关系，原文已保留；不自动追加模型抽取。");
  const warnings: string[] = [];
  const relations: CreationRelation[] = [];
  for (const [index, value] of supplied.entries()) {
    const row = record(value);
    const from = string(row.from ?? row.source), to = string(row.to ?? row.target), type = string(row.type ?? row.relation);
    if (!from || !to || !type) { warnings.push(`第${index + 1}条关系缺少端点或类型，已保留原始输出`); continue; }
    relations.push({ ...row, from, to, type,
      ...(typeof row.evidence === "string" ? { evidence: row.evidence } : {}),
      ...(Array.isArray(row.chapters) ? { chapters: row.chapters.filter((v): v is number => Number.isInteger(v) && Number(v) > 0) } : {}),
    });
  }
  const entities = (Array.isArray(input.output?.entities) ? input.output.entities : []).flatMap(value => {
    const row = record(value), name = string(row.name), type = string(row.type);
    return name ? [{ name, ...(type ? { type } : {}) }] : [];
  });
  const result = relations.length ? await graph.projectStructuredRelations(input.graphId, {
    entities, relations, signal: input.signal, assertActive: input.assertActive,
  }) : { processed: 0, pending: [] };
  input.signal?.throwIfAborted();
  await input.assertActive?.();
  if (result.pending.length) warnings.push(`${result.pending.length}条关系端点缺失或不唯一，未自动认领身份`);
  if (warnings.length) throw new Error(warnings.join("；"));
  return result;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
