import { expect, it } from "vitest";
import { skillAppliesToDomain, skillAppliesToOutput } from "./skill-classification.js";

it("general creative applicability does not imply every target medium", () => {
  const skill = { creationDomains: ["general"], outputModalities: ["text"] } as const;
  expect(skillAppliesToDomain(skill, "motion_comic")).toBe(true);
  expect(skillAppliesToOutput(skill, "text")).toBe(true);
  expect(skillAppliesToOutput(skill, "video")).toBe(false);
  expect(skillAppliesToOutput({}, "image")).toBe(false);
});
