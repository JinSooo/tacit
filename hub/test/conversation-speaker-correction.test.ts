import { expect, test } from "bun:test";
import shared from "../../schema/fixtures/conversation-speaker-correction.json";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { AgentReads } from "../src/agent.ts";
import { AudioStore } from "../src/audio.ts";
import { correctionKey, replaceSpeaker, speakerChoices, speakerCorrectionKey, type SpeakerCorrection } from "../src/conversation-line-correction.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { conversationDetail, conversationsIn, groupSummaryLines, saveLineRoles, saveSummary, speakerNamer } from "../src/conversations.ts";
import { createHandler } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

test("shared speaker corrections change only the label of one line", () => {
  for (const sample of shared.edits) {
    const result = replaceSpeaker({ id: sample.revision_id, body: sample.body }, sample, sample.new_speaker);
    expect<number>(result.status, sample.name).toBe(sample.status);
    if (result.status === 200) expect(result.body, sample.name).toBe(sample.result!);
    if (result.status === 409) expect(result.conflict, sample.name).toEqual({
      current_revision_id: sample.revision_id, current_text: sample.current_text ?? null,
    });
  }
});

test("shared speaker candidates list this recording's speakers and the way back", () => {
  for (const sample of shared.candidates) {
    expect(speakerChoices(sample.body, sample.line_index, sample.aliases as Record<string, string>, sample.original_speaker),
      sample.name).toEqual({ candidates: sample.candidates, restore: sample.restore });
  }
});

const audio = (overrides: Partial<RecordV1> = {}) => fixture({
  source: "android.audio", device: "android-aaaaaaaa", source_ref: ulid(), capture: { method: "asr" },
  t_start: "2026-12-10T10:09:00+08:00", t_end: "2026-12-10T10:11:00+08:00", kind: "span",
  body: "[10:10:01] 我：找北辰码表\n[10:10:04] 对方 1：已经放在抽屉", ...overrides,
});
const edit = (root: RecordV1, meta: SpeakerCorrection, body: string, overrides: Partial<RecordV1> = {}) => fixture({
  source: "manual.correction", corrects: root.id, capture: { method: "manual" }, body,
  t_start: "2026-12-10T10:12:00+08:00", context: { extra: { [speakerCorrectionKey]: meta } }, ...overrides,
});
const speakerEdit = (root: RecordV1, current: { id: string; body: string }, line_index: number, speaker: string,
                     overrides: Partial<RecordV1> = {}) => {
  const line = current.body.split("\n")[line_index]!;
  const match = /^(?:\[\d\d:\d\d:\d\d\] )?(我|对方(?: [0-9]+)?)：(.*)$/u.exec(line)!;
  const meta = { expected_revision_id: current.id, line_index, original_text: match[2]!, original_speaker: match[1]! };
  const result = replaceSpeaker(current, meta, speaker);
  if (result.status !== 200) throw new Error("fixture edit failed");
  return edit(root, meta, result.body, overrides);
};

test("shared history: text and speaker edits chain, undo clears the mark, unchecked edits stop the walk", () => {
  for (const sample of shared.history) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const [first, ...versions] = sample.versions;
      const root = audio({ id: first!.id, body: first!.body });
      expect(db.ingest([root]).accepted, sample.name).toBe(1);
      versions.forEach((version, i) => {
        const meta = version.kind === "speaker"
          ? { [speakerCorrectionKey]: { expected_revision_id: version.expected_revision_id, line_index: version.line_index,
              original_text: version.original_text, original_speaker: version.original_speaker } }
          : { [correctionKey]: { expected_revision_id: version.expected_revision_id, line_index: version.line_index,
              original_text: version.original_text } };
        const record = fixture({ id: version.id, source: "manual.correction", corrects: root.id, capture: { method: "manual" },
          body: version.body, t_start: `2026-12-10T10:1${2 + i}:00+08:00`, context: { extra: meta } });
        if (db.ingest([record]).accepted === 1) return;
        // An old hub accepted any body with this metadata. Store it as such to check that reading verifies it.
        expect(db.ingest([{ ...record, context: undefined }]).accepted, sample.name).toBe(1);
        db.db.prepare("UPDATE records SET context=? WHERE id=?").run(JSON.stringify({ extra: meta }), record.id);
      });
      const detail = conversationDetail(db, root.id).records[0]!;
      expect(detail.line_corrections ?? [], sample.name).toEqual(sample.line_corrections);
      expect(detail.speaker_corrections ?? [], sample.name).toEqual(sample.speaker_corrections);
    } finally {
      ctx.cleanup();
    }
  }
});

test("shared permissions: a phone changes only its own recordings, the computer any it can read", () => {
  for (const sample of shared.permissions) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const root = audio({ source: sample.root_source, device: sample.root_device });
      expect(db.ingest([root], sample.root_device === "mac" ? undefined : sample.root_device).accepted).toBe(1);
      const change = speakerEdit(root, root, 1, "我", sample.actor ? { device: sample.actor } : {});
      const reply = db.ingest([change], sample.actor ?? undefined);
      expect(reply.accepted ? 200 : reply.rejected[0]?.status, sample.name).toBe(sample.status);
    } finally {
      ctx.cleanup();
    }
  }
});

test("shared scenes: two devices in one conversation keep their own speakers and names", () => {
  for (const sample of shared.scenes) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const roots = sample.roots.map(root => audio({ ...root, source_ref: ulid() }));
      for (const root of roots) expect(db.ingest([root], root.source === "android.audio" ? root.device : undefined).accepted).toBe(1);
      for (const alias of sample.aliases) {
        const root = roots[alias.root]!;
        const line_index = root.body.split("\n").findIndex(line => line.includes(`对方 ${alias.participant}：`));
        expect(setParticipantAlias(db, { v: 1, record_id: root.id, revision_id: root.id, line_index, alias_revision: ulid(),
          expected_alias_revision: null, name: alias.name }).status).toBe(200);
      }
      const target = roots[sample.edit.root]!;
      const names = Object.fromEntries((conversationDetail(db, target.id).records.find(r => r.id === target.id)
        ?.participant_aliases ?? []).flatMap(a => a.name ? [[a.participant, a.name]] : []));
      expect(speakerChoices(target.body, sample.edit.line_index, names, null).candidates, sample.name).toEqual(sample.candidates);
      expect(db.ingest([speakerEdit(target, target, sample.edit.line_index, sample.edit.new_speaker)]).accepted).toBe(1);
      roots.forEach((root, i) => expect(conversationDetail(db, root.id).turns.map(({ speaker, text }) => ({ speaker, text })),
        sample.name).toEqual(sample.turns[i]!));
    } finally {
      ctx.cleanup();
    }
  }
});

test("a speaker change re-merges the readable version, withdraws the summary, feeds search and AI tools, and can be undone", async () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const token = "fixture-admin";
    const handle = createHandler({ db, token, port: 8123, env: { RA_DATA_DIR: ctx.dir } });
    const send = (method: string, path: string, body?: unknown) => handle(new Request("http://127.0.0.1:8123" + path, {
      method, headers: { host: "127.0.0.1:8123", authorization: "Bearer " + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const root = audio({ body: "[10:10:01] 我：先把北辰码表放到展架\n[10:10:04] 对方 1：橙色纸鸢交给我来挂" });
    db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen) VALUES (?,'测试手机','android',X'00',?,?)")
      .run(root.device, "2026-12-10", "2026-12-10");
    expect(db.ingest([root], root.device).accepted).toBe(1);
    const group = conversationsIn(db, Date.parse(root.t_start), Date.parse(root.t_end!))[0]!;
    saveSummary(db, group, { title: "北辰展台", summary: "对方挂纸鸢。", points: ["对方负责挂橙色纸鸢。"] });
    expect(conversationDetail(db, root.id).turns.map(t => t.speaker)).toEqual(["我", "对方 1"]);

    const change = speakerEdit(root, root, 1, "我");
    const reply = await send("POST", "/v1/records", change);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    const detail = conversationDetail(db, root.id);
    expect(detail.records[0]).toMatchObject({ revision_id: change.id,
      speaker_corrections: [{ line_index: 1, original_speaker: "对方 1" }] });
    expect(detail.records[0]).not.toHaveProperty("line_corrections");
    expect(detail.turns).toMatchObject([{ speaker: "我", text: "先把北辰码表放到展架，橙色纸鸢交给我来挂",
      sources: [{ line_index: 0 }, { line_index: 1 }] }]);
    expect(detail.summary).toBeNull();
    const summaryInput = groupSummaryLines(db, conversationsIn(db, Date.parse(root.t_start), Date.parse(root.t_end!))[0]!, speakerNamer(db)());
    expect(summaryInput.map(line => line.speaker)).toEqual(["我", "我"]);
    // The phone that recorded it learns of the computer's change through the usual correction feed.
    expect(db.db.prepare("SELECT device FROM device_changes WHERE kind='correction' AND record_id=?").all(change.id))
      .toEqual([{ device: root.device }]);

    const reads = new AgentReads(db);
    const got = await (await reads.handle("get", new URLSearchParams({ tool: "codex", id: root.id, level: "detail" }))).json();
    expect(got.item.body).toBe(change.body);
    // Search lists versions as it does for text edits; the newest one carries the corrected speaker.
    const found = await (await reads.handle("search", new URLSearchParams({ tool: "codex", q: "橙色纸鸢" }))).json();
    expect(found.records[0]).toMatchObject({ id: "v:" + change.id, snippet: expect.stringContaining("我：橙色纸鸢") });

    // Stale or mismatched speakers conflict, odd labels and both keys are invalid, nothing is stored.
    const stale = speakerEdit(root, root, 1, "对方 2");
    const conflict = await send("POST", "/v1/records", stale);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ current_revision_id: change.id, current_text: "橙色纸鸢交给我来挂" });
    const mismatched = edit(root, { expected_revision_id: change.id, line_index: 1, original_text: "橙色纸鸢交给我来挂",
      original_speaker: "对方 1" }, change.body.replace("[10:10:04] 我", "[10:10:04] 对方 2"));
    expect((await send("POST", "/v1/records", mismatched)).status).toBe(409);
    const both = fixture({ ...speakerEdit(root, { id: change.id, body: change.body }, 1, "对方 2"), id: ulid() });
    both.context!.extra![correctionKey] = { expected_revision_id: change.id, line_index: 1, original_text: "橙色纸鸢交给我来挂" };
    expect((await send("POST", "/v1/records", both)).status).toBe(400);
    const textToo = speakerEdit(root, { id: change.id, body: change.body }, 1, "对方 2");
    expect((await send("POST", "/v1/records", { ...textToo, body: textToo.body.replace("纸鸢", "风筝") })).status).toBe(400);
    for (const id of [stale.id, mismatched.id, both.id, textToo.id]) expect(db.stored(id)).toBeNull();

    // Undo is one more speaker edit back to the transcribed speaker.
    const undo = speakerEdit(root, { id: change.id, body: change.body }, 1, "对方 1");
    expect((await send("POST", "/v1/records", undo)).status).toBe(200);
    const restored = conversationDetail(db, root.id);
    expect(restored.records[0]).not.toHaveProperty("speaker_corrections");
    expect(restored.records[0]?.body).toBe(root.body);
    expect(restored.turns.map(t => t.speaker)).toEqual(["我", "对方 1"]);

    // Deleting the first speaker edit takes every version built on it.
    expect((await send("DELETE", "/v1/records/" + change.id)).status).toBe(200);
    expect(db.stored(undo.id)).toBeNull();
    expect(db.effective(root.id)?.id).toBe(root.id);
  } finally {
    ctx.cleanup();
  }
});

test("a corrected Mac line follows its written speaker, not the voice stored for its clock", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const ref = ulid();
    const root = audio({ source: "mac.audio", device: "mac", source_ref: ref,
      body: "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给阿林来挂\n[10:10:30] 对方 1：蓝色纸鸢也放左边" });
    expect(db.ingest([root]).accepted).toBe(1);
    const now = new Date().toISOString();
    for (const [id, label] of [["S1", "说话人 A"], ["S2", "说话人 B"]]) {
      db.db.prepare("INSERT INTO speakers(id,label,status,centroid,created_at) VALUES(?,?,'new',?,?)").run(id, label, Buffer.alloc(4), now);
    }
    for (const [at, id] of [["10:10:01", "S1"], ["10:10:04", "S2"], ["10:10:30", "S1"]]) {
      db.db.prepare("INSERT INTO conversation_lines(conversation_ref,at,speaker_id,hidden) VALUES(?,?,?,0)").run(ref, at, id);
    }
    expect(conversationDetail(db, root.id).turns.map(t => t.speaker)).toEqual(["对方 1", "对方 2", "对方 1"]);
    const toOther = speakerEdit(root, root, 1, "对方 1");
    expect(db.ingest([toOther]).accepted).toBe(1);
    expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text])).toEqual([
      ["对方 1", "展架放在左边，橙色纸鸢交给阿林来挂，蓝色纸鸢也放左边"],
    ]);
    const toMe = speakerEdit(root, { id: toOther.id, body: toOther.body }, 2, "我");
    expect(db.ingest([toMe]).accepted).toBe(1);
    expect(conversationDetail(db, root.id).turns.map(t => t.speaker)).toEqual(["对方 1", "我"]);
  } finally {
    ctx.cleanup();
  }
});

function macWithVoices(db: ReturnType<typeof setup>["db"], body: string, voices: [string, string][]) {
  const ref = ulid();
  const root = audio({ source: "mac.audio", device: "mac", source_ref: ref, body });
  expect(db.ingest([root]).accepted).toBe(1);
  const now = new Date().toISOString();
  for (const id of new Set(voices.map(([, id]) => id))) {
    db.db.prepare("INSERT INTO speakers(id,label,status,centroid,created_at) VALUES(?,?,'new',?,?)").run(id, "说话人 " + id, Buffer.alloc(4), now);
  }
  for (const [at, id] of voices) {
    db.db.prepare("INSERT INTO conversation_lines(conversation_ref,at,speaker_id,hidden) VALUES(?,?,?,0)").run(ref, at, id);
  }
  return { root, ref };
}
const summarySpeakers = (db: ReturnType<typeof setup>["db"], root: RecordV1) => groupSummaryLines(db,
  conversationsIn(db, Date.parse(root.t_start), Date.parse(root.t_end!))[0]!, speakerNamer(db)()).map(line => line.speaker);

// Review 2026-12-12 item 3: the borrowed voice was renumbered by order of appearance, so both lines read "对方 1".
test("changing 对方 1 to 对方 2 on a Mac recording reads 对方 2 in the readable version and the summary input", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const { root } = macWithVoices(db, "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给阿林来挂\n[10:10:30] 对方 1：蓝色纸鸢也放左边",
      [["10:10:01", "S1"], ["10:10:04", "S2"], ["10:10:30", "S1"]]);
    expect(db.ingest([speakerEdit(root, root, 0, "对方 2")]).accepted).toBe(1);
    expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text])).toEqual([
      ["对方 2", "展架放在左边，橙色纸鸢交给阿林来挂"], ["对方 1", "蓝色纸鸢也放左边"],
    ]);
    expect(summarySpeakers(db, root)).toEqual(["对方 2", "对方 2", "对方 1"]);
  } finally {
    ctx.cleanup();
  }
});

// Review 2026-12-12 item 5: any correction dropped the per-line "我" confirmed on the recording, even after undo.
test("per-line roles stay on unchanged lines after sentence and speaker edits, and undo reads like the recording", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const { root, ref } = macWithVoices(db, "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给我来挂",
      [["10:10:01", "S1"], ["10:10:04", "S2"]]);
    saveLineRoles(db, ref, root.id, [{ at: "10:10:04", line_index: 1, role: "self" }]);
    const speakers = () => conversationDetail(db, root.id).turns.map(t => t.speaker);
    expect(speakers()).toEqual(["对方 1", "我"]);
    const toMe = speakerEdit(root, root, 0, "我");
    expect(db.ingest([toMe]).accepted).toBe(1);
    // The confirmed line reads as it did before any edit: "我", still kept apart from the written "我".
    expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text])).toEqual([["我", "展架放在左边"], ["我", "橙色纸鸢交给我来挂"]]);
    expect(summarySpeakers(db, root)).toEqual(["我", "我"]);
    const undo = speakerEdit(root, { id: toMe.id, body: toMe.body }, 0, "对方 1");
    expect(db.ingest([undo]).accepted).toBe(1);
    expect(speakers()).toEqual(["对方 1", "我"]);
    expect(summarySpeakers(db, root)).toEqual(["对方 1", "我"]);
    const text = fixture({ source: "manual.correction", corrects: root.id, capture: { method: "manual" },
      t_start: "2026-12-10T10:13:00+08:00", body: undo.body.replace("展架放在左边", "展架放在右边"),
      context: { extra: { [correctionKey]: { expected_revision_id: undo.id, line_index: 0, original_text: "展架放在左边" } } } });
    expect(db.ingest([text]).accepted).toBe(1);
    expect(speakers()).toEqual(["对方 1", "我"]);
  } finally {
    ctx.cleanup();
  }
});

// Review 2026-12-12 round 2 item 1: the changed line read the written number while its new speaker read "我" or a name.
test("a line changed to a speaker whose voice is me or a confirmed name reads and merges as that speaker", () => {
  for (const [voice, reads] of [["is_me=1,status='confirmed'", "我"], ["name='小橙',status='confirmed'", "小橙"]] as const) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const { root } = macWithVoices(db, "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给我来挂",
        [["10:10:01", "S1"], ["10:10:04", "S2"]]);
      db.db.prepare(`UPDATE speakers SET ${voice} WHERE id='S2'`).run();
      expect(conversationDetail(db, root.id).turns.map(t => t.speaker), reads).toEqual(["对方 1", reads]);
      expect(db.ingest([speakerEdit(root, root, 0, "对方 2")]).accepted).toBe(1);
      expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text]), reads).toEqual([
        [reads, "展架放在左边，橙色纸鸢交给我来挂"],
      ]);
      expect(summarySpeakers(db, root), reads).toEqual([reads, reads]);
    } finally {
      ctx.cleanup();
    }
  }
});

// Review 2026-12-12 round 2 item 2: two people saying the same sentence lost the second one once a line carried a role.
// Final review 2026-12-12 items 1 and 3: only a numbered "对方 N" borrows a confirmed voice, and only when all
// of that number's visible unchanged lines agree on it.
test("a changed line borrows a confirmed voice only for a numbered speaker whose visible lines all agree", () => {
  const cases: { body: string; voices: [string, string][]; confirm: string; hide?: string; to: string; reads: string[] }[] = [
    { body: "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方：橙色纸鸢交给我来挂", voices: [["10:10:01", "S1"], ["10:10:04", "S2"]],
      confirm: "is_me=1,status='confirmed'", to: "对方", reads: ["对方", "我"] },
    { body: "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 我：橙色纸鸢交给我来挂", voices: [["10:10:01", "S1"], ["10:10:04", "S2"]],
      confirm: "name='小橙',status='confirmed'", to: "我", reads: ["我", "小橙"] },
    { body: "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给我来挂\n[10:10:30] 对方 2：蓝色纸鸢也放左边",
      voices: [["10:10:01", "S1"], ["10:10:04", "S2"], ["10:10:30", "S3"]], confirm: "is_me=1,status='confirmed'", to: "对方 2",
      reads: ["对方 2", "我", "对方 2"] },
    { body: "[10:10:01] 对方 1：展架放在左边\n[10:10:04] 对方 2：橙色纸鸢交给我来挂", voices: [["10:10:01", "S1"], ["10:10:04", "S2"]],
      confirm: "is_me=1,status='confirmed'", hide: "10:10:04", to: "对方 2", reads: ["对方 2"] },
  ];
  for (const sample of cases) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const { root, ref } = macWithVoices(db, sample.body, sample.voices);
      db.db.prepare(`UPDATE speakers SET ${sample.confirm} WHERE id='S2'`).run();
      if (sample.hide) db.db.prepare("UPDATE conversation_lines SET hidden=1 WHERE conversation_ref=? AND at=?").run(ref, sample.hide);
      expect(db.ingest([speakerEdit(root, root, 0, sample.to)]).accepted).toBe(1);
      expect(conversationDetail(db, root.id).turns.map(t => t.speaker), sample.to).toEqual(sample.reads);
      expect(summarySpeakers(db, root), sample.to).toEqual(sample.reads);
    } finally {
      ctx.cleanup();
    }
  }
});

test("two people saying the same sentence both stay when one line is confirmed as me, before and after an edit", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const { root, ref } = macWithVoices(db,
      "[10:10:01] 对方 1：明天下午三点到\n[10:10:04] 对方 2：明天下午三点到\n[10:10:30] 对方 2：展架放在左边",
      [["10:10:01", "S1"], ["10:10:04", "S2"], ["10:10:30", "S2"]]);
    saveLineRoles(db, ref, root.id, [{ at: "10:10:04", line_index: 1, role: "self" }]);
    const read = () => conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text]);
    expect(read()).toEqual([["对方 1", "明天下午三点到"], ["我", "明天下午三点到"], ["对方 2", "展架放在左边"]]);
    expect(db.ingest([speakerEdit(root, root, 2, "对方 1")]).accepted).toBe(1);
    expect(read()).toEqual([["对方 1", "明天下午三点到"], ["我", "明天下午三点到"], ["对方 1", "展架放在左边"]]);
    expect(summarySpeakers(db, root)).toEqual(["对方 1", "我", "对方 1"]);
  } finally {
    ctx.cleanup();
  }
});

// Review 2026-12-12 round 2 item 3: a line confirmed as someone else lost the name the user gave them.
test("a line confirmed as someone else keeps its in-conversation name and merges with a line changed to them", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const { root, ref } = macWithVoices(db, "[10:10:01] 对方 2：三点前挂好\n[10:10:04] 对方 1：放在门口那边", []);
    saveLineRoles(db, ref, root.id, [{ at: "10:10:04", line_index: 1, role: "other" }]);
    expect(setParticipantAlias(db, { v: 1, record_id: root.id, revision_id: root.id, line_index: 1, alias_revision: ulid(),
      expected_alias_revision: null, name: "小海" }).status).toBe(200);
    expect(conversationDetail(db, root.id).turns.map(t => t.speaker)).toEqual(["对方 2", "小海"]);
    const current = db.effective(root.id)!;
    expect(db.ingest([speakerEdit(root, current, 0, "对方 1")]).accepted).toBe(1);
    expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text])).toEqual([["小海", "三点前挂好，放在门口那边"]]);
    expect(summarySpeakers(db, root)).toEqual(["小海", "小海"]);
  } finally {
    ctx.cleanup();
  }
});

// Review 2026-12-12 round 2 item 6: "对方01" and the canonical "对方 1" read as two people after an edit.
test("an old spelling of a number reads as the same person as a line changed to that number", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const { root } = macWithVoices(db, "[10:10:01] 对方 2：展架放在左边\n[10:10:04] 对方01：橙色纸鸢交给我来挂",
      [["10:10:01", "S1"], ["10:10:04", "S2"]]);
    expect(db.ingest([speakerEdit(root, root, 0, "对方 1")]).accepted).toBe(1);
    expect(db.effective(root.id)!.body).toContain("对方01：橙色");
    expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text])).toEqual([["对方 1", "展架放在左边，橙色纸鸢交给我来挂"]]);
    expect(summarySpeakers(db, root)).toEqual(["对方 1", "对方 1"]);
  } finally {
    ctx.cleanup();
  }
});

// Review 2026-12-12 item 7: a clocked line with a half-width colon was accepted but missing from the readable version.
test("clocked lines with a half-width colon stay readable and merge under their new speaker", () => {
  for (const source of ["mac.audio", "android.audio"]) {
    const ctx = setup();
    try {
      const { db } = ctx;
      const root = audio({ source, device: source === "mac.audio" ? "mac" : "android-aaaaaaaa",
        body: "[10:10:01] 对方 1:橙色纸鸢交给我来挂：三点前\n[10:10:04] 对方 2：蓝色纸鸢交给你来挂" });
      expect(db.ingest([root], source === "mac.audio" ? undefined : root.device).accepted).toBe(1);
      expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text]), source).toEqual([
        ["对方 1", "橙色纸鸢交给我来挂：三点前"], ["对方 2", "蓝色纸鸢交给你来挂"],
      ]);
      const meta = { expected_revision_id: root.id, line_index: 0, original_text: "橙色纸鸢交给我来挂：三点前", original_speaker: "对方 1" };
      const result = replaceSpeaker(root, meta, "对方 2");
      if (result.status !== 200) throw new Error("fixture edit failed");
      expect(result.body.startsWith("[10:10:01] 对方 2:橙色")).toBe(true);
      expect(db.ingest([edit(root, meta, result.body)]).accepted, source).toBe(1);
      expect(conversationDetail(db, root.id).turns.map(t => [t.speaker, t.text]), source).toEqual([
        ["对方 2", "橙色纸鸢交给我来挂：三点前，蓝色纸鸢交给你来挂"],
      ]);
    } finally {
      ctx.cleanup();
    }
  }
});

// Review 2026-12-12 item 8: once the only named line was changed, its name left the reply and "Restore" showed a number.
test("the original speaker keeps its name for Restore after their last line was changed", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const root = audio();
    expect(db.ingest([root], root.device).accepted).toBe(1);
    expect(setParticipantAlias(db, { v: 1, record_id: root.id, revision_id: root.id, line_index: 1, alias_revision: ulid(),
      expected_alias_revision: null, name: "小海" }).status).toBe(200);
    const change = speakerEdit(root, root, 1, "我");
    expect(db.ingest([change]).accepted).toBe(1);
    const record = conversationDetail(db, root.id).records[0]!;
    expect(record.speaker_corrections).toEqual([{ line_index: 1, original_speaker: "对方 1" }]);
    const names = Object.fromEntries((record.participant_aliases ?? []).flatMap(a => a.name ? [[a.participant, a.name]] : []));
    expect(names).toEqual({ "1": "小海" });
    expect(speakerChoices(record.body, 1, names, "对方 1").restore).toEqual({ speaker: "对方 1", name: "小海" });
  } finally {
    ctx.cleanup();
  }
});

test("a speaker change is never evidence for voices: voiceprints, the self speaker and per-line voices stay put", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const ref = ulid();
    const root = audio({ source: "mac.audio", device: "mac", source_ref: ref });
    expect(db.ingest([root]).accepted).toBe(1);
    const now = new Date().toISOString();
    const centroid = Buffer.from(new Float32Array([0.6, 0.8]).buffer);
    db.db.prepare("INSERT INTO speakers(id,label,name,is_me,status,centroid,created_at,seconds,conversations) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("ME", "说话人 A", "我", 1, "confirmed", centroid, now, 40, 3);
    db.db.prepare("INSERT INTO conversation_lines(conversation_ref,at,speaker_id,hidden) VALUES(?,?,?,0)").run(ref, "10:10:01", "ME");
    const snapshot = () => ({
      ...Object.fromEntries(["speakers", "voice_embeddings", "voice_samples", "sample_requests", "conversation_lines",
        "audio_settings", "conversation_line_roles"].flatMap(table => db.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
        ? [[table, db.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]] : [])),
      sync: new AudioStore(db).sync("mac"),
    });
    const before = snapshot();
    expect(before.sync).toMatchObject({ voiceprint: expect.anything() });
    const change = speakerEdit(root, root, 1, "我");
    expect(db.ingest([change]).accepted).toBe(1);
    const again = speakerEdit(root, { id: change.id, body: change.body }, 0, "对方 1");
    expect(db.ingest([again]).accepted).toBe(1);
    expect(snapshot()).toEqual(before);
  } finally {
    ctx.cleanup();
  }
});
