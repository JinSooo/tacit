import { expect, test } from "bun:test";
import { readRecordingsWithoutEdits } from "./conversation-line-roles-fixture.ts";
import expected from "./conversation-line-roles-unchanged.json";
import { setup } from "./helpers.ts";

// Review 2026-12-12 round 2: per-line roles and names on recordings without edits read differently after the branch.
test("recordings with roles, voices and names but no edits read exactly as before speaker changes existed", () => {
  const ctx = setup();
  try {
    expect(JSON.parse(JSON.stringify(readRecordingsWithoutEdits(ctx.db)))).toEqual(expected);
  } finally {
    ctx.cleanup();
  }
});
