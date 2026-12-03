import { expect, it } from "vitest";
import { AgentCardSchema } from "../agents/agent-sync.js";
import { canonProfileAt, canonProfileFields } from "../agent-memory/canon-profile.js";

it("preserves empty fields, appearance, tags and editable extras as each run observed them", () => {
  const base = AgentCardSchema.parse({ name: "角色", appearance: "少年", growth: "", flow_tags: ["侦察"],
    profileExtra: { novel: { voice: "轻声" }, memoryDigest: { private: true } } });
  const first = { ...base, appearance: "青年", growth: "初次历练", flow_tags: ["侦察", "登场"] };
  const second = { ...first, appearance: "成年", profileExtra: { novel: { voice: "低沉" }, lateTitle: "将军" } };
  const versions = [JSON.stringify({ runId: "first", chapter: 5, before: canonProfileFields(base), after: canonProfileFields(first) }),
    JSON.stringify({ runId: "second", chapter: 5, before: canonProfileFields(first), after: canonProfileFields(second) })];
  const before = canonProfileAt(versions, 4);
  expect(before).toMatchObject({ appearance: "少年", growth: "", flowTags: ["侦察"], profileExtra: { novel: { voice: "轻声" } } });
  expect(before.profileExtra).not.toHaveProperty("memoryDigest");
  expect(before.profileExtra).not.toHaveProperty("lateTitle");
  expect(canonProfileAt(versions, 5)).toMatchObject({ appearance: "成年", growth: "初次历练", profileExtra: { lateTitle: "将军" } });
});
