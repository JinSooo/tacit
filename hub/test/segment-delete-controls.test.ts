import { test,expect } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { at,lab } from "./segment-delete-fixture.ts";

test("SegmentDeleteHub H05 10,000 seeded controls accepted and 100 ambiguous short phrases held",() => {
  const x = lab({short:true});
  try {
    x.commit();
    const short = x.records[1]!, long = x.records[0]!;
    const independent = new Set<string>();
    x.hooks.resolve = (id,owner) => independent.has(id) ? {owner,recording:{origin:id,generation:1}} : undefined;
    let seed = 0x78a9d;
    function next() { return seed = (Math.imul(1664525,seed)+1013904223) >>> 0; }
    const controls = Array.from({length:10000},(_,i) => {
      const id = ulid(), source_ref = ulid(), random = next();
      switch (i%4) {
        case 0: return {...long,id,source_ref,t_start:at(6000000+random),t_end:at(12000000+random)};
        case 1: return {...long,id,source_ref,body:"把青纸叠起来。"+random};
        case 2: independent.add(id); return {...long,id,source_ref};
        default: return {...short,id,source_ref,device:"android-bcdefghi"};
      }
    });
    const held = Array.from({length:100},() => ({...short,id:ulid(),source_ref:ulid()}));
    for (let i = 0; i < controls.length; i+=200) {
      const batch = controls.slice(i,i+200);
      expect(x.db.ingest(batch)).toEqual({accepted:batch.length,duplicates:0,rejected:[]});
      for (const r of batch) expect(x.db.stored(r.id)?.body).toBe(r.body);
    }
    const result = x.db.ingest(held);
    expect(result.accepted+result.duplicates).toBe(0);
    expect(result.rejected.filter(r => r.errors[0] === "needs_review")).toHaveLength(100);
    for (const r of held) expect(x.db.stored(r.id)).toBeNull();
    expect(x.sql.prepare("SELECT count(*) FROM tombstones").pluck().get()).toBe(3);
  } finally { x.cleanup(); }
},30000);

test("SegmentDeleteHub no marks: ingest and preview never load signing keys",() => {
  const x = lab();
  try {
    let calls = 0;
    x.hooks.keys.read = x.hooks.keys.current = () => { calls++; throw new Error("unexpected key access"); };
    x.preview();
    const r = {...x.records[1]!,id:ulid(),source_ref:ulid()};
    expect(x.db.ingest([r,r])).toEqual({accepted:1,duplicates:1,rejected:[]});
    expect(calls).toBe(0);
  } finally { x.cleanup(); }
});
