import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { expect, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import cases from "../../schema/fixtures/conversation-participant-alias.json";
import { conversationDetail, conversationsIn, groupSummaryLines, saveSummary, speakerNamer } from "../src/conversations.ts";
import { displayParticipantLine, normalizeParticipantName, numberedParticipant, participantAliases, participantSearchFrom } from "../src/conversation-participant-alias.ts";
import { publicRecord } from "../src/record-catalog.ts";
import { fixture, setup } from "./helpers.ts";

const identities = new Map([
  ["scene-a", "00000000-0000-4000-8000-000000000001"],
  ["scene-b", "00000000-0000-4000-8000-000000000002"],
  ["scene-private", "00000000-0000-4000-8000-000000000003"],
]);
const device = "android-fixture";
const start = "2026-12-10T10:00:00+08:00";

test("participant name validation and labels match the shared cases", () => {
  for (const { input, normalized } of cases.validation) expect(normalizeParticipantName(input) ?? null, input).toBe(normalized);
  for (const { line, number } of cases.labels) expect(numberedParticipant(line) ?? null, line).toBe(number);
});

for (const sample of cases.cases) test(sample.case, () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const records = new Map(cases.roots.map(({ id, scope, lines, private: hidden }) => [id, fixture({
      source: "android.audio", device, source_ref: "fixture:" + id, capture: { method: "asr" },
      t_start: start, body: lines.join("\n"), sensitivity: hidden ? "private" : "normal",
      ...(scope ? { context: { extra: { conversation_scene_id: identities.get(scope)! } } } : {}),
    })]));
    const anchor = records.get(sample.anchor)!;
    const initial = [...new Set([sample.anchor, ...sample.active.filter(id => id !== "phone-new")])];
    expect(db.ingest(initial.map(id => records.get(id)!), device).accepted).toBe(initial.length);
    const group = conversationsIn(db, Date.parse(start), Date.parse(start))[0]!;
    saveSummary(db, group, { title: "合成档案", summary: "核对纸鸢", points: [] });
    const write = (name: string, line = sample.line, expected: string | null = null) => {
      const revision = ulid();
      const input = { v: 1, record_id: anchor.id, revision_id: anchor.id, line_index: line,
        expected_alias_revision: expected, alias_revision: revision, name };
      expect(setParticipantAlias(db, input).status).toBe(200);
      expect(setParticipantAlias(db, input).status).toBe(200);
      return revision;
    };
    if (sample.case === "same_name_different_participants") write(sample.input, 0);
    const revision = write(sample.input);
    if (sample.active.includes("phone-new")) expect(db.ingest([records.get("phone-new")!], device).accepted).toBe(1);
    if (!sample.active.includes(sample.anchor)) expect(db.delete(anchor.id)).toBe(true);
    const participant = numberedParticipant(anchor.body.split("\n")[sample.line]!)!;
    const displayed = sample.active.flatMap(id => {
      const root = records.get(id)!;
      const name = participantAliases(db, root.id, root.body).find(a => a.participant === participant)?.name;
      return name === sample.input ? root.body.split("\n").flatMap((line, index) =>
        numberedParticipant(line) === participant ? [[id, index]] : []) : [];
    });
    expect(displayed).toEqual(sample.matches);
    if (sample.active.includes(sample.anchor)) {
      expect(conversationDetail(db, anchor.id).summary).toBeNull();
      expect(db.stored(anchor.id)?.body).toBe(anchor.body);
    }
    if (sample.case === "same_name_different_participants") {
      expect(conversationDetail(db, anchor.id).turns.filter(turn => turn.speaker === sample.input).length).toBeGreaterThan(1);
    }
    if (sample.publicMatches) {
      const options = { publicAliasesOnly: true, recordFilter: publicRecord };
      expect(db.list(new URLSearchParams({ q: sample.input }), options).records).toEqual([]);
      const denied = () => setParticipantAlias(db, {
        v: 1, record_id: anchor.id, revision_id: anchor.id, line_index: sample.line, expected_alias_revision: revision,
        alias_revision: ulid(), name: sample.input,
      }, { device: "mac-fixture", platform: "mac", admin: true, relay: true });
      expect(denied).toThrow();
    }
    if (sample.renamed) {
      expect(db.list(new URLSearchParams({ q: sample.searchBefore })).records).toHaveLength(2);
      const renamed = write(sample.renamed, sample.line, revision);
      expect(db.list(new URLSearchParams({ q: sample.searchBefore })).records).toEqual([]);
      const found = db.list(new URLSearchParams({ q: sample.searchAfter })).records;
      expect(found).toHaveLength(2);
      expect(found.find(r => r.id === anchor.id)?.participant_match?.text).toBe(sample.summaryLine!);
      const summaryGroup = conversationsIn(db, Date.parse(start), Date.parse(start))[0]!;
      expect(groupSummaryLines(db, summaryGroup, speakerNamer(db)()).filter(line => line.source.record_id === anchor.id)[0]?.speaker)
        .toBe(sample.renamed);
      expect(saveSummary(db, summaryGroup, { title: "旧名字", summary: "旧输入", points: [] }, undefined, { device, revisions: undefined })).toBe(false);
      write("", sample.line, renamed);
      expect(db.list(new URLSearchParams({ q: sample.searchAfter })).records).toEqual([]);
      expect(displayParticipantLine(anchor.body.split("\n")[sample.line]!, sample.renamed)).toBe(sample.summaryLine!);
    }
    expect(db.deleteMany(sample.active.map(id => records.get(id)!.id))).toBe(sample.active.length);
    expect(db.db.prepare("SELECT count(*) n FROM conversation_participant_aliases").get()).toEqual({ n: 0 });
    expect(db.list(new URLSearchParams({ q: sample.input })).records).toEqual([]);
  } finally { ctx.cleanup(); }
});

test("按参与者名字搜索从已命名的人出发，不在每次搜索时走遍所有录音", () => {
  // 回归：一年约 5.5 万段录音时，每次搜索都多花约 110 毫秒走遍录音。
  const ctx = setup();
  try {
    const plan = ctx.db.db.prepare(`EXPLAIN QUERY PLAN SELECT a.*,r.rowid,r.id FROM ${participantSearchFrom}
      WHERE a.name IS NOT NULL ORDER BY a.participant`).all() as { detail: string }[];
    expect(plan[0]!.detail).toBe("SCAN a");
  } finally { ctx.cleanup(); }
});
