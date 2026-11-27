import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FilePlayRepository,
  InMemoryPlayRepository,
  PlayService,
  SqlitePlayRepository,
  applyPlayMutation,
  type PlayMutation,
} from "../src/index.ts";

const seed: PlayMutation = {
  eventId: "seed",
  turn: 0,
  actionKind: "look",
  summary: "World created",
  entities: {
    upsert: [
      { id: "actor_player", type: "actor", label: "Mara", summary: "Engineer", status: "ready", createdEventId: "seed" },
      { id: "tower", type: "location", label: "Tower", summary: "Silent", status: "locked", createdEventId: "seed" },
      { id: "signal", type: "evidence", label: "Signal", summary: "Unknown source", status: "hinted", createdEventId: "seed" },
    ],
  },
  edges: { upsert: [], expire: [] },
  stateSlots: { upsert: [{ id: "pressure", ownerEntityId: "actor_player", kind: "pressure", label: "Pressure", value: 1, updatedEventId: "seed" }] },
  evidence: { transitions: [] },
  blocked: false,
  blockedReason: "",
  notes: [],
};

test("Play reducer applies bounded graph mutations and records blocked events", () => {
  const state = applyPlayMutation(undefined, seed, "begin", "2026-01-01T00:00:00.000Z");
  const moved = applyPlayMutation(state, {
    eventId: "evt-1", turn: 1, actionKind: "move", summary: "Mara enters the tower",
    entities: { upsert: [] },
    edges: { upsert: [{ id: "at", fromId: "actor_player", type: "at", toId: "tower", value: {}, validFromEventId: "evt-1", validUntilEventId: null, sourceEventId: "evt-1", visibility: {} }], expire: [] },
    stateSlots: { upsert: [{ id: "pressure", ownerEntityId: "actor_player", kind: "pressure", label: "Pressure", value: 2, updatedEventId: "evt-1" }] },
    evidence: { transitions: [{ entityId: "signal", from: "hinted", to: "seen", reason: "heard clearly" }] },
    blocked: false, blockedReason: "", notes: [],
  }, "enter");
  assert.equal(moved.events.length, 2);
  assert.equal(moved.edges[0]?.toId, "tower");
  assert.equal(moved.entities.find((entity) => entity.id === "signal")?.status, "seen");
  assert.equal(moved.stateSlots[0]?.value, 2);

  const blocked = applyPlayMutation(moved, {
    eventId: "evt-2", turn: 2, actionKind: "move", summary: "",
    entities: { upsert: [{ id: "intruder", type: "actor", label: "Intruder", status: "active", summary: "", createdEventId: "evt-2" }] },
    edges: { upsert: [], expire: [] }, stateSlots: { upsert: [] }, evidence: { transitions: [] },
    blocked: true, blockedReason: "Door sealed", notes: [],
  }, "force door");
  assert.equal(blocked.events.length, 3);
  assert.equal(blocked.events[2]?.outcomeSummary, "Door sealed");
  assert.equal(blocked.entities.some((entity) => entity.id === "intruder"), false);

  assert.throws(() => applyPlayMutation(moved, {
    ...seed, eventId: "evt-3", turn: 3,
    edges: { upsert: [{ id: "bad", fromId: "actor_player", type: "at", toId: "missing", value: {}, validFromEventId: "evt-3", validUntilEventId: null, sourceEventId: "evt-3", visibility: {} }], expire: [] },
  }, "bad edge"), /missing endpoint/);
  assert.throws(() => applyPlayMutation(moved, {
    ...seed, eventId: "evt-3", turn: 3,
    entities: { upsert: [] },
    evidence: { transitions: [{ entityId: "signal", from: "seen", to: "hinted", reason: "regress" }] },
  }, "regress"), /cannot regress/);
});

test("Play service supports free and choice runs, persistence, and optional image briefs", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-play-"));
  const worker = {
    async createWorld() { return seed; },
    async interpret(input: { action: string }) { return { actionKind: "move" as const, intent: input.action, manner: "", risk: "", secondaryActions: [] }; },
    async mutate() { return { ...seed, eventId: "evt-1", turn: 1, summary: "Entered", entities: { upsert: [] } }; },
    async render() { return { narration: "The tower opens.", choices: ["Listen", "Climb"] }; },
  };
  const service = new PlayService(new FilePlayRepository(root), worker);
  const created = await service.createRun({ storyId: "demo", runId: "free-run", mode: "free" });
  assert.equal(created.media.status, "media_pending");
  assert.equal(created.media.briefs.some((brief) => brief.subjectType === "location"), true);
  const turn = await service.act("free-run", "enter tower");
  assert.equal(turn.narration, "The tower opens.");
  assert.equal(turn.state.events.length, 2);
  await assert.rejects(() => service.act("free-run", ""), /Action is required/);

  const reloaded = await new FilePlayRepository(root).get("free-run");
  assert.equal(reloaded?.events.length, 2);

  const choiceService = new PlayService(new InMemoryPlayRepository(), worker);
  await choiceService.createRun({ storyId: "demo", runId: "choice-run", mode: "choice" });
  await assert.rejects(() => choiceService.act("choice-run", "invented"), /available choice/);
  await choiceService.act("choice-run", "Listen", { availableChoices: ["Listen"] });

  const sqlite = new SqlitePlayRepository(join(root, "runs.sqlite"));
  await sqlite.save({ ...created.state, id: "sqlite-run" });
  sqlite.close();
  const reopened = new SqlitePlayRepository(join(root, "runs.sqlite"));
  assert.equal((await reopened.get("sqlite-run"))?.storyId, "demo");
  reopened.close();
});
