/**
 * Engine-local tool spec helper — replaces the ai SDK `tool()` in the ported
 * wonderwall engine. Produces a plain `{ description, parameters }` object;
 * the LlmGateway implementation converts these to its provider's format.
 */
import { z } from "zod";
import type { EngineToolSpec } from "../services/llm/gateway.js";

export function engineTool(spec: {
  description: string;
  parameters: z.ZodTypeAny;
}): EngineToolSpec {
  return spec;
}
