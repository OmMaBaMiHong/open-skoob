import { describe, expect, it } from "vitest";
import { Channel } from "./channel.js";

describe("simulation channel", () => {
  it("does not retain replies after delivering them to a waiting agent", async () => {
    const channel = new Channel();
    const pending = channel.readFromSendQueue("action-1");
    await channel.sendTo({ messageId: "action-1", actionInfo: [1, null, "ok"] });
    await pending;
    expect((channel as unknown as { sendDict: Map<string, unknown> }).sendDict.size).toBe(0);
  });
});

it("rejects all waiters when a platform crashes", async () => {
  const channel = new Channel();
  const response = expect(channel.readFromSendQueue("lost")).rejects.toThrow("crash");
  const receive = expect(channel.receiveFrom()).rejects.toThrow("crash");
  channel.close(new Error("crash"));
  await Promise.all([response, receive]);
  await expect(channel.writeToReceiveQueue([])).rejects.toThrow("crash");
});
