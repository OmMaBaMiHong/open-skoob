import { Type } from "@sinclair/typebox";
import { z } from "zod";
import type { GeneralAttachmentService } from "./attachments.js";
import { generalTextResult, type GeneralCapability } from "./tools.js";

/** Jev trend.py 的 message_balance 算法；K线不是关系质量或成功率。 */
export function relationshipCandles(csv: string, mine = "me", other = "other") {
  if (mine === other) throw new Error("请先确认双方不同的 sender 身份");
  const rows: string[][] = []; let row: string[] = [], value = "", quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i]!;
    if (char === '"' && (quoted || !value)) {
      if (quoted && csv[i + 1] === '"') { value += '"'; i++; } else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n" || char === "\r")) {
      row.push(value); value = "";
      if (char !== ",") { if (char === "\r" && csv[i + 1] === "\n") i++; if (row.some(cell => cell.trim())) rows.push(row); row = []; if (rows.length > 20001) throw new Error("聊天记录超过20000条，请缩小时间范围"); }
    } else value += char;
  }
  if (quoted) throw new Error("CSV 引号未闭合，请核对原件");
  if (value || row.length) { row.push(value); rows.push(row); }
  const header = rows.shift()?.map(cell => cell.replace(/^\uFEFF/, "").trim()) ?? [];
  const timestamp = header.indexOf("timestamp"), sender = header.indexOf("sender"), message = header.indexOf("message"), event = header.indexOf("event");
  if ([timestamp, sender, message].some(index => index < 0)) throw new Error("CSV 需要 timestamp,sender,message 三列");
  if (!rows.length || rows.length > 20000) throw new Error("聊天记录须为1–20000条，请缩小时间范围");
  const candles: { date: string; open: number; high: number; low: number; close: number; mine: number; other: number; events: { messageIndex: number; text: string }[] }[] = [];
  let balance = 0, previous = -Infinity;
  for (const [index, cells] of rows.entries()) {
    const stamp = cells[timestamp]?.trim() ?? "", at = Date.parse(stamp.length === 10 ? `${stamp}T00:00:00` : stamp);
    const datePart = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}.*)?$/.test(stamp) ? stamp.slice(0, 10) : "";
    const date = new Date(`${datePart}T00:00:00Z`);
    if (!datePart || !Number.isFinite(at) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== datePart || at < previous) throw new Error("timestamp 须为有效时间且按升序排列");
    previous = at;
    const person = cells[sender]?.trim();
    if (![mine, other].includes(person ?? "") || !cells[message]?.trim()) throw new Error("存在未确认的sender或空消息，请核对原件");
    if (candles.at(-1)?.date !== datePart) candles.push({ date: datePart, open: balance, high: balance, low: balance, close: balance, mine: 0, other: 0, events: [] });
    const candle = candles.at(-1)!; balance += person === other ? 1 : -1;
    candle.high = Math.max(candle.high, balance); candle.low = Math.min(candle.low, balance); candle.close = balance;
    if (person === mine) candle.mine++; else candle.other++;
    const text = event >= 0 ? cells[event]?.trim() : "";
    if (text) { if (text.length > 160) throw new Error("事件标注超过160字"); candle.events.push({ messageIndex: index + 1, text }); }
  }
  return { metric: "message_balance", messages: rows.length, candles };
}

export function createRelationshipTrendTool(attachments: GeneralAttachmentService, ownerId: string, sessionId: string): GeneralCapability {
  const Schema = z.object({ attachmentId: z.string().min(1), revision: z.number().int().positive(), mine: z.string().min(1).max(80), other: z.string().min(1).max(80),
    cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(90).default(31) }).strict();
  return { available: true, effect: "read", replaySafe: true, tool: { name: "analyze_relationship_trend", label: "分析关系趋势",
    description: "分析当前会话上传的聊天CSV（timestamp,sender,message，可选event）。先核对mine/other的sender映射，再计算原版逐日消息平衡K线和双方消息数；不是爱意、忠诚或回复成功率。返回原件引用及消息序号，支持按日分页，不保存关系档案。",
    parameters: Type.Object({ attachmentId: Type.String(), revision: Type.Integer({ minimum: 1 }), mine: Type.String({ minLength: 1, maxLength: 80 }), other: Type.String({ minLength: 1, maxLength: 80 }),
      cursor: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })) }, { additionalProperties: false }),
    execute: async (_callId, raw, signal) => {
      signal?.throwIfAborted(); const args = Schema.parse(raw);
      const source = await attachments.original(ownerId, sessionId, args.attachmentId, args.revision);
      if (!source.attachment.filename.toLowerCase().endsWith(".csv") || source.bytes.length > 4_000_000) throw new Error("请选择4MB以内的聊天CSV原件");
      const result = relationshipCandles(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes), args.mine, args.other);
      if (args.cursor > result.candles.length) throw new Error("趋势分页位置无效");
      const candles = result.candles.slice(args.cursor, args.cursor + args.limit);
      return generalTextResult({ ...result, candles, attachmentId: args.attachmentId, revision: args.revision, senderMapping: { mine: args.mine, other: args.other },
        nextCursor: args.cursor + candles.length < result.candles.length ? args.cursor + candles.length : null,
        note: "一条对方消息+1，一条本人消息−1；只描述消息平衡，不测量关系质量。" });
    },
  } };
}
