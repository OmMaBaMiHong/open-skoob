export type GeneralToolEffect = "read" | "private_write" | "workspace_exec" | "overwrite" | "publish";
export type ToolPolicyInput = {
  toolName: string;
  resources: { id: string; accessible: boolean }[];
  actorId: string;
  effect: GeneralToolEffect;
  authorizedEffects: string[];
};

/** Inputs are resolved by the host, never copied from a tool call or Skill text. */
export function decideToolPolicy(input: ToolPolicyInput):
  { allowed: true } | { allowed: false; code: "FORBIDDEN_RESOURCE" | "NEEDS_AUTHORIZATION" } {
  if (!input.actorId || input.resources.some(resource => !resource.accessible)) return { allowed: false, code: "FORBIDDEN_RESOURCE" };
  if (!input.authorizedEffects.includes(input.effect)) return { allowed: false, code: "NEEDS_AUTHORIZATION" };
  return { allowed: true };
}
