import { expect, it, vi } from "vitest";
import { loadCast } from "./cast.js";

const mocks = vi.hoisted(() => ({ recall: vi.fn(async () => ({ recall: "shared-role-line" })) }));
vi.mock("@skoob/core/db", () => ({
  listBookCast: async () => [{ uid: "actor-id", name: "actor", ownerUserId: null }],
  listAgents: async () => [],
  listBookParticipantAvatars: async () => [{ uid: "avatar-id", userId: "participant", name: "avatar", persona: "shared-persona",
    profileExtra: { memoryDigest: { relations: [{ text: "private-dm" }] }, evolvedProfile: { goal: "private-growth" } } }],
  bookOwnerId: async () => "book-owner",
  requirePool: () => ({}),
}));
vi.mock("@skoob/core", () => ({ digestFromCard: vi.fn(), renderAgentMemoryDigest: () => "", readAgentExperience: mocks.recall }));

it("loads book theater reports only for book characters and shares an avatar's public profile", async () => {
  const cast = await loadCast("/unused", "story");
  expect(mocks.recall).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
    agentUid: "actor-id", memoryScope: { ownerId: "book-owner", domainId: "story", domain: "book", branchKey: "theater" },
  }), "", 400);
  expect(cast[0]?.memory).toContain("shared-role-line");
  expect(cast[1]).toMatchObject({ uid: "avatar-id", persona: "shared-persona", growth: "" });
  expect(JSON.stringify(cast)).not.toContain("private-");
});
