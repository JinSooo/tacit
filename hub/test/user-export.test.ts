import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { versionReferences } from "../src/record-catalog.ts";
import { join } from "node:path";
import type { RecordV1 } from "../../packages/record/index.ts";
import { openHistoryReadOnly, type StoredRecord } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import type { ExportManifest } from "../src/export/format.ts";
import { readUserExport } from "../src/export/read.ts";
import { writeUserExport } from "../src/export/write.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";
import { lab } from "./segment-delete-fixture.ts";

const day = "2026-06-08";
const read = (file: string) => readFileSync(file, "utf8");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const manifest = (dir: string): ExportManifest => JSON.parse(read(join(dir, "manifest.json")));
const records = (dir: string): StoredRecord[] => read(join(dir, "records.jsonl")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
const target = (base: string, name: string) => {
  const dir = join(base, name);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};

function replaceRecords(path: string, rows: RecordV1[], eol = "\n") {
  const details = manifest(path);
  const wire = rows.map(row => JSON.stringify({ t_received: details.exported_at, ...row })).join(eol) + eol;
  details.record_count = rows.length;
  details.sha256["records.jsonl"] = sha256(wire);
  writeFileSync(join(path, "records.jsonl"), wire);
  writeFileSync(join(path, "manifest.json"), JSON.stringify(details));
}

const correctionOf = (parent: RecordV1, body: string, overrides: Partial<RecordV1> = {}) =>
  fixture({ source: "manual.correction", corrects: parent.id, capture: { method: "manual" }, body, ...overrides });

async function cli(ctx: ReturnType<typeof setup>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "hub/src/cli.ts", ...args], {
    env: { ...Bun.env, RA_DATA_DIR: ctx.dir, RA_DB_KEY: ctx.config.dbKey, RA_PORT: "0", TZ: "Asia/Taipei" },
    stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (exit !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
}

function seed(ctx: ReturnType<typeof setup>) {
  updateGeneral(ctx.db, { language: "en" });
  const original = fixture({
    source: "manual.note", device: "mac-example", kind: "span",
    t_start: "2026-06-07T16:35:00Z", t_end: "2026-06-07T16:42:20Z", title: "Inspect the model bridge",
    body: "The west support needs two clips.\n\n```text\nClip A + Clip B\n```", capture: { method: "manual" },
    context: { place: "Model workshop" }, people: ["Cardboard team"],
  });
  const correction = fixture({
    source: "manual.correction", corrects: original.id, device: "mac-example", title: "Correct the clip count",
    t_start: "2026-06-08T08:52:00+08:00", body: "Use three clips on the west support.", capture: { method: "manual" },
  });
  const finalCorrection = fixture({
    source: "manual.correction", corrects: correction.id, device: "mac-example", title: "Clarify clip placement",
    t_start: "2026-06-08T08:53:00+08:00", body: "Place all three clips above the deck.", capture: { method: "manual" },
  });
  const privateRecord = fixture({ source: "manual.note", device: "mac-example", t_start: "2026-06-08T09:00:00+08:00",
    sensitivity: "private", title: "Private fictional note", body: "The hidden model is made of purple paper." });
  const withdrawn = fixture({ source: "manual.note", device: "mac-example", t_start: "2026-06-08T09:12:00+08:00",
    title: "Formerly readable note", body: "This model has an unannounced name." });
  const deleted = fixture({ source: "manual.note", device: "mac-example", t_start: "2026-06-08T09:15:00+08:00",
    title: "Discarded fictional note", body: "Delete this cardboard sketch." });
  const audio = fixture({ source: "android.audio", device: "android-example", source_ref: "fictional-audio-abc",
    kind: "span", t_start: "2026-06-08T10:20:00+08:00", t_end: "2026-06-08T10:21:00+08:00",
    title: "Workshop transcript", body: "We can cut the tabs from spare card.", capture: { method: "asr", confidence: 0.88 },
    media: [{ path: "/fictional/audio/example.m4a", kind: "audio" }] });
  expect(ctx.db.ingest([original, correction, finalCorrection, privateRecord, withdrawn, deleted, audio]).accepted).toBe(7);
  ctx.db.withdrawHistoryPrivacy(withdrawn.id, ctx.db.stored(withdrawn.id)!);
  const withdrawal = ctx.db.effective(withdrawn.id)!;
  expect(withdrawal.id).not.toBe(withdrawn.id);
  expect(ctx.db.delete(deleted.id)).toBe(true);
  const item = {
    id: "fictional-bridge", title: "Checked the model bridge", description: "Checked the west support and marked the clips.",
    t_start: original.t_start, t_end: original.t_end, active_seconds: 440,
    sources: [original.source], apps: [], record_ids: [original.id], project_id: null,
    evidence: [{ id: original.id, at: original.t_start, source: original.source, title: original.title }],
  };
  new DistillStore(ctx.db).upsertDay({ date: day, detail: {
    day_start: "2026-06-08T00:00:00+08:00", day_end: "2026-06-09T00:00:00+08:00",
    summary: "The model bridge’s west support was checked. The workshop also planned how to cut the tabs.",
    items: [item], record_ids: [original.id], omitted_record_ids: [], timeline: [],
  } });
  return { original, correction, finalCorrection, privateRecord, withdrawn, withdrawal, deleted, audio };
}

const markdown = `# 2026-06-08

The model bridge’s west support was checked. The workshop also planned how to cut the tabs.

## 00:35–00:42 · Checked the west support and marked the clips.

**Note · 2026-06-08 00:35:00+08:00** · Inspect the model bridge

    The west support needs two clips.

    \`\`\`text
    Clip A + Clip B
    \`\`\`

## Other records

**Correction · 2026-06-08 08:52:00+08:00** · Correct the clip count

    Use three clips on the west support.

**Correction · 2026-06-08 08:53:00+08:00** · Clarify clip placement

    Place all three clips above the deck.

**Recording · 2026-06-08 10:20:00+08:00** · Workshop transcript

    We can cut the tabs from spare card.

`;

test("export and restore all text with original fields while both libraries are open", async () => {
  const source = setup(), destination = setup();
  const running = startServer({ db: destination.db, token: destination.config.token, port: 0, lanPort: 0, mode: "mac" });
  try {
    const data = seed(source);
    const out = target(source.dir, "default");
    const result = await cli(source, "export", "--out", out);
    expect(result.path).toMatch(/tacit-export-\d{8}-\d{4}$/);
    expect(result.record_count).toBe(4);
    expect(await cli(source, "export", "--out", target(source.dir, "private"), "--include-private").then(r => records(r.path).map(row => row.id)))
      .toEqual([data.original.id, data.correction.id, data.finalCorrection.id, data.privateRecord.id, data.withdrawn.id, data.audio.id, data.withdrawal.id]);
    expect(records(result.path).map(row => row.id)).toEqual([data.original.id, data.correction.id, data.finalCorrection.id, data.audio.id]);
    expect(read(join(result.path, "records.jsonl"))).not.toContain("example.m4a");
    const details = manifest(result.path);
    expect(details).toMatchObject({ format: "tacit-export", version: 1, record_count: 4, include_private: false,
      date_range: { from: day, to: day },
    });
    // Windows reports synthetic POSIX mode bits. Verify archive bytes on both platforms.
    if (process.platform !== "win32") {
      for (const dir of [result.path, join(result.path, "days")]) expect(statSync(dir).mode & 0o777).toBe(0o700);
      for (const path of [...Object.keys(details.sha256), "manifest.json"]) {
        expect(statSync(join(result.path, path)).mode & 0o777).toBe(0o600);
      }
    }
    for (const [path, digest] of Object.entries(details.sha256)) {
      expect(sha256(read(join(result.path, path)))).toBe(digest);
    }
    expect(read(join(result.path, "days", day + ".md"))).toBe(markdown);

    const privateBundle = await cli(source, "export", "--out", target(source.dir, "restore"), "--include-private");
    const receipt = await cli(destination, "import", privateBundle.path);
    expect(receipt).toEqual({ imported: 7, skipped: 0, rejected: 0 });
    for (const id of [data.original.id, data.correction.id, data.finalCorrection.id, data.privateRecord.id, data.withdrawn.id, data.audio.id, data.withdrawal.id]) {
      const { media: _audio, ...expected } = source.db.stored(id)!;
      expect(destination.db.stored(id)).toEqual(expected);
    }
    expect(destination.db.effective(data.original.id)?.id).toBe(data.finalCorrection.id);
    expect(destination.db.effective(data.withdrawn.id)?.sensitivity).toBe("private");
    expect(destination.db.stored(data.deleted.id)).toBeNull();
    expect(readdirSync(privateBundle.path).sort()).toEqual(["README.md", "days", "manifest.json", "records.jsonl"]);
    expect(await cli(destination, "import", privateBundle.path)).toEqual({ imported: 0, skipped: 7, rejected: 0 });
    expect(running.port).toBeGreaterThan(0);

    if (Bun.env.TACIT_EXPORT_SAMPLE) {
      const report = `## 虚构样例\n\n\`\`\`\`markdown\n${read(join(result.path, "days", day + ".md"))}\`\`\`\`\n\n\`\`\`json\n${read(join(result.path, "manifest.json"))}\`\`\`\n`;
      writeFileSync(Bun.env.TACIT_EXPORT_SAMPLE, report, { mode: 0o600 });
    }
  } finally {
    await running.stop(true);
    source.cleanup();
    destination.cleanup();
  }
}, 30_000);

test("checksum and version failures leave the target empty before any writes", async () => {
  const source = setup(), destination = setup();
  try {
    seed(source);
    const result = await cli(source, "export", "--out", target(source.dir, "export"));
    const path = join(result.path, "manifest.json");
    const original = manifest(result.path);
    writeFileSync(path, JSON.stringify({ ...original, version: 2 }));
    await expect(cli(destination, "import", result.path)).rejects.toThrow("import_unsupported_format");
    writeFileSync(path, JSON.stringify(original));
    writeFileSync(join(result.path, "days", day + ".md"), "altered");
    await expect(cli(destination, "import", result.path)).rejects.toThrow("import_checksum_mismatch");
    expect(destination.db.db.prepare("SELECT count(*) AS count FROM records").get()).toEqual({ count: 0 });
  } finally { source.cleanup(); destination.cleanup(); }
}, 15_000);

test("import validates and applies the capture blacklist, credential redaction, and destination tombstones", async () => {
  const source = setup(), destination = setup();
  try {
    const ok = fixture({ source: "manual.note", t_start: "2026-06-08T08:00:00+08:00" });
    source.db.ingest([ok]);
    const result = await cli(source, "export", "--out", target(source.dir, "export"));
    const stored = records(result.path)[0]!;
    const blocked = fixture({ context: { app: "com.apple.Passwords" } });
    const privateWindow = fixture({ context: { window: "Private Browsing" } });
    const invalid = fixture({ source: "mac.browser", source_ref: null });
    const gone = fixture({ source: "manual.note" });
    destination.db.ingest([gone]);
    expect(destination.db.delete(gone.id)).toBe(true);
    const fakeSecret = "password: 78361544";
    const wire = [stored, { ...stored, body: fakeSecret }, blocked, privateWindow, invalid, gone]
      .map(record => JSON.stringify({ ...record, t_received: stored.t_received })).join("\n") + "\n";
    const details = manifest(result.path);
    details.record_count = 6;
    details.sha256["records.jsonl"] = sha256(wire);
    writeFileSync(join(result.path, "records.jsonl"), wire);
    writeFileSync(join(result.path, "manifest.json"), JSON.stringify(details));
    expect(await cli(destination, "import", result.path)).toEqual({ imported: 1, skipped: 2, rejected: 3 });
    expect(destination.db.stored(ok.id)?.body).toBe(ok.body);

    const replacement = fixture({ source: "manual.note", body: fakeSecret });
    const updated = JSON.stringify({ ...replacement, t_received: stored.t_received }) + "\n";
    details.record_count = 1;
    details.sha256["records.jsonl"] = sha256(updated);
    writeFileSync(join(result.path, "records.jsonl"), updated);
    writeFileSync(join(result.path, "manifest.json"), JSON.stringify(details));
    expect(await cli(destination, "import", result.path)).toEqual({ imported: 1, skipped: 0, rejected: 0 });
    expect(destination.db.stored(replacement.id)).toMatchObject({ body: "password: [已脱敏:密码]", sensitivity: "redacted", redactions: 1 });
  } finally { source.cleanup(); destination.cleanup(); }
}, 15_000);

test("a deleted recording with the same natural key and a different ID also blocks its exported corrections", async () => {
  const source = setup(), destination = setup();
  try {
    const root = fixture({ source: "mac.audio", source_ref: "paper-harbour", capture: { method: "asr" },
      kind: "span", t_end: "2026-11-08T10:01:00+08:00", body: "搭建纸码头。" });
    const edit = correctionOf(root, "搭建纸码头。蓝帆模型移到南岸。");
    const next = correctionOf(edit, "搭建纸码头。蓝帆模型移到北岸。");
    expect(source.db.ingest([root, edit, next]).accepted).toBe(3);
    const matching = (ctx: typeof source) => ctx.db.list(new URLSearchParams({ q: "蓝帆模型" })).records;
    expect(matching(source)).toHaveLength(2);
    const bundle = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    const local = { ...root, id: fixture().id };
    expect(destination.db.ingest([local]).accepted).toBe(1);
    expect(destination.db.delete(local.id)).toBe(true);
    const result = await readUserExport(bundle.path, destination.dir, destination.config.dbKey);
    expect(destination.db.stored(root.id)).toBeNull();
    expect(matching(destination)).toEqual([]);
    expect(destination.db.stored(edit.id)).toBeNull();
    expect(destination.db.stored(next.id)).toBeNull();
    expect(result).toEqual({ imported: 0, skipped: 3, rejected: 0 });

    const waiting = Array.from({ length: 205 }, () => correctionOf(root, edit.body));
    replaceRecords(bundle.path, [next, ...waiting, edit, root]);
    expect(await readUserExport(bundle.path, destination.dir, destination.config.dbKey))
      .toEqual({ imported: 0, skipped: waiting.length + 3, rejected: 0 });
    expect(matching(destination)).toEqual([]);
  } finally { source.cleanup(); destination.cleanup(); }
});

test("a recording held for segment deletion review cannot leak through a later full-text correction", async () => {
  const source = setup(), destination = lab({ public: true });
  try {
    const root = { ...destination.records[0]!, id: fixture().id, source_ref: "reassembled-harbour" };
    const edit = correctionOf(root, root.body + "\n虚构的海港标记");
    expect(source.db.ingest([root, edit]).accepted).toBe(2);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    destination.commit();
    // With no verifier the real cut replay check returns needs_review, without an ID tombstone.
    expect(await readUserExport(path, destination.dir, destination.secret))
      .toEqual({ imported: 0, skipped: 0, rejected: 2 });
    expect(destination.db.stored(root.id)).toBeNull();
    expect(destination.db.stored(edit.id)).toBeNull();
    expect(destination.db.list(new URLSearchParams({ q: "海港标记" })).records).toEqual([]);
  } finally { source.cleanup(); destination.cleanup(); }
});

test("only an identical existing parent can accept new versions, even when the author uses another device", async () => {
  const source = setup(), destination = setup();
  try {
    const roots = ["same-ref", "same-id", "same-title", "same-text", "retry"].map(source_ref =>
      fixture({ source: "manual.note", device: "mac-original", source_ref, title: "海港模型" }));
    const local = [{ ...roots[0]!, id: fixture().id, body: "同名的另一个模型" },
      { ...roots[1]!, device: "mac-other" }, { ...roots[2]!, body: "不同正文" },
      { ...roots[3]!, context: { chat: "另一个模型小组" } }, roots[4]!];
    const edits = roots.map(root => correctionOf(root, "纸船改用绿帆。", { device: "mac-editor" }));
    expect(source.db.ingest([...roots, ...edits]).accepted).toBe(10);
    expect(destination.db.ingest(local).accepted).toBe(5);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), false);
    expect(await readUserExport(path, destination.dir, destination.config.dbKey))
      .toEqual({ imported: 1, skipped: 9, rejected: 0 });
    expect(destination.db.list(new URLSearchParams({ q: "绿帆" })).records.map(r => r.id)).toEqual([edits.at(-1)!.id]);
    for (const root of local.slice(0, -1)) expect(destination.db.effective(root.id)?.body).toBe(root.body);
  } finally { source.cleanup(); destination.cleanup(); }
});

test("missing, rejected and cyclic ancestry is rejected once per line without affecting unrelated records", async () => {
  const source = setup(), destination = setup();
  try {
    const ok = fixture({ source: "manual.note" });
    expect(source.db.ingest([ok]).accepted).toBe(1);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    const blocked = fixture({ source: "manual.note", context: { app: "com.apple.Passwords" } });
    const refused = fixture({ source: "mac.browser", source_ref: null });
    const before = correctionOf(refused, "虚构的拒收修正");
    const missing = correctionOf(fixture(), "虚构的孤儿修正");
    const cycle = correctionOf(ok, "虚构的循环修正"), other = correctionOf(cycle, cycle.body);
    cycle.corrects = other.id;
    const bad = [before, blocked, correctionOf(blocked, "虚构的屏蔽修正"), refused, correctionOf(before, before.body),
      missing, correctionOf(missing, missing.body), cycle, other];
    replaceRecords(path, [...bad, ok]);
    expect(await readUserExport(path, destination.dir, destination.config.dbKey))
      .toEqual({ imported: 1, skipped: 0, rejected: bad.length });
    expect(destination.db.list(new URLSearchParams()).records.map(r => r.id)).toEqual([ok.id]);
  } finally { source.cleanup(); destination.cleanup(); }
});

test("already expired screen parents still need matching retained metadata and an original digest", async () => {
  const source = setup(), destination = setup();
  try {
    const roots = ["matching", "wrong-window", "wrong-digest"].map(source_ref => fixture({
      source_ref, t_start: "2020-01-01T00:00:00Z", context: { window: "模型工坊", extra: { view: 2 } },
    }));
    const edits = roots.map(root => correctionOf(root, "工坊活动的补充说明"));
    expect(source.db.ingest([...roots, ...edits]).accepted).toBe(6);
    expect(destination.db.ingest([roots[0], { ...roots[1], context: { window: "其他窗口" } },
      { ...roots[2], body: "另一份屏幕文字" }]).accepted).toBe(3);
    expect(expireScreenTextBatch(destination.db, Date.now())).toBe(3);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    expect(await readUserExport(path, destination.dir, destination.config.dbKey))
      .toEqual({ imported: 1, skipped: 3, rejected: 2 });
    expect(destination.db.list(new URLSearchParams({ q: "补充说明" })).records.map(row => row.id)).toEqual([edits[0]!.id]);
    for (const root of roots) expect(destination.db.stored(root.id)?.body).toBe("");
  } finally { source.cleanup(); destination.cleanup(); }
});

test("out-of-order corrections wait across batches for the exact version copied by edits and privacy withdrawals", async () => {
  const source = setup(), destination = setup();
  try {
    const root = fixture({ source: "mac.audio", source_ref: "paper-gate", capture: { method: "asr" },
      kind: "span", t_end: "2026-11-08T10:01:00+08:00", body: "我：纸门" });
    const edit = correctionOf(root, "旧稿\u2028纸门⛵".repeat(6200));
    const nested = correctionOf(edit, "我：红纸门");
    const line = correctionOf(root, "我：蓝纸门", { context: { extra: { conversation_line_correction:
      { expected_revision_id: nested.id, line_index: 0, original_text: "红纸门" } } } });
    const speaker = correctionOf(root, "对方：蓝纸门", { context: { extra: { conversation_speaker_correction:
      { expected_revision_id: line.id, line_index: 0, original_text: "蓝纸门", original_speaker: "我" } } } });
    const filler = Array.from({ length: 211 }, () => fixture({ source: "manual.note" }));
    const input = [root, ...filler, edit, nested, line, speaker];
    expect(source.db.ingest(input).accepted).toBe(input.length);
    source.db.withdrawHistoryPrivacy(root.id, source.db.effective(root.id)!);
    const withdrawal = source.db.effective(root.id)!;
    expect(withdrawal.source_ref).toBe(`history-private:${speaker.id}:${withdrawal.id}`);
    const { path, record_count } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    replaceRecords(path, records(path).reverse(), "\r\n");
    const restore = () => readUserExport(path, destination.dir, destination.config.dbKey);
    expect(await restore()).toEqual({ imported: record_count, skipped: 0, rejected: 0 });
    expect(destination.db.get(root.id)).toEqual(source.db.get(root.id));
    expect(destination.db.effective(root.id)).toEqual(withdrawal);
    expect(await restore()).toEqual({ imported: 0, skipped: record_count, rejected: 0 });
  } finally { source.cleanup(); destination.cleanup(); }
}, 20_000);

test("a privacy withdrawal cannot restore a deleted intermediate version while its root survives", async () => {
  const source = setup(), destination = setup();
  try {
    const root = fixture({ source: "manual.note" }), edit = correctionOf(root, "纸门底部的秘密刻纹");
    expect(source.db.ingest([root, edit]).accepted).toBe(2);
    source.db.withdrawHistoryPrivacy(root.id, source.db.effective(root.id)!);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    expect(destination.db.ingest([root, edit]).accepted).toBe(2);
    expect(destination.db.delete(edit.id)).toBe(true);
    expect(await readUserExport(path, destination.dir, destination.config.dbKey))
      .toEqual({ imported: 0, skipped: 3, rejected: 0 });
    expect(destination.db.get(root.id)?.corrections).toEqual([]);
    expect(destination.db.list(new URLSearchParams({ q: "秘密刻纹" })).records).toEqual([]);
  } finally { source.cleanup(); destination.cleanup(); }
});

test("retry after a rolled-back deferred correction can use earlier committed versions", async () => {
  const source = setup(), destination = setup();
  try {
    const root = fixture({ source: "manual.note" }), first = correctionOf(root, "模型初稿");
    const second = correctionOf(first, "模型二稿"), final = correctionOf(second, "模型终稿");
    const filler = Array.from({ length: 40 }, () => fixture({ source: "manual.note" }));
    const input = [final, root, first, ...filler, second];
    expect(source.db.ingest(input).accepted).toBe(input.length);
    const { path } = await writeUserExport(source.db.db, target(source.dir, "export"), true);
    const restore = () => readUserExport(path, destination.dir, destination.config.dbKey);
    const sql = destination.db.db;
    sql.exec(`CREATE TRIGGER interrupt_import BEFORE INSERT ON records WHEN new.id='${final.id}'
      BEGIN SELECT raise(ABORT, 'synthetic interruption'); END`);
    await expect(restore()).rejects.toThrow("synthetic interruption");
    expect(destination.db.stored(first.id)).toEqual(source.db.stored(first.id));
    expect(destination.db.stored(second.id)).toBeNull();
    expect(destination.db.stored(final.id)).toBeNull();
    sql.exec("DROP TRIGGER interrupt_import");
    const committed = sql.prepare<[], number>("SELECT count(*) FROM records").pluck().get()!;
    expect(await restore()).toEqual({ imported: input.length - committed, skipped: committed, rejected: 0 });
    expect(destination.db.get(root.id)).toEqual(source.db.get(root.id));
  } finally { source.cleanup(); destination.cleanup(); }
});

test("live writes can commit between pages and a concurrent deletion cancels publication", async () => {
  const ctx = setup();
  const db = openHistoryReadOnly(ctx.file, ctx.config.dbKey);
  try {
    const original = Array.from({ length: 133 }, () => fixture({ source: "manual.note" }));
    expect(ctx.db.ingest(original).accepted).toBe(133);
    const out = target(ctx.dir, "export");
    const pending = writeUserExport(db, out, false, new Date("2026-12-01T08:00:00Z"));
    const incoming = fixture({ source: "manual.note", t_start: "2026-11-08T09:59:00+08:00" });
    expect(ctx.db.ingest([incoming]).accepted).toBe(1);
    const result = await pending;
    expect(records(result.path).map(row => row.id)).toEqual(original.map(row => row.id));
    const dayFiles = readdirSync(join(result.path, "days"));
    expect(dayFiles).toHaveLength(1);
    expect(read(join(result.path, "days", dayFiles[0]!)).match(/\*\*Note · /g)).toHaveLength(133);

    const unsafe = target(ctx.dir, "deletion");
    const interrupted = writeUserExport(db, unsafe, false);
    expect(ctx.db.delete(original[0]!.id)).toBe(true);
    await expect(interrupted).rejects.toThrow("export_records_changed");
    expect(readdirSync(unsafe)).toEqual([]);
    expect(existsSync(result.path)).toBe(true);
  } finally { db.close(); ctx.cleanup(); }
});

test("an unfinished day uses the timeline draft before the raw records fallback", async () => {
  const ctx = setup();
  try {
    const raw = fixture({ source: "manual.note", t_start: "2026-06-07T16:05:00Z",
      title: "Sketch a model gate", body: "The cardboard gate now opens in both directions." });
    expect(ctx.db.ingest([raw]).accepted).toBe(1);
    const result = await cli(ctx, "export", "--out", target(ctx.dir, "export"));
    const dayText = read(join(result.path, "days", day + ".md"));
    expect(dayText).toContain("## 00:05 · The cardboard gate now opens in both directions.");
    expect(dayText).toContain("**Note · 2026-06-08 00:05:00+08:00**");
    expect(dayText).not.toContain("## Other records");
  } finally { ctx.cleanup(); }
});

test("day files count screen and browser records instead of copying their text", async () => {
  const ctx = setup();
  try {
    const note = fixture({ source: "manual.note", t_start: "2026-06-08T09:00:00+08:00",
      title: "Paint the signal box", body: "The signal box needs a second coat." });
    const screen = fixture({ source: "mac.screen", t_start: "2026-06-08T09:30:00+08:00",
      title: "Layout planner", body: "Fictional screen text that only belongs in records.jsonl." });
    expect(ctx.db.ingest([note, screen]).accepted).toBe(2);
    const result = await cli(ctx, "export", "--out", target(ctx.dir, "export"));
    const dayText = read(join(result.path, "days", day + ".md"));
    expect(dayText).toContain("**Note · 2026-06-08 09:00:00+08:00**");
    expect(dayText).not.toContain("Fictional screen text");
    expect(dayText).toContain("1 screen, browser and app-usage record is kept only in records.jsonl.");
    expect(records(result.path).map(record => record.id).sort()).toEqual([note.id, screen.id].sort());
  } finally { ctx.cleanup(); }
});

test("portable export preserves expired version digests and old exports cannot restore old screen text", async () => {
  const ctx = setup(), destination = setup(), oldDestination = setup();
  try {
    const screen = fixture({ t_start: "2020-01-01T00:00:00Z", title: "Synthetic gate", body: "Synthetic gate inventory" });
    expect(ctx.db.ingest([screen]).accepted).toBe(1);
    const old = await cli(ctx, "export", "--out", target(ctx.dir, "old"));
    expect(records(old.path)[0]?.body).toBe(screen.body);
    expect(expireScreenTextBatch(ctx.db, Date.now())).toBe(1);
    const expired = await cli(ctx, "export", "--out", target(ctx.dir, "expired"));
    const digest = sha256(JSON.stringify([screen.title, screen.body]));
    expect(records(expired.path)[0]).toMatchObject({ body: "", content_hash: digest });
    for (const [dest, bundle] of [[destination, expired], [oldDestination, old]] as const) {
      expect(await cli(dest, "import", bundle.path)).toMatchObject({ imported: 1 });
      expect(dest.db.stored(screen.id)).toMatchObject({ body: "", body_expired: true });
      expect(versionReferences(dest.db.db, [screen.id]).get(screen.id)?.content_hash).toBe(digest);
    }
  } finally { ctx.cleanup(); destination.cleanup(); oldDestination.cleanup(); }
});
