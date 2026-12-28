import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ulid } from "../../packages/record/index.ts";
import { conversationDetail } from "../src/conversations.ts";
import { HubDB } from "../src/db.ts";
import { SegmentDeleteSync } from "../src/devices/segment-delete-sync.ts";
import { localDateString } from "../src/local-date.ts";
import { absolute } from "../src/segment-cut-marks.ts";
import type { CutRequest } from "../src/segment-cut-plan.ts";
import type { SegmentCut } from "../src/segment-cut.ts";
import { fixture, setup } from "./helpers.ts";
import { at, saveDay } from "./segment-delete-fixture.ts";

for (const platform of ["mac", "android", "windows"]) {
  test(`SegmentDeleteHub ${platform} detail only offers a second cut when the recorder mapping survived`, () => {
    const ctx = setup();
    const { db } = ctx;
    try {
      const device = (platform === "windows" ? "win" : platform) + "-abcdefgh";
      db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,?,?,?,?,?)")
        .run(device, "fixture", platform, randomBytes(32), at(0), at(0), platform === "android" ? "collect" : "admin");
      const record = fixture({ device, source: platform + ".audio", source_ref: ulid(), kind: "span",
        t_start: at(0), t_end: at(6_000_000), capture: { method: "asr" }, body: "我：折纸船。\n我：放风筝。\n我：种花。\n我：浇水。" });
      expect(db.ingest([record]).accepted).toBe(1);
      // A library can be read before the recording registry is installed.
      expect(conversationDetail(db, record.id).records[0]).not.toHaveProperty("segment_cut");
      const key = randomBytes(32);
      const sync = new SegmentDeleteSync(db, { planKey: randomBytes(32),
        keys: { hub: "fixture", current: () => ({ version: 1, key }), read: () => key } }, () => Date.parse(at(0)) + 86_400_000);
      const call = (actor: string, op: string, body: object) => sync.execute(actor, "audio.cut." + op, { v: 1, ...body }, false);
      const capability = "audio_cut_v1", manifest = ulid(), root = record.id;
      expect(call(device, "register", { capability, manifest, root, origin: ulid(), generation: 0,
        start: String(absolute(at(0))), span: [0, 6_000_000],
        lines: [[0, 2_000_000], [2_000_000, 4_000_000], [4_000_000, 5_000_000], [5_000_000, 6_000_000]]
          .map((span, line) => ({ line, span })),
        tracks: [{ id: "mic", anchors: [[0, 0], [6_000_000, 96_000]] }] }).body).toEqual({ registered: true });
      expect(conversationDetail(db, root).records[0]?.segment_cut).toBe(true);
      const frozen = new HubDB(ctx.file, ctx.config.dbKey, { frozen: true });
      try { expect(conversationDetail(frozen, root).records[0]).not.toHaveProperty("segment_cut"); }
      finally { frozen.close(); }

      function request(members: string[]): CutRequest {
        const selected = members.at(-1)!;
        const point = { root: selected, revision: selected, line: 1 };
        const value: CutRequest = { op: ulid(), scope: "shared", date: localDateString(Date.parse(at(0))),
          segment: "s1", start: at(0), members, first: point, last: point };
        saveDay(db, value);
        return value;
      }
      const first = request([root]);
      const preview = call("local", "preview", { request: first }).body as ReturnType<SegmentCut["preview"]>;
      expect(preview.state).toBe("preview");
      expect(call(device, "progress", { capability, role: "recorder", phase: "prepared", op: first.op, ticket: preview.planMac,
        proofs: [{ root, generation: 0, manifest, proof: ulid() }] }).status).toBe(200);
      const result = call("local", "commit", { request: first, planMac: preview.planMac, cut: preview.cut });
      expect(result.body).toMatchObject({ state: "committed" });
      const fragments = (result.body as ReturnType<SegmentCut["commit"]>).fragments.map(row => row.new_id);
      expect(fragments).toHaveLength(2);
      const detail = conversationDetail(db, fragments[0]!);
      expect(detail.record_ids).toEqual(fragments);
      const again = call("local", "preview", { request: request(fragments) });
      if (platform === "windows") {
        expect(again.body).toMatchObject({ state: "preview", cut: [5_000_000, 6_000_000] });
        for (const row of detail.records) expect(row.segment_cut).toBe(true);
      } else {
        expect(again).toMatchObject({ status: 409, body: { error: "needs_review" } });
        for (const row of detail.records) expect(row).not.toHaveProperty("segment_cut");
      }
    } finally { ctx.cleanup(); }
  });
}
