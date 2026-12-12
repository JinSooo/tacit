// Run with bun scripts/verify-private-cut.ts. No path or DB arguments are accepted.
// A protocol experiment on temporary encrypted databases and generated samples only.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { toLocalIso, ulid } from "../packages/record/index.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { conversationsIn, saveSummary, storedSummary } from "../hub/src/conversations.ts";
import { projectionHead, projectionInvalidationSince } from "../hub/src/devices/projection-store.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { QuoteMarks } from "../hub/src/quote-marks.ts";

const rate = 16_000;
type Span = readonly [number, number]; // half-open, microseconds relative to the same aligned start
const aligned: Span[] = [[0, 2_400_000], [2_450_000, 3_450_000], [2_400_000, 3_600_000], [3_600_000, 6_000_000]];

function expand(selection: Span, utterances: Span[]): Span {
  let [start, end] = selection;
  assert(start >= 0 && start < end);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [a, b] of utterances) {
      assert(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && a < b);
      if (a < end && b > start && (a < start || b > end)) {
        start = Math.min(start, a);
        end = Math.max(end, b);
        changed = true;
      }
    }
  }
  return [start, end];
}

const cut = expand([2_900_000, 3_100_000], aligned);
assert.deepEqual(cut, [2_400_000, 3_600_000]);
assert.deepEqual(expand([2_900_000, 3_100_000], [...aligned].reverse()), cut);
assert.deepEqual(expand([2_900_000, 3_100_000], [[3_300_000, 4_000_000], [2_700_000, 3_500_000]]),
  [2_700_000, 4_000_000]);
assert.throws(() => expand(cut, [[2_000_000, NaN]]));

function samples([a, b]: Span): Span {
  return [Math.floor(a * rate / 1e6), Math.ceil(b * rate / 1e6)];
}

function pcmExperiment() {
  // Simulate a phone utterance spanning two overlapping PCM chunks. Use a fresh
  // authenticated envelope for each rewritten chunk and preserve the time axis.
  const key = randomBytes(32);
  function seal(data: Buffer, name: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name));
    const bytes = Buffer.concat([cipher.update(data), cipher.final()]);
    return { iv, bytes, tag: cipher.getAuthTag() };
  }
  function open(entry: ReturnType<typeof seal>, name: string) {
    const cipher = createDecipheriv("aes-256-gcm", key, entry.iv);
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(entry.tag);
    return Buffer.concat([cipher.update(entry.bytes), cipher.final()]);
  }
  const [a, b] = samples(cut);
  assert.deepEqual(samples([100, 200]), [1, 4]); // outward rounding
  let muted = 0;
  for (const [start, end] of [[0, 52_000], [48_000, 96_000]] as const) {
    const name = "synthetic-" + start;
    const data = Buffer.alloc(2 * (end - start));
    for (let i = 0; i < end - start; i++) data.writeInt16LE(1 + i % 1000, 2 * i);
    const original = seal(data, name);
    const pcm = open(original, name);
    pcm.fill(0, 2 * (Math.max(start, a) - start), 2 * (Math.min(end, b) - start));
    const replacement = seal(pcm, name);
    assert.notDeepEqual(replacement.iv, original.iv);
    assert.throws(() => open(replacement, name + "-wrong"));
    const reopened = open(replacement, name);
    assert.equal(reopened.length, data.length);
    for (let i = start; i < end; i++) {
      const remove = i >= a && i < b;
      if (remove) muted++;
      const pos = 2 * (i - start);
      assert.equal(reopened.readInt16LE(pos), remove ? 0 : data.readInt16LE(pos));
    }
    data.fill(0); pcm.fill(0); reopened.fill(0);
  }
  key.fill(0);
  assert.equal(muted, b - a + 4000);
  return { uniqueMutedSamples: b - a, overwrittenSamples: muted, unaffectedSamples: 100_000 - muted };
}

function databaseExperiment() {
  const ctx = setup();
  const hub = ctx.db, sql = hub.db;
  const base = new Date("2026-12-02T12:00:00").getTime();
  const at = (ms: number) => toLocalIso(base + ms);
  const marker = "薄荷蜜罐";
  const before = "[12:00:00] 我：竹篮装好。", after = "[12:00:04] 我：领取纸箱。";
  const body = [before, "[12:00:03] 我：" + marker, after].join("\n");
  const devices = ["mac-abcdefgh", "android-abcdefgh"];
  function audio(device: string, label: string, text: string, start: number, end: number) {
    return fixture({ device, source: device.split("-")[0] + ".audio", source_ref: label + "-" + device,
      kind: "span", t_start: at(start), t_end: at(end), title: "对话", body: text, capture: { method: "asr" } });
  }
  try {
    const register = sql.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,?,?,?,?,'view')");
    devices.forEach((device, i) => register.run(device, "Synthetic", device.split("-")[0], Buffer.of(i + 1), at(0), at(0)));
    const old = devices.map(id => audio(id, "old", body, 0, 6000));
    const neighbor = audio(devices[0]!, "neighbor", "另一场讨论", 3600_000, 3610_000);
    assert.equal(hub.ingest([...old, neighbor]).accepted, 3);
    const snapshot = () => old.map(record => [record.id, hub.effective(record.id)?.id]);
    const shown = snapshot();
    const correction = fixture({ source: "manual.correction", corrects: old[0]!.id, body: body + "。", t_start: at(7000) });
    assert.equal(hub.ingest([correction]).accepted, 1);

    const groups = devices.map(id => conversationsIn(hub, base, base + 6000, id)[0]!);
    const summary = { title: "合成摘要", summary: marker, points: [marker] };
    for (const group of groups) {
      assert.equal(saveSummary(hub, group, summary), true);
      assert.equal(storedSummary(hub, group)?.summary, marker);
    }
    const store = new DistillStore(hub);
    const ids = old.map(record => record.id);
    store.upsertProject({ id: "case", name: "合成项目", keys: { repos: [], hosts: [], chats: [] }, brief: marker });
    store.upsertThread({ id: "pack", title: "打包", status: "active", project_id: "case", brief: marker });
    store.createFrame({ id: "f", key: "audio:synthetic", record_ids: ids, t_start_ms: base, t_end_ms: base + 6000,
      chars: 100, private: 0, status: "new" });
    store.assign("f", "pack", "user", 1);
    store.writeFact({ id: "choice", kind: "decision", text: marker, origin: "user", thread_id: "pack", project_id: "case",
      valid_at: at(0), created_at: at(0), evidence: ids });
    const day = at(0).slice(0, 10);
    store.upsertDay({ date: day, brief: marker, detail: {
      summary: marker, cutoff: at(7000), timeline: [], omitted_record_ids: [],
      items: [{ id: "talk", kind: "conversation", title: marker, description: marker, record_ids: ids,
        t_start: at(0), t_end: at(6000), active_seconds: 6, sources: old.map(r => r.source), apps: [], project_id: "case" }],
    } });
    store.setState("now", { brief: marker, detail: { threads: [] } });
    assert.equal(store.day(day)?.brief, marker);
    assert.equal(store.thread("pack")?.brief, marker);
    assert.equal(store.project("case")?.brief, marker);
    const marks = new QuoteMarks(hub);
    const start = body.indexOf(marker);
    marks.set({ record_id: old[1]!.id, version_id: old[1]!.id, start, end: start + marker.length, marked: true });
    const search = (q: string) => hub.list(new URLSearchParams({ q })).records.length;
    assert.equal(search(marker), 3);
    assert.equal(marks.list({}).marks.length, 1);
    const dbFile = readFileSync(ctx.file);
    assert(dbFile.length >= 16 && dbFile.subarray(0, 16).toString("ascii") !== "SQLite format 3\0");

    // These two surviving phrases are known by construction. A real operation
    // needs verified sentence boundaries and fresh, durable split identifiers.
    const fragments = devices.flatMap(device => [
      audio(device, "left", before, 0, cut[0] / 1000), audio(device, "right", after, cut[1] / 1000, 6000),
    ]);
    const replace = sql.transaction((expected: ReturnType<typeof snapshot>, interrupt = false) => {
      assert.deepEqual(snapshot(), expected, "preview conflict");
      assert.equal(hub.deleteMany(ids), 3);
      if (interrupt) throw new Error("synthetic loss of power before fragments");
      assert.equal(hub.ingest(fragments).accepted, fragments.length);
    });
    assert.throws(() => replace.immediate(shown), /preview conflict/);
    const approved = snapshot();
    const cursor = projectionHead(sql).seq;
    assert.throws(() => replace.immediate(approved, true), /synthetic loss/);
    assert.deepEqual(snapshot(), approved);
    assert.equal(storedSummary(hub, groups[0]!)?.summary, marker);
    assert.equal(projectionHead(sql).seq, cursor);
    replace.immediate(approved);
    assert.equal(search(marker), 0);
    assert.equal(search("竹篮"), 2);
    assert.equal(search("纸箱"), 2);
    assert.equal(hub.stored(neighbor.id)?.body, neighbor.body);
    assert.equal(marks.list({}).marks.length, 0);
    assert.equal(store.day(day)?.brief, null);
    assert.equal(store.day(day)?.detail, null);
    assert.equal(store.getState("now"), null);
    assert.equal(sql.prepare("SELECT count(*) FROM conversation_summaries").pluck().get(), 0);
    assert.equal(store.thread("pack")?.brief ?? null, null);
    assert.equal(store.project("case")?.brief ?? null, null);
    assert.equal(sql.prepare("SELECT 1 FROM facts WHERE id='choice'").get(), undefined);
    for (const group of groups) {
      assert.equal(storedSummary(hub, group), null);
      assert.equal(saveSummary(hub, group, summary), false);
    }
    const invalidation = projectionInvalidationSince(sql, cursor);
    assert.equal(invalidation.kind, "projection.invalidate");
    for (const row of old) {
      assert(invalidation.items.some(item => item.kind === "record_gone" && item.id === row.id));
      const changes = hub.deviceChanges(row.device, 0).changes;
      assert(changes.some(item => item.kind === "delete" && item.id === row.id));
      assert.equal(changes.some(item => item.kind === "correction"), false);
      assert.equal(hub.ingest([row, { ...row, id: ulid() }]).duplicates, 2);
    }
    assert.equal(hub.ingest([{ ...correction, id: ulid() }]).duplicates, 1);
    assert.equal(hub.ingest(fragments).duplicates, fragments.length);
    assert.equal(search(marker), 0);
    assert(!JSON.stringify(sql.prepare("SELECT * FROM tombstones").all()).includes(marker));
    assert.equal(sql.pragma("integrity_check", { simple: true }), "ok");

    // Negative control: a re-import with no remaining shared identifier can
    // still restore the old words. Tombstones alone cannot solve this case.
    const detached = audio(devices[1]!, "unlinked", body, 0, 6000);
    assert.equal(hub.ingest([detached]).accepted, 1);
    assert.equal(search(marker), 1);
    return { withdrawnRoots: old.length, replacedFragments: fragments.length, notices: invalidation.items.map(row => row.kind),
      replayedOriginals: 0, unlinkedCopyVisible: true, rollback: true, stalePreviewRejected: true };
  } finally { ctx.cleanup(); }
}

console.log(JSON.stringify({ pcm: pcmExperiment(), hub: databaseExperiment() }));
