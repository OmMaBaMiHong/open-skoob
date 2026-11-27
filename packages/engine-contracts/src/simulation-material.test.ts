import { expect, it } from "vitest";
import { normalizeSimulationMaterial } from "./simulation-material.js";

it("keeps complete dialogue and ordered performance with host-owned identity and provenance", () => {
  const dialogue = "不要开门。".repeat(150);
  const material = normalizeSimulationMaterial({
    scene: { time: "雨夜", location: "仓库", interiorExterior: "INT" }, purpose: "拖延开门",
    beats: [{ kind: "action", text: "按住门把手。" }, { kind: "dialogue", text: dialogue }],
    character: { uid: "forged" }, source: { bookId: "foreign" },
  }, { dialogue, character: { uid: "role-1", name: "甲" }, source: { bookId: "book", runId: "run", round: 0 } });
  expect(material).toMatchObject({ schemaVersion: 1, scene: { time: "雨夜", location: "仓库", interiorExterior: "INT" },
    purpose: "拖延开门", character: { uid: "role-1", name: "甲" }, source: { bookId: "book", runId: "run", round: 0 } });
  expect(material.beats).toEqual([{ kind: "action", text: "按住门把手。" }, { kind: "dialogue", text: dialogue }]);
});

it("lazily recovers only known legacy fields without inventing story time, location, action or purpose", () => {
  const material = normalizeSimulationMaterial(undefined, { dialogue: "我留下。", character: { name: "甲" },
    source: { bookId: "book", chapter: 3, runId: "old", round: 0, recordedAt: "2026-10-15T12:00:00Z" } });
  expect(material.scene).toEqual({});
  expect(material.purpose).toBeUndefined();
  expect(material.character.uid).toBeUndefined();
  expect(material.beats).toEqual([{ kind: "dialogue", text: "我留下。" }]);
  expect(material.source).toMatchObject({ chapter: 3, round: 0, recordedAt: "2026-10-15T12:00:00Z" });
});

it("ignores malformed optional metadata and never loses the original speech", () => {
  for (const value of ["broken JSON", { scene: null, beats: [null, { kind: "action", text: 123 }], purpose: [] }, []]) {
    expect(normalizeSimulationMaterial(value, { dialogue: "原台词" }).beats).toEqual([{ kind: "dialogue", text: "原台词" }]);
  }
});

it("reads saved JSON and preserves references when a legacy query adds known context", () => {
  const stored = JSON.stringify({ scene: { location: "门口" }, purpose: "守住入口", character: { uid: "uid", name: "甲" },
    source: { bookId: "book", runId: "run", platform: "twitter", round: 2 }, beats: [{ kind: "action", text: "侧身挡门。" }] });
  expect(normalizeSimulationMaterial(stored, { dialogue: "请回。", source: { messageId: 7, sequence: 4 } })).toMatchObject({
    character: { uid: "uid" }, source: { bookId: "book", runId: "run", round: 2, messageId: 7, sequence: 4 },
    beats: [{ kind: "action", text: "侧身挡门。" }, { kind: "dialogue", text: "请回。" }],
  });
});
