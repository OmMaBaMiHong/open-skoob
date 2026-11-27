import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), clientQuery: vi.fn(), clientRelease: vi.fn(), invalidate: vi.fn(),
  agentCoverKey: "legacy-cover", origin: "user:owner", media: [] as Array<Record<string, unknown>>, selectedWorkMedia: "work-selected-image",
  connectCount: 0, txCalls: [] as Array<{ sql: string; params?: unknown[] }>, locked: false, lockWaiters: [] as Array<() => void>,
  acquire: undefined as undefined | (() => Promise<void>), releaseLock: undefined as undefined | (() => void) }));
const source=vi.hoisted(()=>({text:vi.fn(),bytes:vi.fn(),remove:vi.fn()}));
vi.mock("../db/pool.js", () => ({
  queryStrict: db.query,
  requirePool: () => ({ connect: async () => { db.connectCount++; return { query: db.clientQuery, release: db.clientRelease }; } }),
}));
vi.mock("../agents/profile-read-cache.js", () => ({ invalidateProfileReads: db.invalidate }));
vi.mock("../db/source-store.js",()=>({isSourceStoreEnabled:()=>true,putSourceObject:vi.fn(),readSourceObjectBytes:source.bytes,
  readSourceObjectText:source.text,deleteObjectsStrict:source.remove}));
import { createAgentMedia, setAgentMediaPrimary } from "../db/agent-media-store.js";
import { clearAgentMediaPrimary } from "../db/agent-media-store.js";
import {recoverAgentMediaOriginal} from "../agent-media/write.js";

beforeEach(() => {
  db.agentCoverKey = "legacy-cover";
  db.origin = "user:owner";
  db.connectCount = 0;
  db.txCalls = [];
  db.locked = false;
  db.lockWaiters = [];
  db.acquire = async () => {
    if (!db.locked) { db.locked = true; return; }
    await new Promise<void>(resolve => db.lockWaiters.push(resolve));
  };
  db.releaseLock = () => {
    const next = db.lockWaiters.shift();
    if (next) next(); else db.locked = false;
  };
  db.media = [{ id: "10", agent_id: "7", media_type: "image", object_key: "agents/7/media/old", voice_ref: null,
    view: "front", purpose: "reference", source: "upload", file_name: "old.png", content_type: "image/png",
    byte_size: "3", created_by_user_id: "owner", created_at: new Date("2026-10-24T00:00:00Z") }];
  db.selectedWorkMedia = "work-selected-image";
  db.invalidate.mockReset();
  source.text.mockReset();source.bytes.mockReset().mockResolvedValue(new Uint8Array([1,2,3]));source.remove.mockReset().mockResolvedValue(undefined);
  db.query.mockReset();
  db.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM agent WHERE uid=$1")) return [{ id: "7", uid: "agent-a", name: "林微", owner_user_id: "owner", origin: db.origin, cover_key: db.agentCoverKey }];
    if (sql.includes("INSERT INTO agent_media") && sql.includes("'legacy-cover'")) {
      const row = { id: "12", agent_id: String(params[0]), media_type: "image", object_key: params[1], voice_ref: null,
        view: "", purpose: "legacy-primary", source: "legacy-cover", file_name: "", content_type: "",
        byte_size: null, created_by_user_id: null, created_at: new Date("2026-10-24T00:00:00Z") };
      db.media.push(row); return [row];
    }
    if (sql.includes("INSERT INTO agent_media") && sql.includes("VALUES ($1,$2,$3,NULL")) {
      const row={id:"11",agent_id:String(params[0]),media_type:params[1],object_key:params[2],voice_ref:null,
        view:params[3],purpose:params[4],source:params[5],file_name:params[6],content_type:params[7],byte_size:String(params[8]),
        created_by_user_id:params[9],created_at:new Date("2026-10-26T00:00:00Z")};
      db.media.push(row);return [row];
    }
    if (sql.includes("INSERT INTO agent_media")) {
      const row = { id: "11", agent_id: String(params[0]), media_type: params[1], object_key: params[2], voice_ref: params[3],
        view: params[4], purpose: params[5], source: params[6], file_name: params[7], content_type: params[8],
        byte_size: params[9] == null ? null : String(params[9]), created_by_user_id: params[10], created_at: new Date("2026-10-24T00:00:00Z") };
      db.media.push(row); return [row];
    }
    if (sql.includes("FROM agent_media WHERE agent_id=$1 AND object_key=$2")) {
      return db.media.filter(row => row.agent_id === String(params[0]) && row.object_key === params[1]);
    }
    if (sql.includes("FROM agent_media WHERE id=$1 AND agent_id=$2")) {
      return db.media.filter(row => row.id === String(params[0]) && row.agent_id === String(params[1]));
    }
    if (sql.includes("UPDATE agent SET cover_key=$2")) { db.agentCoverKey = String(params[1]); return []; }
    return [];
  });
  db.clientQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    db.txCalls.push({ sql, params });
    if (sql === "BEGIN") return { rows: [] };
    if (sql.includes("FOR UPDATE")) await db.acquire?.();
    if (sql === "COMMIT" || sql === "ROLLBACK") { db.releaseLock?.(); return { rows: [] }; }
    return { rows: await db.query(sql, params) };
  });
});

it("concurrent recovery of one stored original registers one Agent media row in the existing Agent-row transaction",async()=>{
  const recoveryId="12345678-1234-1234-1234-123456789abc",objectKey=`agents/7/media/${recoveryId}`;
  source.text.mockResolvedValue(JSON.stringify({version:1,recoveryId,agentUid:"agent-a",agentId:7,objectKey,
    contentType:"image/png",mediaType:"image",source:"generated",view:"侧面",purpose:"角色定妆",fileName:"side.png",byteSize:3,createdByUserId:"owner"}));
  const [first,second]=await Promise.all([recoverAgentMediaOriginal("agent-a",recoveryId),recoverAgentMediaOriginal("agent-a",recoveryId)]);
  expect(first.id).toBe(second.id);expect(db.media.filter(row=>row.object_key===objectKey)).toHaveLength(1);
  const inserts=db.txCalls.filter(item=>item.sql.includes("INSERT INTO agent_media"));expect(inserts).toHaveLength(1);
  expect(db.txCalls.filter(item=>item.sql.includes("FOR UPDATE"))).toHaveLength(2);
  expect(db.agentCoverKey).toBe("legacy-cover");expect(db.selectedWorkMedia).toBe("work-selected-image");
  expect(source.remove.mock.calls.every(([keys])=>keys.every((key:string)=>key.includes("/media-recovery/")))).toBe(true);
});

it("registers another original image without changing the Agent primary or a work-selected image", async () => {
  const row = await createAgentMedia({ agentUid: "agent-a", mediaType: "image", objectKey: "agents/7/media/new", source: "upload", byteSize: 3 });
  expect(row.id).toBe(11);
  expect(db.agentCoverKey).toBe("legacy-cover");
  expect(db.selectedWorkMedia).toBe("work-selected-image");
  expect(db.query.mock.calls.some(([sql]) => String(sql).startsWith("UPDATE agent SET cover_key"))).toBe(false);
});

it("selects only a media row belonging to this Agent and updates its cover_key", async () => {
  const selected = await setAgentMediaPrimary("agent-a", 10);
  expect(selected.media.id).toBe(10);
  expect(db.agentCoverKey).toBe("agents/7/media/old");
  expect(db.media).toContainEqual(expect.objectContaining({ object_key: "legacy-cover", source: "legacy-cover", media_type: "image" }));
  expect(db.selectedWorkMedia).toBe("work-selected-image");
  const insertLegacy = db.query.mock.calls.findIndex(([sql]) => String(sql).startsWith("INSERT INTO agent_media"));
  const updatePrimary = db.query.mock.calls.findIndex(([sql]) => String(sql).startsWith("UPDATE agent SET cover_key"));
  expect(insertLegacy).toBeGreaterThan(-1);
  expect(insertLegacy).toBeLessThan(updatePrimary);
  expect(db.query.mock.calls.filter(([sql]) => String(sql).startsWith("UPDATE agent SET cover_key"))).toHaveLength(1);
  expect(db.query.mock.calls.every(([sql]) => !String(sql).includes("JOIN"))).toBe(true);
});

it("does not let a media ID owned by another Agent become this Agent's primary", async () => {
  await expect(setAgentMediaPrimary("agent-a", 99)).rejects.toThrow("AGENT_MEDIA_NOT_FOUND");
  expect(db.agentCoverKey).toBe("legacy-cover");
  expect(db.query.mock.calls.some(([sql]) => String(sql).startsWith("UPDATE agent SET cover_key"))).toBe(false);
});

it("clears the primary and indexes the current legacy image in one locked transaction, then invalidates UID and book origin", async () => {
  db.origin = "book:book-42";
  await clearAgentMediaPrimary("agent-a");
  expect(db.agentCoverKey).toBe("");
  expect(db.media).toContainEqual(expect.objectContaining({ object_key: "legacy-cover", source: "legacy-cover", media_type: "image" }));
  expect(db.connectCount).toBe(1);
  expect(db.txCalls.map(call => call.sql)).toEqual([
    "BEGIN",
    expect.stringContaining("FOR UPDATE"),
    expect.stringContaining("FROM agent_media WHERE agent_id=$1 AND object_key=$2"),
    expect.stringContaining("INSERT INTO agent_media"),
    "UPDATE agent SET cover_key=$2, updated_at=now() WHERE id=$1",
    "COMMIT",
  ]);
  expect(db.invalidate).toHaveBeenCalledWith({ uid: "agent-a", bookId: "book-42", projection: "pg" });
});

it("serializes a concurrent primary selection and clear as complete Agent-row transactions", async () => {
  await Promise.all([clearAgentMediaPrimary("agent-a"), setAgentMediaPrimary("agent-a", 10)]);
  const updates = db.txCalls.filter(call => call.sql.startsWith("UPDATE agent SET cover_key"));
  expect(updates).toHaveLength(2);
  expect(db.txCalls.filter(call => call.sql.includes("FOR UPDATE"))).toHaveLength(2);
  expect(db.connectCount).toBe(2);
  // The final primary is the last committed mutation, proving the selected image is not
  // overwritten by a stale clear that read the previous cover outside the row lock.
  expect(db.agentCoverKey).toBe(updates.at(-1)?.params?.[1]);
  expect(db.txCalls.filter(call => call.sql === "COMMIT")).toHaveLength(2);
});
