import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createUserMemoryTools } from "../agent/general/user-memory-tools.js";
import { GeneralAgentError } from "../db/general-agent-events.js";

const { retain } = vi.hoisted(() => ({ retain: vi.fn() }));
vi.mock("../agent-memory/user-memory.js", () => ({
  UserMemory: class {
    inputSource = async () => ({
      text: "继续做这集，核对第 3 镜。",
      source: { revisionId: "revision" },
    });
    freeze = async () => ({ digest: "snapshot" });
    retain = retain;
  },
}));
vi.mock("@skoob/memory", () => ({ createNativeMemoryHost: async () => ({}) }));

it("lets the agent continue its task after a definite memory input rejection", async () => {
  const { capabilities } = await createUserMemoryTools({} as Pool, {
    ownerId: "1", sessionId: "session", messageId: "message", taskId: "run",
    assertActive: async () => {},
  });
  const tool = capabilities.find(capability => capability.tool.name === "retain_user_memory")!.tool;
  const error = await tool.execute("invalid-quote", {
    key: "镜头", kind: "note", quote: "核对第 3 镜。",
  }).catch((rejection: unknown) => rejection);
  expect(error).toBeInstanceOf(GeneralAgentError);
  expect(error).toMatchObject({ code: "USER_MEMORY_QUOTE_NOT_CURRENT_INPUT", httpStatus: 400 });
  expect(retain).not.toHaveBeenCalled();
});
