/** 公共模板可预览；用户私有图谱仍按归属隔离。 */
import type { Context } from "hono";
import { graphAccessGate } from "./resource-access.js";
export async function platformSampleGate(c: Context, slug: string): Promise<Response | null> {
  return graphAccessGate(c, slug);
}
