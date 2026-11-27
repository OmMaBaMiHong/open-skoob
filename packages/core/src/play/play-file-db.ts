/**
 * 单机游玩的世界图 —— **内存里改，边界上进出一次**。
 *
 * reducer 是同步的（`PlayReducerDB` 八个方法全同步），所以图必须能同步读写；
 * 而持久化要走 Postgres，那是异步的。两者的接法就是这里：图在内存，
 * 落盘/落库交给注入的 `persist`，调用方在 `close()` 时 await 一次。
 *
 * 这样 SQLite 那份实现（`play-db.ts`，同一张图的第二套语义）就不需要了。
 */
import {
  PlayEdgeSchema,
  PlayEntitySchema,
  PlayEventSchema,
  PlayStateSlotSchema,
  type PlayEdge,
  type PlayEdgeInput,
  type PlayEntity,
  type PlayEntityInput,
  type PlayEvent,
  type PlayEventInput,
  type PlayStateSlot,
  type PlayStateSlotInput,
} from "../models/play.js";
import type { PlayReducerDB } from "./play-reducer.js";

interface PlayFileDBData {
  readonly entities: Record<string, PlayEntity>;
  readonly edges: Record<string, PlayEdge>;
  readonly stateSlots: Record<string, PlayStateSlot>;
  readonly events: Record<string, PlayEvent>;
}

export interface PlayGraphSnapshot {
  readonly entities: PlayEntity[];
  readonly edges: PlayEdge[];
  readonly stateSlots: PlayStateSlot[];
  readonly events: PlayEvent[];
}

/** 把整份快照写出去。异步 —— 落库是异步的，落文件也不吃亏。 */
export type PlayGraphPersist = (snapshot: PlayGraphSnapshot) => Promise<void>;

export class PlayFileDB implements PlayReducerDB {
  private data: PlayFileDBData;
  private transactionBackup: PlayFileDBData | null = null;
  /** 有没有攒着没写出去的改动。 */
  private dirty = false;

  /**
   * @param initial 开局快照（从存储读回来的，没有就空图）
   * @param persist 落存储。省略 = 纯内存（用例与「不需要留痕」的场景）
   */
  constructor(
    initial: PlayGraphSnapshot | undefined,
    private readonly persist?: PlayGraphPersist,
  ) {
    this.data = initial ? fromSnapshot(initial) : emptyData();
  }

  upsertEntity(entity: PlayEntityInput): void {
    const parsed = PlayEntitySchema.parse(entity);
    this.data.entities[parsed.id] = parsed;
    this.persistIfNeeded();
  }

  getEntity(id: string): PlayEntity | null {
    return this.data.entities[id] ?? null;
  }

  upsertEdge(edge: PlayEdgeInput): void {
    const parsed = PlayEdgeSchema.parse(edge);
    this.data.edges[parsed.id] = parsed;
    this.persistIfNeeded();
  }

  expireEdge(edgeId: string, validUntilEventId: string): void {
    const edge = this.data.edges[edgeId];
    if (edge) {
      this.data.edges[edgeId] = { ...edge, validUntilEventId };
      this.persistIfNeeded();
    }
  }

  getCurrentEdgesForEntity(entityId: string): PlayEdge[] {
    return Object.values(this.data.edges)
      .filter((edge) => edge.validUntilEventId === null && (edge.fromId === entityId || edge.toId === entityId))
      .sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`));
  }

  getEvidenceForClaim(claimId: string): PlayEntity[] {
    return Object.values(this.data.edges)
      .filter((edge) => edge.validUntilEventId === null && edge.type === "supports" && edge.toId === claimId)
      .map((edge) => this.data.entities[edge.fromId])
      .filter((entity): entity is PlayEntity => !!entity && (entity.type === "evidence" || entity.type === "clue"))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  upsertStateSlot(slot: PlayStateSlotInput): void {
    const parsed = PlayStateSlotSchema.parse(slot);
    this.data.stateSlots[parsed.id] = parsed;
    this.persistIfNeeded();
  }

  getStateSlotsForEntity(entityId: string): PlayStateSlot[] {
    return Object.values(this.data.stateSlots)
      .filter((slot) => slot.ownerEntityId === entityId)
      .sort((a, b) => `${a.kind}:${a.label}:${a.id}`.localeCompare(`${b.kind}:${b.label}:${b.id}`));
  }

  recordEvent(event: PlayEventInput): void {
    const parsed = PlayEventSchema.parse(event);
    this.data.events[parsed.id] = parsed;
    this.persistIfNeeded();
  }

  getEvent(id: string): PlayEvent | null {
    return this.data.events[id] ?? null;
  }

  snapshot(): PlayGraphSnapshot {
    return {
      entities: Object.values(this.data.entities).sort((a, b) => a.id.localeCompare(b.id)),
      edges: Object.values(this.data.edges).sort((a, b) => a.id.localeCompare(b.id)),
      stateSlots: Object.values(this.data.stateSlots).sort((a, b) => a.id.localeCompare(b.id)),
      events: Object.values(this.data.events).sort((a, b) => a.turn - b.turn || a.id.localeCompare(b.id)),
    };
  }

  replaceWithSnapshot(snapshot: PlayGraphSnapshot): void {
    this.data = fromSnapshot(snapshot);
    this.markDirty();
  }

  /** 事务失败要回滚到进入前的样子；成功就照常标脏。 */
  transaction<T>(fn: () => T): T {
    if (this.transactionBackup) return fn();
    this.transactionBackup = cloneData(this.data);
    try {
      const result = fn();
      this.transactionBackup = null;
      this.dirty = true;
      return result;
    } catch (error) {
      const backup = this.transactionBackup;
      if (backup) this.data = backup;
      this.transactionBackup = null;
      this.dirty = true;
      throw error;
    }
  }

  /**
   * 把攒下的改动写出去。**必须 await** —— 老实现是同步 `writeFileSync`，
   * 每改一个字段写一次整份文件；现在攒到边界写一次。
   */
  async flush(): Promise<void> {
    if (!this.dirty || !this.persist) return;
    this.dirty = false;
    await this.persist(this.snapshot());
  }

  private markDirty(): void {
    if (!this.transactionBackup) this.dirty = true;
  }

  private persistIfNeeded(): void {
    this.markDirty();
  }
}

function fromSnapshot(snapshot: PlayGraphSnapshot): PlayFileDBData {
  return {
    entities: Object.fromEntries(snapshot.entities.map((e) => [e.id, PlayEntitySchema.parse(e)])),
    edges: Object.fromEntries(snapshot.edges.map((e) => [e.id, PlayEdgeSchema.parse(e)])),
    stateSlots: Object.fromEntries(snapshot.stateSlots.map((s) => [s.id, PlayStateSlotSchema.parse(s)])),
    events: Object.fromEntries(snapshot.events.map((e) => [e.id, PlayEventSchema.parse(e)])),
  };
}

function emptyData(): PlayFileDBData {
  return {
    entities: {},
    edges: {},
    stateSlots: {},
    events: {},
  };
}

function cloneData(data: PlayFileDBData): PlayFileDBData {
  return JSON.parse(JSON.stringify(data)) as PlayFileDBData;
}


