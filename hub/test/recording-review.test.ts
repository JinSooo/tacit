import { expect, test } from "bun:test";
import { recordingReview, reviewRecordingCopies } from "../src/recording-review.ts";
import type { Originals } from "../src/backup-originals.ts";

test("a single backup check is a scope report and never proof that the original can be released", () => {
  const prefix = "audio/2026-12-30/01J00000000000000000000001/";
  const media: Originals = { version: 1, counts: { recordings: 1, frames: 0, pending: 0 },
    files: ["meta.json", "mic-0000.wav"].map((file, i) => ({
      name: prefix + file, size: 32000, hash: String(i).repeat(64), time: "10:08:23",
    })) };
  const index = recordingReview(media, "cloud");
  expect(index.recording_review).toMatchObject({ checked: 0, inspected: 1, days: 1, eligible: 0 });
  for (const where of ["folder", "file"] as const) {
    const proof = recordingReview(media, where);
    expect(proof.recording_review).toMatchObject({ source: where, checked: 1, inspected: 1, days: 1, eligible: 0 });
    expect(JSON.stringify(proof)).not.toMatch(/10:08:23|01J000|\.wav|2026-12-30|token|file:|\.json/);
  }
});

test("two recoveries must cover the same version, run, permissions and independent failure and deletion domains", () => {
  const inspection = Symbol();
  const recording = { token: "recording-version-one", bytes: 5000 };
  const first = { kind: "independent_restore" as const, storage: "A", deletionGroup: "sync",
    usableKey: true, decoded: true, withdrawalsCurrent: true, matched: recording, inspection };
  const second = { ...first, storage: "B", deletionGroup: "isolated" };
  const plan = (other: Partial<typeof first>, keptOutsideWorkingSet = true) =>
    reviewRecordingCopies([{ recording, keptOutsideWorkingSet, copies: [
      { kind: "read_here", token: recording.token }, first, { ...second, ...other },
    ] }], inspection);
  expect(plan({}).eligible).toEqual([recording]);
  expect(plan({}, false).eligible).toEqual([]);
  for (const change of [{ storage: "A" }, { deletionGroup: "sync" }, { inspection: Symbol() },
    // Another source with the same selector/size, or a failed comparison, cannot attest to this one.
    { withdrawalsCurrent: false }, { matched: { ...recording } }, { matched: undefined },
    { usableKey: false }, { decoded: false }, { storage: "" }])
    expect(plan(change).eligible).toEqual([]);
});
