import { randomBytes } from "node:crypto";
import { test,expect } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import data from "../../schema/fixtures/segment-delete.json";
import { excludedDistillRoot } from "../src/distill/segment-exclusion.ts";
import { DistillStore } from "../src/distill/store.ts";
import { projectionHead } from "../src/devices/projection-store.ts";
import { actor, at, lab, saveDay } from "./segment-delete-fixture.ts";

test("SegmentDeleteHub H02 replace two roots and correction, retry and cut again on original clock",() => {
  const x = lab();
  try {
    const {db,sql,ids,req,mapping} = x;
    const p = x.preview();
    expect(x.keys.size).toBe(0);
    expect(p.cut).toEqual([2400000,3600000]);
    const receipt = x.commit(p);
    expect(receipt.fragments).toHaveLength(4);
    expect(receipt.deleted_count).toBe(3);
    expect(x.commit(p)).toEqual(receipt);
    expect(x.service.status(actor,req.op)).toEqual(receipt);
    for (const name of data.scene.expected.deletedVersions) expect(db.stored(ids[name]!)).toBeNull();
    expect(db.stored(ids.n!)!.body).toBe(x.records[2]!.body);
    for (const part of data.scene.expected.fragments) {
      const f = receipt.fragments.find(f => f.root === ids[part.root] && f.ordinal === part.ordinal)!;
      const record = db.stored(f.new_id)!;
      expect(record).toMatchObject({source_ref:f.new_ref,t_start:at(part.span[0]!),t_end:at(part.span[1]!),
        sensitivity:part.private ? "private":"normal",body:part.text,corrects:null});
      expect(record.context).toBeUndefined();
      expect(excludedDistillRoot(db,f.new_id)).toBe(part.excluded);
    }
    expect(sql.prepare("SELECT detail_code FROM security_audit WHERE action='remote.delete'").pluck().all()).toEqual(["1"]);
    req.op = ulid();
    req.members = [...receipt.fragments.map(f => f.new_id),ids.n!];
    mapping.linked = receipt.fragments.map(f => {
      const r = mapping.linked.find(r => r.root === f.root)!;
      return {...r,root:f.new_id,revision:f.new_id,generation:r.generation+1,span:[f.start_us,f.end_us],
        lines:[{line:0,span:[f.start_us,f.end_us]}]};
    });
    const left = receipt.fragments.find(f => !f.ordinal)!.new_id;
    req.first = req.last = {root:left,revision:left,line:0};
    req.selection = [100,200];
    saveDay(db,req);
    x.keys.set(2,randomBytes(32));
    expect(x.commit().deleted_count).toBe(2);
    expect(sql.prepare("SELECT DISTINCT version FROM cut_marks ORDER BY version").pluck().all()).toEqual([1,2]);
    expect(db.ingest([{...x.records[1]!,id:ulid(),source_ref:ulid()}]).rejected[0]?.errors).toEqual(["reject_replay"]);
    for (const f of receipt.fragments) expect(!!db.stored(f.new_id)).toBe(!!f.ordinal);
    expect(sql.prepare("SELECT DISTINCT ranges FROM cut_origins").pluck().all()).toEqual(["[[0,3600000]]"]);
    expect(sql.pragma("integrity_check",{simple:true})).toBe("ok");
  } finally { x.cleanup(); }
});

test("SegmentDeleteHub H02 failure on first insert rolls back deletion, summary, ledger, quota and notices",() => {
  const x = lab();
  try {
    const {db,sql,ids,req} = x;
    const p = x.preview(), head = projectionHead(sql);
    sql.exec("CREATE TEMP TRIGGER cut_fault BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT,'synthetic interruption'); END");
    expect(() => x.commit(p)).toThrow("synthetic interruption");
    expect(db.effective(ids.m!)!.id).toBe(ids.c!);
    expect(new DistillStore(db).day(req.date)?.brief).toBe("折纸活动");
    expect(projectionHead(sql)).toEqual(head);
    for (const table of ["cut_keys","cut_targets","cut_delivery","cut_marks","cut_origins","cut_fragments","tombstones","security_audit"]) {
      expect(sql.prepare("SELECT count(*) FROM "+table).pluck().get()).toBe(0);
    }
    sql.exec("DROP TRIGGER cut_fault");
    expect(x.commit(p).seq).toBe(1);
  } finally { x.cleanup(); }
});
