import { expect, test } from "bun:test";
import cases from "../../schema/fixtures/cross-device-audio.json";
import type { RecordV1 } from "../../packages/record/index.ts";
import { matchAudioScenes, type AudioMatchScene } from "../src/audio-match.ts";
import { readAudioMatchScenes, saveLineRoles, saveLines } from "../src/conversations.ts";
import { markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { DistillStore } from "../src/distill/store.ts";
import { fixture, setup } from "./helpers.ts";

interface Expected {
  relations: { mac: string; android: string; decision: string; reason?: string; offsetMs?: number; overlap?: string[][]; foldRoots?: string[] }[];
  keptRoots: string[];
  derivedAllowedIds: string[];
}
type Case = (typeof cases)[number];
type TestRecord = Case["records"][number];
const from = Date.parse("2026-01-01Z"), to = Date.parse("2027-01-01Z");

function record(input: TestRecord): RecordV1 {
  return fixture({
    id: input.rootId,
    device: input.device,
    source: input.source,
    source_ref: "fixture-" + input.rootId,
    kind: "span",
    t_start: input.t_start,
    t_end: input.t_end,
    context: { app: input.app },
    body: input.body,
    sensitivity: input.sensitivity as RecordV1["sensitivity"],
    capture: { method: "asr" },
  });
}

function check(scenes: AudioMatchScene[], expected: Expected) {
  const result = matchAudioScenes(scenes);
  expect(matchAudioScenes(scenes.slice().reverse().map(scene => ({
    ...scene, roots: scene.roots.slice().reverse(),
  })))).toEqual(result);
  expect(result.map(pair => [pair.mac.id, pair.android.id, pair.decision])).toEqual(
    expected.relations.map(pair => [pair.mac, pair.android, pair.decision]),
  );
  for (const [i, pair] of result.entries()) {
    const wanted = expected.relations[i]!;
    if ("offsetMs" in wanted) expect(pair.offsetMs).toBe(wanted.offsetMs ?? null);
    if (wanted.reason !== undefined) expect(pair.reason).toBe(wanted.reason);
    if (wanted.overlap !== undefined) expect(pair.overlap).toEqual(wanted.overlap.map(([start, end]) =>
      ({ startMs: Date.parse(start!), endMs: Date.parse(end!) })));
    expect(pair.fold?.rootIds ?? []).toEqual(wanted.foldRoots ?? []);
    if (pair.decision === "fold_shorter") expect(pair.anchorCount).toBeGreaterThanOrEqual(3);
  }
  const covered = new Set(result.flatMap(pair => pair.fold?.rootIds ?? []));
  const kept = scenes.flatMap(scene => scene.roots).filter(root => !covered.has(root.rootId));
  expect(kept.map(root => root.rootId).sort()).toEqual(expected.keptRoots);
  // These are the roots a future consumer could derive from. This test only
  // checks input eligibility and proposed folds; it does not run a consumer.
  expect(kept.filter(root => !root.private && !root.excluded).map(root => root.rootId).sort()).toEqual(expected.derivedAllowedIds);
  return result;
}

for (const sample of cases) {
  test(sample.name, () => {
    const first = setup(), second = setup();
    try {
      const records = sample.records.map(record);
      expect(first.db.ingest(records).accepted).toBe(records.length);
      expect(second.db.ingest(records.slice().reverse()).accepted).toBe(records.length);
      const scenes = readAudioMatchScenes(first.db.db, from, to);
      const initial = check(scenes, sample.expected);
      expect(matchAudioScenes(readAudioMatchScenes(second.db.db, from, to))).toEqual(initial);
      for (const change of sample.updates) {
        const original = records.find(r => r.id === change.rootId)!;
        if (change.kind === "replay") {
          expect(first.db.ingest([original]).duplicates).toBe(1);
        } else if (change.kind === "correction") {
          const result = first.db.ingest([fixture({
            id: change.versionId, source: "manual.correction", corrects: original.id,
            t_start: change.t_start, device: original.device, body: change.body,
            sensitivity: change.sensitivity as RecordV1["sensitivity"],
          })]);
          expect(result.accepted).toBe(1);
        } else if (change.kind === "exclude") {
          expect(markDistillExclusions(new DistillStore(first.db), new Set([original.id]), Date.now())).toBe(1);
        } else if (change.kind === "delete") {
          expect(first.db.delete(original.id)).toBe(true);
        } else {
          throw new Error(`Unknown fixture update: ${change.kind}`);
        }
        const updated = readAudioMatchScenes(first.db.db, from, to);
        const result = check(updated, change.expected);
        if (change.kind === "correction" && result[0]?.fold) {
          const version = first.db.effective(original.id)!.id;
          expect(result[0].aligned.flatMap(anchor => anchor.android).every(line => line.versionId === version)).toBe(true);
          // A late-arriving correction with an older record time leaves the effective text alone.
          expect(version).toBe(sample.updates.find(step => step.kind === "correction")!.versionId!);
        }
      }
    } finally {
      first.cleanup();
      second.cleanup();
    }
  });
}

test("hidden Mac playback lines cannot supply anchors", () => {
  const ctx = setup();
  try {
    const sample = cases[0]!;
    const records = sample.records.map(record);
    expect(ctx.db.ingest(records).accepted).toBe(2);
    const hidden = records[0]!.body.split("\n").slice(0, 4).map(line =>
      ({ at: line.slice(1, 9), hidden: true, speaker_id: null }));
    saveLines(ctx.db, records[0]!.source_ref!, hidden);
    const result = matchAudioScenes(readAudioMatchScenes(ctx.db.db, from, to));
    expect(result[0]?.decision).toBe("keep_both");
    expect(result[0]?.anchorCount).toBeLessThan(3);
  } finally { ctx.cleanup(); }
});

test("Mac lines relabelled after voice confirmation reach the matcher as 我", () => {
  const ctx = setup();
  try {
    const records = cases[0]!.records.map(record);
    expect(ctx.db.ingest(records).accepted).toBe(2);
    const mac = records.find(r => r.source === "mac.audio")!;
    // Line 1 was transcribed as 对方 1; the confirmed voice says it was the user.
    const second = mac.body.split("\n")[1]!;
    expect(second).toContain("对方 1");
    saveLineRoles(ctx.db, mac.source_ref!, mac.id, [{ at: second.slice(1, 9), line_index: 1, role: "self" }]);
    const root = readAudioMatchScenes(ctx.db.db, from, to).flatMap(scene => scene.roots).find(r => r.rootId === mac.id)!;
    expect(root.turns.find(turn => turn.lineIndex === 1)?.speaker).toBe("我");
  } finally { ctx.cleanup(); }
});
