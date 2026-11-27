import { describe, expect, it } from "vitest";
import { dedupeWorldviewRoles } from "../agents/creation-cycle.js";

describe("writer prompt role dedupe", () => {
  it("drops only cards already present in the character slice and keeps every other role", () => {
    const worldview = { storyFrame: "旧城", roles: [{ name: "林簿", persona: "a" }, { name: "苏醒", persona: "b" }, { name: "稽查员", persona: "c" }] };
    const character = { roles: [{ name: "林簿", persona: "a" }], source: "cycle-manifest" };
    expect(dedupeWorldviewRoles(worldview, character)).toEqual({ storyFrame: "旧城", roles: [{ name: "苏醒", persona: "b" }, { name: "稽查员", persona: "c" }] });
  });

  it("leaves the worldview untouched when there is nothing to dedupe", () => {
    const worldview = { storyFrame: "旧城", roles: [{ name: "林簿" }] };
    expect(dedupeWorldviewRoles(worldview, { roles: [] })).toBe(worldview);
    expect(dedupeWorldviewRoles(worldview, undefined)).toBe(worldview);
  });
});
