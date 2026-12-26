import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { expect, spyOn, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { conversationDetail } from "../src/conversations.ts";
import { Projection } from "../src/devices/projection.ts";
import { relayProjectionBytes } from "../src/devices/projection-store.ts";
import { fixture, setup } from "./helpers.ts";

const at = Date.parse("2026-01-06T00:00:00Z");
const device = "android-fixture";
function recording(i: number) {
  const t_start = new Date(at + 60_000 * i).toISOString();
  return fixture({ source: "android.audio", device, source_ref: "sample-" + i, capture: { method: "asr" },
    t_start, kind: "span", t_end: new Date(at + 60_000 * i + 10_000).toISOString(),
    context: { extra: { conversation_scene_id: "00000000-0000-4000-8000-000000000001" } },
    body: `[${t_start.slice(11, 19)}] 对方 2：花园第${i}号，${"整理样本。".repeat(30)}` });
}

test("a named scene checks all participants once per snapshot, including a private root outside the scene", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const records = Array.from({ length: 48 }, (_, i) => recording(i));
    const first = records[0]!;
    expect(db.ingest(records, device).accepted).toBe(records.length);
    expect(setParticipantAlias(db, { v: 1, record_id: first.id, revision_id: first.id, line_index: 0,
      expected_alias_revision: null, alias_revision: ulid(), name: "园丁" }).status).toBe(200);
    const effective = spyOn(db, "effective");
    try {
      const detail = conversationDetail(db, first.id);
      expect(detail.records.every(r => r.participant_aliases?.[0]?.name === "园丁")).toBe(true);
      expect(effective.mock.calls.length).toBeLessThan(10 * records.length);
    } finally { effective.mockRestore(); }
    expect(db.ingest([{ ...recording(1000), sensitivity: "private" }], device).accepted).toBe(1);
    const later = conversationDetail(db, first.id);
    expect(later.records).toHaveLength(records.length);
    expect(later.records.every(r => !r.participant_aliases)).toBe(true);
    expect(JSON.stringify(later.turns)).not.toContain("园丁");
  } finally { ctx.cleanup(); }
});

type DetailPage = { detail_page: { offset: number; total: number; raw_bytes: number; sha256: string; data: string } };

test("the shared desktop fixture decodes to an unwrapped detail with all of its sources", async () => {
  const { pages, detail } = await Bun.file(new URL("../../schema/fixtures/conversation-detail-pages.json", import.meta.url)).json();
  const bytes: Buffer[] = [];
  const hash = pages[0].detail_page.sha256;
  let offset = 0;
  for (const { detail_page: page } of pages as DetailPage[]) {
    expect(page.offset).toBe(offset);
    expect(page.sha256).toBe(hash);
    const part = Buffer.from(page.data, "base64");
    bytes.push(part);
    offset += part.length;
  }
  const packed = Buffer.concat(bytes);
  expect(createHash("sha256").update(packed).digest("hex")).toBe(hash);
  const raw = inflateRawSync(packed);
  for (const { detail_page: page } of pages as DetailPage[]) {
    expect(page.total).toBe(offset);
    expect(page.raw_bytes).toBe(raw.length);
  }
  expect(JSON.parse(raw.toString())).toEqual(detail);
});

test("an oversized scene survives the mailbox limit as one authenticated version, or restarts after edits", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const rows = Array.from({ length: 750 }, (_, i) => recording(i));
    expect(db.ingest(rows, device).accepted).toBe(rows.length);
    const id = rows.at(-1)!.id, now = at + 86_400_000;
    const read = (max: number, extra: object) => new Projection(db, now).read("conversations.detail",
      { record_id: id, ...extra }, max);
    const detail = conversationDetail(db, id, now);
    expect(detail.record_ids).toEqual(rows.map(r => r.id));
    expect(() => read(relayProjectionBytes, {})).toThrow(expect.objectContaining({ status: 413 }));
    expect(read(4 * 1024 * 1024, { detail_pages: true })).toEqual(detail);
    const page = (max: number, cursor?: object) => (read(max, { detail_pages: true, cursor }) as DetailPage).detail_page;
    const first = page(32 * 1024);
    expect(first.offset).toBe(0);
    const parts = [Buffer.from(first.data, "base64")];
    let offset = parts[0]!.length;
    expect(first.total).toBeGreaterThan(offset);
    const cursor = { offset, sha256: first.sha256 };
    while (offset < first.total) {
      // A route can change between direct and relayed reads.
      const next = page(relayProjectionBytes, { offset, sha256: first.sha256 });
      expect(Buffer.byteLength(JSON.stringify({ status: 200, body: { detail_page: next } }))).toBeLessThanOrEqual(relayProjectionBytes);
      expect(next.offset).toBe(offset);
      expect(next.sha256).toBe(first.sha256);
      const bytes = Buffer.from(next.data, "base64");
      expect(bytes.length).toBeGreaterThan(0);
      parts.push(bytes);
      offset += bytes.length;
    }
    const packed = Buffer.concat(parts);
    expect(packed.length).toBe(first.total);
    expect(createHash("sha256").update(packed).digest("hex")).toBe(first.sha256);
    const raw = inflateRawSync(packed);
    expect(raw.length).toBe(first.raw_bytes);
    expect(JSON.parse(raw.toString())).toEqual(detail);
    expect(() => page(1024, { ...cursor, offset: -1 })).toThrow();
    const edit = fixture({ source: "manual.correction", corrects: rows[1]!.id, body: "修订后的样本记录", capture: { method: "manual" } });
    expect(db.ingest([edit]).accepted).toBe(1);
    expect(() => page(relayProjectionBytes, cursor)).toThrow(expect.objectContaining({ status: 409 }));
    expect(db.ingest([{ ...recording(750), sensitivity: "private" }], device).accepted).toBe(1);
    expect(() => page(relayProjectionBytes, cursor)).toThrow(expect.objectContaining({ status: 404 }));
  } finally { ctx.cleanup(); }
}, 30_000);
