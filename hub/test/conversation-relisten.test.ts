import { expect, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { conversationDetail } from "../src/conversations.ts";
import { setConversationRelisten, type RelistenLine } from "../src/conversation-relisten.ts";
import { splitLine } from "../src/conversation-line-correction.ts";
import { Projection } from "../src/devices/projection.ts";
import { markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { DistillStore } from "../src/distill/store.ts";
import { ulid } from "../../packages/record/index.ts";
import languageFixtures from "../../schema/fixtures/conversation-language.json";
import { fixture, setup } from "./helpers.ts";

test("an existing encrypted History database upgrades without rewriting its Mac transcript", () => {
  const ctx = setup();
  const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
    t_end: "2026-11-08T10:00:10+08:00", body: "[10:00:00] 我：晚市的灯塔模型放在入口。" });
  try {
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    ctx.db.db.exec("DROP TABLE conversation_relisten");
    ctx.db.close();
    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.prepare("SELECT count(*) AS n FROM conversation_relisten").get()).toEqual({ n: 0 });
      expect(conversationDetail(upgraded, record.id).records[0]?.body).toBe(record.body);
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
    } finally { upgraded.close(); }
  } finally { ctx.cleanup(); }
});

test("the Hub accepts and displays the outcome shapes in the shared relisten fixtures", () => {
  const ctx = setup();
  try {
    for (const example of languageFixtures.relisten_outcome) {
      const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
        t_end: "2026-11-08T10:00:10+08:00", body: `[10:00:00] 我：${example.original}` });
      expect(ctx.db.ingest([record]).accepted, example.name).toBe(1);
      const outcome = example.expected === "replace" ? { replacement: example.text } : { collapsed: true };
      const result = setConversationRelisten(ctx.db, { record_id: record.id, revision_id: record.id, batch_id: ulid(),
        lines: [{ line_index: 0, original_text: example.original, ...outcome }],
      }, { device: record.device, platform: "mac" });
      expect(result.status, example.name).toBe(200);
      const detail = conversationDetail(ctx.db, record.id);
      const turn = detail.turns.flatMap(turn => turn.sources?.some(source => source.record_id === record.id) ? [turn.text] : []);
      expect(turn, example.name).toEqual(example.expected === "replace" ? [example.text] : []);
      expect(ctx.db.deleteMany([record.id])).toBe(1);
    }
  } finally { ctx.cleanup(); }
});

test("relisten batches replace only the readable text, use original coordinates and disappear with the recording", () => {
  const ctx = setup();
  const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
    t_end: "2026-11-08T10:00:10+08:00", body: "[10:00:00] 我：晚市的灯塔模型放在入口。\n\n[10:00:07] 对方 1：あお" });
  const actor = { device: record.device, platform: "mac" };
  try {
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    const initial = { record_id: record.id, revision_id: record.id, batch_id: ulid(),
      lines: [{ line_index: 2, original_text: "あお", collapsed: true }] };
    expect(() => setConversationRelisten(ctx.db, initial, { ...actor, device: "mac-synthetic" }))
      .toThrow(expect.objectContaining({ status: 403 }));
    expect(setConversationRelisten(ctx.db, initial, actor)).toEqual({ status: 200, body: { duplicate: false } });
    expect(conversationDetail(ctx.db, record.id).turns).toHaveLength(1);
    const final = { ...initial, batch_id: ulid(), lines: [{ line_index: 2, original_text: "あお", replacement: "亮灯" }] };
    expect(setConversationRelisten(ctx.db, { ...final, revision_id: ulid() }, actor)).toMatchObject({
      status: 409, body: { current_revision_id: record.id },
    });
    expect(setConversationRelisten(ctx.db, { ...final, lines: [{ ...final.lines[0]!, original_text: "あ" }] }, actor)).toMatchObject({
      status: 409, body: { current_revision_id: record.id },
    });
    expect(setConversationRelisten(ctx.db, final, actor).status).toBe(200);
    expect(setConversationRelisten(ctx.db, initial, actor)).toEqual({ status: 200, body: { duplicate: true } });
    const detail = conversationDetail(ctx.db, record.id);
    expect(detail.turns[1]).toMatchObject({ text: "亮灯", sources: [
      { record_id: record.id, revision_id: record.id, line_index: 2, start: 0, end: 2 },
    ] });
    expect(detail.records[0]?.body).toBe(record.body);
    expect(ctx.db.stored(record.id)?.body).toBe(record.body);
    const correction = fixture({ corrects: record.id, source: "manual.correction", capture: { method: "manual" },
      body: "[10:00:00] 我：晚市的灯塔模型放在入口。\n\n[10:00:07] 对方 1：把底座搬过来。" });
    expect(ctx.db.ingest([correction]).accepted).toBe(1);
    expect(conversationDetail(ctx.db, record.id).turns[1]?.text).toBe("把底座搬过来。");
    expect(setConversationRelisten(ctx.db, final, actor)).toMatchObject({
      status: 409, body: { current_revision_id: correction.id },
    });
    expect(ctx.db.deleteMany([record.id])).toBe(2);
    expect(ctx.db.db.prepare("SELECT count(*) AS n FROM conversation_relisten").get()).toEqual({ n: 0 });
    expect(ctx.db.db.prepare("SELECT id FROM tombstones ORDER BY id").all()).toHaveLength(2);
  } finally { ctx.cleanup(); }
});

test("the shared relisten application cases keep the Hub's original line coordinates", () => {
  const ctx = setup();
  try {
    for (const example of languageFixtures.relisten_application) {
      const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
        t_end: "2026-11-08T10:00:30+08:00", body: example.body });
      expect(ctx.db.ingest([record]).accepted).toBe(1);
      const raw = record.body.split("\n");
      const result = setConversationRelisten(ctx.db, { record_id: record.id, revision_id: record.id, batch_id: ulid(),
        lines: example.lines.map(line => ({ ...line, original_text: splitLine(raw[line.line_index]!).text })),
      }, { device: record.device, platform: "mac" });
      expect(result.status, example.name).toBe(200);
      const detail = conversationDetail(ctx.db, record.id);
      expect(detail.turns.map(turn => ({ line_index: turn.sources?.[0]?.line_index, text: turn.text })), example.name)
        .toEqual(example.expected);
      expect(detail.records[0]?.body).toBe(example.body);
      ctx.db.deleteMany([record.id]);
    }
  } finally { ctx.cleanup(); }
});

test("exclusion and identical private revisions keep the relisten layer, while edited words withdraw it", () => {
  const ctx = setup();
  const example = languageFixtures.relisten_application[0]!;
  const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
    t_end: "2026-11-08T10:00:30+08:00", body: example.body });
  const read = (includePrivate: boolean) =>
    new Projection(ctx.db, Date.now()).read("records.get", { ids: [record.id], include_corrections: true }, 640 * 1024, includePrivate);
  try {
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    const raw = record.body.split("\n");
    const lines = example.lines.map(line => ({ ...line, original_text: splitLine(raw[line.line_index]!).text }));
    const publish = () => setConversationRelisten(ctx.db, {
      record_id: record.id, revision_id: record.id, batch_id: ulid(), lines,
    }, { device: record.device, platform: "mac" });
    expect(publish().status).toBe(200);
    const text = () => conversationDetail(ctx.db, record.id).turns.map(turn => turn.text);
    const before = text();
    expect(before).toEqual(example.expected.map(line => line.text));
    expect(read(false)).toMatchObject({ records: [{ body: record.body, relisten: { revision_id: record.id, lines: example.lines } }] });

    ctx.db.db.transaction(() => markDistillExclusions(new DistillStore(ctx.db), new Set([record.id]), Date.now())).immediate();
    expect(conversationDetail(ctx.db, record.id).state).toBe("excluded");
    expect(text()).toEqual(before);
    expect(publish().status).toBe(200);
    expect(read(false)).toMatchObject({ records: [{ relisten: { revision_id: record.id, lines: example.lines } }] });

    ctx.db.db.transaction(() => ctx.db.withdrawHistoryPrivacy(record.id, ctx.db.effective(record.id)!)).immediate();
    const privateVersion = ctx.db.effective(record.id)!;
    expect(privateVersion.sensitivity).toBe("private");
    expect(text()).toEqual(before);
    expect(read(false)).toEqual({ records: [{ id: record.id, redacted_private: true }], missing: [], next_cursor: null });
    expect(read(true)).toMatchObject({ records: [{ body: record.body }, { corrections: [{
      id: privateVersion.id, body: record.body, relisten: { revision_id: privateVersion.id, lines: example.lines },
    }] }] });
    expect(conversationDetail(ctx.db, record.id).turns[1]?.sources?.[0]?.revision_id).toBe(privateVersion.id);

    const correction = fixture({ corrects: record.id, source: "manual.correction", capture: { method: "manual" },
      t_start: new Date(Date.parse(privateVersion.t_start) + 1000).toISOString(),
      body: raw.map((line, index) => index === 2 ? "[10:00:07] 对方 1：先检查电池。" : line).join("\n") });
    expect(ctx.db.ingest([correction]).accepted).toBe(1);
    expect(text().join("")).toContain("先检查电池。");
    expect(text().join("")).not.toContain("把灯点亮。");
    expect(JSON.stringify(read(true))).not.toContain('"relisten"');
  } finally { ctx.cleanup(); }
});

test("records.get pages relisten lines with their original body and rejects a cursor after the batch changes", () => {
  const ctx = setup();
  const body = ["[10:00:00] 我：あお", "[10:00:03] 对方 1：" + "🧭灯".repeat(5500), "[10:00:07] 我：Nope"].join("\n");
  const record = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" }, body,
    t_end: "2026-11-08T10:00:30+08:00" });
  const publish = (replacement: string) => setConversationRelisten(ctx.db, {
    record_id: record.id, revision_id: record.id, batch_id: ulid(),
    lines: [{ line_index: 0, original_text: "あお", replacement }, { line_index: 2, original_text: "Nope", collapsed: true }],
  }, { device: record.device, platform: "mac" });
  type Page = { records: { body: string; relisten?: { lines: RelistenLine[] } }[]; next_cursor: string | null };
  const read = (cursor?: string) => new Projection(ctx.db, Date.now())
    .read("records.get", { ids: [record.id], cursor }, 12_000, false) as Page;
  try {
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    expect(publish("把灯点亮。").status).toBe(200);
    const before = read();
    expect(before.next_cursor).toBeTruthy();
    expect(before.records[0]?.relisten?.lines).toMatchObject([{ line_index: 0, replacement: "把灯点亮。" }]);
    expect(publish("把灯摆正。").status).toBe(200);
    expect(() => read(before.next_cursor!)).toThrow(expect.objectContaining({ status: 409 }));

    let page = read();
    const fragments: string[] = [];
    const applied: RelistenLine[] = [];
    while (true) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(12_000);
      for (const entry of page.records) {
        fragments.push(entry.body);
        applied.push(...entry.relisten?.lines ?? []);
      }
      if (!page.next_cursor) break;
      page = read(page.next_cursor);
    }
    expect(fragments.join("")).toBe(body);
    expect(applied).toEqual([{ line_index: 0, replacement: "把灯摆正。" }, { line_index: 2, collapsed: true }]);
  } finally { ctx.cleanup(); }
});
