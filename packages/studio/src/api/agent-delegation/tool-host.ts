import { validateToolCall } from "@earendil-works/pi-ai";
import { decideToolPolicy, type GeneralCapability, type SkoobNativeTool } from "@skoob/core";

export interface ReadToolHostScope {
  ownerId: string;
  /** Original Skoob capability names, selected by the authenticated parent. */
  allowedToolNames: readonly string[];
  allowedResourceIds?: readonly string[];
  bookId?: string;
  sourceId?: string;
  sourceRevision?: string;
  assertActive(): Promise<void>;
}

const nativeNames = new Set(["read", "write", "edit", "bash", "exec", "python", "task", "grep", "find", "ls", "fetch", "browser", "yield_result"]);

/** The service wraps invoke with its durable child-tool receipt; this adapter owns authorization. */
export function createReadToolHost(capabilities: readonly GeneralCapability[], scope: ReadToolHostScope) {
  const allowed = new Set(scope.allowedToolNames);
  const resources = new Set([...scope.allowedResourceIds ?? [], ...[scope.bookId, scope.sourceId].filter((id): id is string => Boolean(id))]);
  const selected = new Map<string, GeneralCapability>();
  for (const capability of capabilities) {
    const name = capability.tool.name;
    if (!allowed.has(name) || !capability.available || capability.effect !== "read"
      || nativeNames.has(name) || /^(delegate_|delegation_|skoob_)/.test(name)) continue;
    const childName = `skoob_${name}`;
    if (selected.has(childName)) throw new Error("SUBTASK_TOOL_NAME_COLLISION");
    selected.set(childName, capability);
  }
  const tools: SkoobNativeTool[] = [...selected].sort(([a], [b]) => a.localeCompare(b)).map(([name, capability]) => ({
    name, description: capability.tool.description,
    parameters: JSON.parse(JSON.stringify(capability.tool.parameters)) as Record<string, unknown>,
  }));

  function assertArgumentScope(value: unknown): void {
    if (!value || typeof value !== "object") return;
    for (const [key, field] of Object.entries(value)) {
      if (key === "ownerId" && field !== scope.ownerId) throw new Error("SUBTASK_RESOURCE_SCOPE_MISMATCH");
      if (key === "bookId" || key === "sourceId") {
        const fixed = scope[key];
        if (fixed ? field !== fixed : typeof field !== "string" || !resources.has(field)) {
          throw new Error("SUBTASK_RESOURCE_SCOPE_MISMATCH");
        }
      }
      if (key === "sourceRevision" && field !== scope.sourceRevision) throw new Error("SUBTASK_RESOURCE_SCOPE_MISMATCH");
      assertArgumentScope(field);
    }
  }

  return {
    tools,
    replaySafeReads: [...selected].filter(([, capability]) => capability.replaySafe).map(([name]) => name),
    async invoke(callId: string, name: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
      signal.throwIfAborted();
      await scope.assertActive();
      const capability = selected.get(name);
      if (!capability || !capability.available || capability.effect !== "read") throw new Error("SUBTASK_TOOL_NOT_ALLOWED");
      const args = validateToolCall([capability.tool], { type: "toolCall", id: callId, name: capability.tool.name,
        arguments: JSON.parse(JSON.stringify(raw)) });
      assertArgumentScope(args);
      const resolved = await capability.resources?.(args) ?? [];
      const policy = decideToolPolicy({ actorId: scope.ownerId, toolName: capability.tool.name,
        effect: capability.effect, authorizedEffects: ["read"], resources: resolved });
      if (!policy.allowed) throw new Error(policy.code);
      if (resolved.some(resource => !resources.has(resource.id))) throw new Error("SUBTASK_RESOURCE_SCOPE_MISMATCH");
      await capability.preflight?.(args);
      // Permission or cancellation may change while resource checks are awaiting I/O.
      signal.throwIfAborted();
      await scope.assertActive();
      signal.throwIfAborted();
      return capability.tool.execute(callId, args, signal);
    },
  };
}
