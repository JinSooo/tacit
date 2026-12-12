import { afterEach, beforeEach, expect, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

function namedRecording() {
  const root = fixture({ source: "mac.audio", capture: { method: "asr" }, body: "对方1：竹篮" });
  expect(ctx.db.ingest([root]).accepted).toBe(1);
  const input = { v: 1, record_id: root.id, line_index: 0, alias_revision: ulid() };
  expect(setParticipantAlias(ctx.db, { ...input, revision_id: root.id, expected_alias_revision: null, name: "海鸥" }).status).toBe(200);
  return { root, input };
}

function results(q: string) {
  return ctx.db.list(new URLSearchParams({ q, source: "mac.audio" }), { publicAliasesOnly: true }).records;
}

test("search by participant and words uses the current transcript while keeping the original recording source", () => {
  const { root, input } = namedRecording();
  expect(results("海鸥 竹篮")).toHaveLength(1);
  const edit = fixture({ source: "manual.correction", corrects: root.id, body: "对方1：陶罐" });
  expect(ctx.db.ingest([edit]).accepted).toBe(1);
  expect(results("海鸥 竹篮")).toEqual([]);
  expect(results("海鸥 陶罐")).toMatchObject([{
    id: root.id, participant_match: { revision_id: edit.id, text: "海鸥：陶罐" },
  }]);
  expect(setParticipantAlias(ctx.db, { ...input, revision_id: edit.id, expected_alias_revision: input.alias_revision,
    alias_revision: ulid(), name: "" }).status).toBe(200);
  expect(results("海鸥 陶罐")).toEqual([]);
});

test("a private correction withdraws the participant from public searches for both versions", () => {
  const { root } = namedRecording();
  const edit = fixture({ source: "manual.correction", corrects: root.id, body: "对方1：陶罐", sensitivity: "private" });
  expect(ctx.db.ingest([edit]).accepted).toBe(1);
  for (const query of ["海鸥", "海鸥 竹篮", "海鸥 陶罐"]) expect(results(query)).toEqual([]);
});
