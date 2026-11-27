import { expect, it } from "vitest";
import { relationshipCandles } from "../agent/general/relationship-trend.js";
it("calculates original message-balance candles with quoted multiline CSV and evidence indices", () => {
  const result = relationshipCandles('timestamp,sender,message,event\r\n2026-10-01 08:00:00,me,"周六,有空吗？",邀约\r\n2026-10-01 09:00:00,other,"有空\n一起喝咖啡",兑现\r\n2026-10-01 10:00:00,other,"好""呀",\r\n2026-10-02 08:00:00,me,见面了,');
  expect(result).toMatchObject({ metric: "message_balance", messages: 4 });
  expect(result.candles[0]).toMatchObject({ open: 0, high: 1, low: -1, close: 1, mine: 1, other: 2, events: [{ messageIndex: 1, text: "邀约" }, { messageIndex: 2, text: "兑现" }] });
  expect(result.candles[1]).toMatchObject({ open: 1, high: 1, low: 0, close: 0 });
});
it("rejects unknown speaker, reversed time and fabricated empty records", () => {
  for (const csv of ['timestamp,sender,message\n2026-10-01 08:00:00,unknown,好', 'timestamp,sender,message\n2026-10-02 08:00:00,me,好\n2026-10-01 08:00:00,other,好', 'timestamp,sender,message\n2026-10-01 08:00:00,me,']) expect(() => relationshipCandles(csv)).toThrow();
});
it("supports date-only timestamps like the original and rejects invalid calendar dates", () => {
  expect(relationshipCandles('timestamp,sender,message\n2026-10-01,me,好吗\n2026-10-01 09:00:00,other,好').messages).toBe(2);
  expect(() => relationshipCandles('timestamp,sender,message\n2026-02-31,me,好')).toThrow();
});
