import { expect, it } from "vitest";
import { creationIdentity } from "./creation-tools.js";

it("keeps creation identity independent across users, sessions and confirmed proposals", () => {
  const first = creationIdentity("12", "session-a", "book-create");
  expect(creationIdentity("12", "session-a", "book-create")).toBe(first);
  expect(creationIdentity("13", "session-a", "book-create")).not.toBe(first);
  expect(creationIdentity("12", "session-b", "book-create")).not.toBe(first);
  expect(creationIdentity("12", "session-a", "another-proposal")).not.toBe(first);
  expect(first).toMatch(/^[a-f0-9]{40}$/u);
});
