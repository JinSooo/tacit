import { expect, test } from "bun:test";
import fc from "fast-check";
import { propertyDatabase } from "./property-database.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import { fixture, setup } from "./helpers.ts";

// 模型对照：随机交错“入库、重复送达、晚到、删除、设备先删后到”，后台的真实库必须与一个简单模型时时一致。
// 模型规则来自 docs/rules/operations.md 与 devices-sync.md：删除就是真删、连带修正；删掉的记录晚到也不会复活。

type Pool = { roots: RecordV1[]; corrections: RecordV1[] };
const pool = fc.record({
  roots: fc.array(fc.record({ source: fc.constantFrom("manual.note", "codex.session"), ref: fc.integer({ min: 0, max: 3 }) }), { minLength: 1, maxLength: 5 }),
  corrections: fc.array(fc.nat(), { maxLength: 5 }),
}).map(({ roots, corrections }): Pool => {
  const rootRecords = roots.map((r, i) => fixture({
    source: r.source, t_start: `2026-11-14T10:0${i}:00+08:00`, body: `虚构原文 ${i}`,
    // 同一会话编号可能被两条不同 id 的记录同时占用，模拟两台设备重复送来同一段会话。
    ...(r.source === "codex.session" ? { source_ref: `demo#${r.ref}` } : {}),
  }));
  const all = [...rootRecords];
  const correctionRecords = corrections.map((target, i) => {
    const record = fixture({ source: "manual.correction", corrects: all[target % all.length]!.id, t_start: `2026-11-14T11:0${i}:00+08:00`, body: `虚构修正 ${i}` });
    all.push(record);
    return record;
  });
  return { roots: rootRecords, corrections: correctionRecords };
});

type Op = { kind: "ingest" | "delete" | "deviceDelete"; pick: number };
const ops = fc.array(fc.record({ kind: fc.constantFrom<Op["kind"]>("ingest", "ingest", "delete", "deviceDelete"), pick: fc.nat() }), { minLength: 1, maxLength: 30 });

class Model {
  live = new Map<string, RecordV1>();
  gone = new Set<string>();
  goneRefs = new Set<string>();
  private refKey = (r: RecordV1) => r.source_ref == null ? null : `${r.source}\u0000${r.source_ref}`;
  private usedRefs() { return new Set([...this.live.values()].flatMap(r => this.refKey(r) ?? [])); }

  ingest(r: RecordV1): "accepted" | "duplicate" {
    const ref = this.refKey(r);
    // 原记录已删：晚到的修正当作重复，删掉的内容不借修正回来。
    if (r.source === "manual.correction" && r.corrects && this.gone.has(r.corrects)) return "duplicate";
    if (this.live.has(r.id) || this.gone.has(r.id) || (ref && (this.usedRefs().has(ref) || this.goneRefs.has(ref)))) return "duplicate";
    this.live.set(r.id, r);
    return "accepted";
  }

  /** 删除一条记录及其全部（递归）修正，留下墓碑。 */
  delete(id: string, device?: string) {
    const root = this.live.get(id);
    if (!root || (device !== undefined && root.device !== device)) {
      if (device !== undefined && !this.live.has(id) && !this.gone.has(id)) this.gone.add(id);
      return 0;
    }
    const targets = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const r of this.live.values()) if (r.corrects && targets.has(r.corrects) && !targets.has(r.id)) { targets.add(r.id); grew = true; }
    }
    for (const target of targets) {
      const r = this.live.get(target)!;
      this.live.delete(target);
      this.gone.add(target);
      const ref = this.refKey(r);
      if (ref) this.goneRefs.add(ref);
    }
    return targets.size;
  }
}

test("任意交错的入库、重复送达和删除之后，库里的记录与模型一致，删掉的不会复活", () => {
  const sample = propertyDatabase();
  fc.assert(fc.property(pool, ops, ({ roots, corrections }, steps) => sample(hub => {
    const model = new Model(), everything = [...roots, ...corrections];
    for (const step of steps) {
      const record = everything[step.pick % everything.length]!;
      if (step.kind === "ingest") {
        const expected = model.ingest(record);
        const result = hub.ingest([record]);
        expect(result.rejected).toEqual([]);
        expect(result.accepted).toBe(expected === "accepted" ? 1 : 0);
      } else {
        const device = step.kind === "deviceDelete" ? "mac" : undefined;
        expect(hub.deleteMany([record.id], device)).toBe(model.delete(record.id, device));
      }
      const stored = (hub.db.prepare("SELECT id FROM records ORDER BY id").all() as { id: string }[]).map(r => r.id);
      expect(stored).toEqual([...model.live.keys()].sort());
    }
  })), { numRuns: 100 });
}, 120_000);

test("修正先于原文到达时，采集设备仍能撤下自己的孤立修正", () => {
  const ctx = setup();
  try {
    const root = fixture({ source: "manual.note", body: "展签待核对。" });
    const correction = fixture({ source: "manual.correction", corrects: root.id, body: "展签已核对。" });
    expect(ctx.db.ingest([correction]).accepted).toBe(1);
    expect(ctx.db.deleteMany([correction.id], "other")).toBe(0);
    expect(ctx.db.deleteMany([correction.id], correction.device)).toBe(1);
    expect(ctx.db.ingest([root, correction])).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(ctx.db.effective(root.id)?.body).toBe(root.body);
  } finally { ctx.cleanup(); }
});

test("回归：原记录删掉后晚到的修正不入库，修正里的内容也搜不到", () => {
  const ctx = setup();
  try {
    const root = fixture({ source: "manual.note", body: "虚构原文：会议改到周三" });
    const late = fixture({ source: "manual.correction", corrects: root.id, body: "虚构修正：会议改到周四下午" });
    ctx.db.ingest([root]);
    ctx.db.deleteMany([root.id]);
    expect(ctx.db.ingest([late])).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    expect(ctx.db.stored(late.id)).toBeNull();
    expect(ctx.db.list(new URLSearchParams({ q: "周四", body: "1" })).records).toEqual([]);
  } finally { ctx.cleanup(); }
});
