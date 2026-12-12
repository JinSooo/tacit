import { expect } from "bun:test";
import type { RecordV1 } from "../../packages/record/index.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { conversationDetail, conversationsIn, groupSummaryLines, saveLineRoles, speakerNamer } from "../src/conversations.ts";
import { fixture, setup } from "./helpers.ts";

type DB = ReturnType<typeof setup>["db"];

/**
 * Recordings with saved per-line roles, voices, in-conversation names, two people saying the same sentence and old
 * "对方01" / "对方2" spellings, but no speaker or sentence edit. The snapshot was produced by 22f942a9, the commit
 * before speaker changes existed; reading such a recording must not change by a single byte.
 * (Half-width colons after a clock are left out on purpose: those lines used to vanish, which was a bug.)
 */
export function readRecordingsWithoutEdits(db: DB) {
  const now = "2026-12-10T09:00:00.000Z";
  const voice = db.db.prepare("INSERT INTO speakers(id,label,name,is_me,status,centroid,created_at) VALUES(?,?,?,?,?,?,?)");
  voice.run("V1", "说话人 V1", null, 0, "new", Buffer.alloc(4), now);
  voice.run("V2", "说话人 V2", null, 0, "new", Buffer.alloc(4), now);
  voice.run("V3", "说话人 V3", "小橙", 0, "confirmed", Buffer.alloc(4), now);
  voice.run("V4", "说话人 V4", null, 0, "new", Buffer.alloc(4), now);
  voice.run("V5", "说话人 V5", "我", 1, "confirmed", Buffer.alloc(4), now);
  const line = db.db.prepare("INSERT INTO conversation_lines(conversation_ref,at,speaker_id,hidden) VALUES(?,?,?,0)");
  const alias = (record: RecordV1, line_index: number, alias_revision: string, name: string) =>
    expect(setParticipantAlias(db, { v: 1, record_id: record.id, revision_id: record.id, line_index, alias_revision,
      expected_alias_revision: null, name }).status).toBe(200);
  const audio = (overrides: Partial<RecordV1>) => fixture({ capture: { method: "asr" }, kind: "span", ...overrides });

  const voices = audio({ id: "01M9MWBXEADCSMWMQXEXHZGG4C", source: "mac.audio", device: "mac", source_ref: "01M9MWBXEADCSMWMQXEXHZGG4D",
    t_start: "2026-12-10T10:09:00+08:00", t_end: "2026-12-10T10:12:00+08:00", body: [
      "[10:10:01] 对方 1：明天下午三点到",
      "[10:10:04] 对方 2：明天下午三点到",
      "[10:10:30] 对方 1：展架放在左边",
      "[10:10:40] 对方 3：橙色纸鸢交给阿林来挂",
      "[10:10:50] 对方01：蓝色纸鸢也放左边",
      "[10:11:00] 对方2：我来拿梯子",
      "[10:11:10] 我：好的谢谢你",
      "[10:11:20] 对方 1：明天下午三点到",
    ].join("\n") });
  const named = audio({ id: "01M9MWBXEADCSMWMQXEXHZGG4E", source: "mac.audio", device: "mac", source_ref: "01M9MWBXEADCSMWMQXEXHZGG4F",
    t_start: "2026-12-10T10:25:00+08:00", t_end: "2026-12-10T10:27:00+08:00", body: [
      "[10:26:01] 对方 2：三点前挂好",
      "[10:26:04] 对方 1：放在门口那边",
      "[10:26:30] 对方 1：我去拿梯子",
      "[10:26:40] 对方 2：三点前挂好",
    ].join("\n") });
  const phone = audio({ id: "01M9MWBXEADCSMWMQXEXHZGG4G", source: "android.audio", device: "android-aaaaaaaa",
    source_ref: "01M9MWBXEADCSMWMQXEXHZGG4H", t_start: "2026-12-10T10:40:00+08:00", t_end: "2026-12-10T10:42:00+08:00", body: [
      "[10:41:01] 我：找北辰码表",
      "[10:41:04] 对方 1：找北辰码表",
      "[10:41:08] 对方 2：已经放在抽屉",
      "[10:41:20] 对方1：我等会去拿",
      "[10:41:30] 对方 2：已经放在抽屉",
    ].join("\n") });
  expect(db.ingest([voices, named]).accepted).toBe(2);
  expect(db.ingest([phone], phone.device).accepted).toBe(1);
  for (const [at, id] of [["10:10:01", "V1"], ["10:10:04", "V2"], ["10:10:30", "V1"], ["10:10:40", "V3"], ["10:10:50", "V4"],
    ["10:11:00", "V5"], ["10:11:20", "V1"]]) line.run(voices.source_ref, at, id);
  saveLineRoles(db, voices.source_ref!, voices.id, [
    { at: "10:10:04", line_index: 1, role: "self" }, { at: "10:10:30", line_index: 2, role: "other" },
  ]);
  alias(voices, 0, "01M9MWBXEADCSMWMQXEXHZGG4J", "小海");
  saveLineRoles(db, named.source_ref!, named.id, [{ at: "10:26:04", line_index: 1, role: "other" }]);
  alias(named, 1, "01M9MWBXEADCSMWMQXEXHZGG4K", "小海");
  alias(phone, 2, "01M9MWBXEADCSMWMQXEXHZGG4M", "阿林");

  return [voices, named, phone].map(record => {
    const group = conversationsIn(db, Date.parse(record.t_start), Date.parse(record.t_end!))
      .find(g => g.record_ids.includes(record.id))!;
    return {
      record: record.id,
      turns: conversationDetail(db, record.id, Date.parse("2026-12-10T12:00:00+08:00")).turns,
      summary_input: groupSummaryLines(db, group, speakerNamer(db)()),
    };
  });
}
