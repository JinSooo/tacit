import { timingSafeEqual } from "node:crypto";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { projectionWithdrawal } from "./devices/projection-store.ts";
import { DistillStore } from "./distill/store.ts";
import { flushPendingReceipts, receiptWritten } from "./history-durability.ts";
import { distillExclusionPrefix, markDistillExclusions } from "./distill/segment-exclusion.ts";
import { iso, mac, markVersions, writingKey, type CutKeys } from "./segment-cut-marks.ts";
import { makePlan, type CutPlan, type CutRequest, type VerifiedScene } from "./segment-cut-plan.ts";
import { bindCutVerifier, type CutVerifier } from "./segment-cut-replay.ts";
import { check, type Span } from "./segment-cut-range.ts";
import { markCutMirrorPending } from "./segment-cut-ledger-mirror.ts";
import { ingestLocalAudio, isLocalAudio } from "./record-sources.ts";

export type CutHooks = {
  resolve?: CutVerifier["resolve"];
  onCommitted?: (seq: number) => void;
  keys: CutKeys; planKey: Buffer; now: () => number;
  // S resolves authenticated identity, never a device field in an upload.
  authorize: (actor:string, scope:CutRequest["scope"]) => "remote" | "local" | false;
  mapped: (actor:string, request:CutRequest) => VerifiedScene;
  prepared: (op:string, planMac:string, root:VerifiedScene["linked"][number], cut:Span) => boolean;
  reserve: (actor:string, cross:number, now:number, deleted:readonly string[]) => boolean;
};

type Operation = {
  op:string; actor:string; scope:CutRequest["scope"]; state:"preview"|"expired"|"cancelled"|"committed";
  expires:number; request_mac:string; plan_mac:string|null; commit_mac:string|null; seq:number|null; deleted_count:number|null;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k,canonical(v)]));
}
function same(a:string|null,b:string) {
  return !!a && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
function union(ranges: Span[], cut:Span) {
  const merged: Span[] = [];
  for (const interval of [...ranges,cut].sort((a,b) => a[0]-b[0])) {
    const last = merged.at(-1);
    if (last && last[1] >= interval[0]) merged[merged.length-1] = [last[0],Math.max(last[1],interval[1])];
    else merged.push(interval);
  }
  return merged;
}

export class SegmentCut {
  constructor(private db: HubDB, private hooks: CutHooks) {
    check(!db.frozen);
    bindCutVerifier(db,hooks);
  }

  private sign(kind:string,...args:unknown[]) {
    const { keys, planKey } = this.hooks;
    check(planKey.length === 32 && keys.hub);
    return mac(planKey,["cut-v1",keys.hub,kind,canonical(args)]).toString("hex");
  }

  private access(actor:string,scope:CutRequest["scope"]) {
    check(scope === "shared" || scope === "own","invalid_request",400);
    const mode = this.hooks.authorize(actor,scope);
    check(mode,"forbidden",403);
    return mode;
  }

  private read(actor:string,op:string) {
    const row = this.db.db.prepare<[string],Operation>("SELECT * FROM cut_ops WHERE op=?").get(op);
    if (row) {
      check(row.actor === actor,"forbidden",403);
      this.access(actor,row.scope);
    }
    return row;
  }

  private release(op:string,state:"cancelled"|"expired") {
    this.db.db.prepare("UPDATE cut_ops SET state=?,plan_mac=NULL WHERE op=? AND state='preview'").run(state,op);
    this.db.db.prepare("DELETE FROM cut_locks WHERE op=?").run(op);
  }

  private sweep(now:number) {
    for (const {op} of this.db.db.prepare<[number],{op:string}>(
      "SELECT op FROM cut_ops WHERE state='preview' AND expires<=?").all(now)) this.release(op,"expired");
  }

  // Display names may change between preview and cleanup. Keep them out of
  // the signed plan and look up only identities already in this reply.
  private deviceNames(ids: string[]) {
    const rows = this.db.db.prepare<[string],{id:string;name:string}>(
      "SELECT id,name FROM devices WHERE id IN (SELECT value FROM json_each(?))"
    ).all(JSON.stringify(ids));
    return Object.fromEntries(rows.filter(row => row.name.trim()).map(row => [row.id,row.name]));
  }

  private receipt(row:Operation) {
    const {op,state,seq,deleted_count,expires} = row;
    const fragments = this.db.db.prepare<[string],{root:string;ordinal:number;new_id:string;new_ref:string;start_us:number;end_us:number}>(
      "SELECT root,ordinal,new_id,new_ref,start_us,end_us FROM cut_fragments WHERE op=? ORDER BY root,ordinal").all(op);
    const delivery = this.db.db.prepare<[string],{target:string;role:string;seq:number;phase:string;error_code:string|null}>(
      "SELECT target,role,seq,phase,error_code FROM cut_delivery WHERE op=? ORDER BY target,role").all(op);
    return {op,state,seq,deleted_count,expires,fragments,delivery,devices:this.deviceNames(delivery.map(d => d.target))};
  }

  status(actor:string,op:string,cancel = false) {
    return this.db.db.transaction(() => {
      this.sweep(this.hooks.now());
      const row = this.read(actor,op);
      check(row,"not_found",404);
      if (cancel && row.state === "preview") this.release(op,"cancelled");
      return this.receipt(this.read(actor,op)!);
    }).immediate();
  }

  cancel(actor:string,op:string) { return this.status(actor,op,true); }

  preview(actor:string,input:CutRequest) {
    return this.db.db.transaction(() => {
      const now = this.hooks.now(), sql = this.db.db;
      this.sweep(now);
      const req = {...input,members:[...input.members].sort()};
      const mode = this.access(actor,req.scope);
      check(/^[0-9A-HJKMNP-TV-Z]{26}$/.test(req.op),"invalid_request",400);
      const old = this.read(actor,req.op);
      const requestMac = this.sign("preview",actor,req);
      if (old) check(old.state === "preview" && same(old.request_mac,requestMac),"changed");
      const plan = makePlan(this.db,req,actor,() => this.hooks.mapped(actor,req),now,!!old);
      const expires = old?.expires ?? now + 300_000;
      const planMac = this.sign("plan",requestMac,mode,expires,plan);
      if (old) check(same(old.plan_mac,planMac),"changed");
      else {
        sql.prepare("INSERT INTO cut_ops(op,actor,scope,state,expires,request_mac,plan_mac) VALUES(?,?,?,'preview',?,?,?)")
          .run(req.op,actor,req.scope,expires,requestMac,planMac);
        for (const {r} of plan.targets) {
          sql.prepare("INSERT OR IGNORE INTO cut_locks VALUES(?,?,?)").run(r.owner,r.origin,req.op);
          check(sql.prepare("SELECT 1 FROM cut_locks WHERE owner=? AND origin=? AND op=?").get(r.owner,r.origin,req.op),"busy");
        }
      }
      const copies = [...plan.scene.copies,...(plan.scene.unverified ?? []).map(target => ({target,role:"unverified" as const}))];
      const devices = this.deviceNames([...plan.targets.map(t => t.r.owner),...copies.map(c => c.target)]);
      return {op:req.op,state:"preview",expires,planMac,cut:plan.cut,deleted_count:plan.deleted.length,copies,devices,
        targets:plan.targets.map(({r,removed,samples}) => ({
          root:r.root,revision:r.revision,owner:r.owner,manifest:r.manifest,generation:r.generation,audio:r.audio,removed,samples,
        }))};
    }).immediate();
  }

  commit(actor:string,input:CutRequest,planMac:string,cut:Span) {
    const sql = this.db.db;
    check(!sql.inTransaction,"outer_transaction");
    let committed = false;
    const result = projectionWithdrawal(sql,() => {
      const now = this.hooks.now();
      this.sweep(now);
      const req = {...input,members:[...input.members].sort()};
      const mode = this.access(actor,req.scope);
      const row = this.read(actor,req.op);
      check(row && same(row.request_mac,this.sign("preview",actor,req)),"changed");
      const commitMac = this.sign("commit",row.request_mac,planMac,cut);
      if (row.state === "committed") {
        check(same(row.commit_mac,commitMac),"changed");
        return this.receipt(row);
      }
      if (row.state === "expired") return null;
      check(row.state === "preview" && same(row.plan_mac,planMac),"changed");
      const plan = makePlan(this.db,req,actor,() => this.hooks.mapped(actor,req),now,true);
      check(same(planMac,this.sign("plan",row.request_mac,mode,row.expires,plan)) &&
        cut.length === 2 && plan.cut.every((x,i) => x === cut[i]),"changed");
      for (const {r} of plan.targets) {
        check(sql.prepare("SELECT 1 FROM cut_locks WHERE owner=? AND origin=? AND op=?").get(r.owner,r.origin,req.op) &&
          this.hooks.prepared(req.op,planMac,r,cut),"not_prepared");
      }
      const cross = mode === "local" ? [] : this.db.deletionClosure(plan.targets.filter(t => t.r.owner !== actor).map(t => t.root.id));
      check(this.hooks.reserve(actor,cross.length,now,plan.deleted),"quota",429);
      this.replace(req.op,plan,now);
      sql.prepare(`UPDATE cut_ops SET state='committed',seq=(SELECT coalesce(max(seq),0)+1 FROM cut_ops),
        deleted_count=?,commit_mac=?,plan_mac=NULL WHERE op=?`).run(plan.deleted.length,commitMac,req.op);
      // Same transaction: a restore must never see this cut without a pending mirror.
      markCutMirrorPending(sql,(sql.prepare("SELECT seq FROM cut_ops WHERE op=?").get(req.op) as {seq:number}).seq);
      sql.prepare("DELETE FROM cut_locks WHERE op=?").run(req.op);
      committed = true;
      return this.receipt(this.read(actor,req.op)!);
    });
    // The reply lets devices erase their audio. Persist the journal removal first,
    // and finish an earlier failed sync before answering a retry.
    if (committed) receiptWritten(sql); else flushPendingReceipts(sql);
    check(result,"expired");
    // Notify only after the outer write has committed, never on receipt retries.
    // Mirror failures are tracked by the consumer and cannot undo a deletion.
    if (committed) {
      try { this.hooks.onCommitted?.(result.seq!); } catch { /* already committed */ }
    }
    return result;
  }

  private replace(op:string,plan:CutPlan,now:number) {
    const sql = this.db.db, signing = writingKey(this.db,this.hooks.keys);
    const historyHead = sql.prepare("SELECT coalesce(max(seq),0) FROM history_import_changes").pluck().get();
    const epoch = BigInt(plan.scene.epoch), hashes = new Map<string,string>();
    const localWindows = new Set(plan.targets.filter(({root}) => root.source === "windows.audio" && isLocalAudio(this.db,[root.id])).map(({root}) => root.id));
    for (const {root,versions,removed,snapshot,r} of plan.targets) {
      markVersions(this.db,signing,epoch,root,versions,removed);
      for (const v of versions) hashes.set(v.id, mac(signing.key,["cut-version",signing.hub,v]).toString("hex"));
      sql.prepare("DELETE FROM conversation_participant_aliases WHERE scope=?").run(snapshot.scope);
      sql.prepare("DELETE FROM distill_state WHERE k=?").run(distillExclusionPrefix+root.id);
      sql.prepare("INSERT INTO cut_targets VALUES(?,?,?,?,?,?,?,?,?)").run(op,root.id,r.owner,r.origin,r.generation,
        ...plan.cut,JSON.stringify(versions.map(v => v.id)),r.manifest);
      const saved = sql.prepare<[string,string],{ranges:string}>("SELECT ranges FROM cut_origins WHERE owner=? AND origin=?").get(r.owner,r.origin);
      sql.prepare("INSERT OR REPLACE INTO cut_origins VALUES(?,?,?,?,?)")
        .run(r.owner,r.origin,r.generation+1,String(epoch),JSON.stringify(union(JSON.parse(saved?.ranges ?? "[]"),plan.cut)));
    }
    sql.prepare("DELETE FROM device_changes WHERE record_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(plan.deleted));
    check(this.db.replaceCutVersions(plan.targets.map(t => t.root.id),hashes) === plan.deleted.length,"changed");
    // history_import_deleted is an existing trigger. Never let a replacement
    // become a whole-file purge on an old, frozen copy. S reconciles via cut_targets.
    sql.prepare(`INSERT INTO cut_history SELECT m.session_id,m.source_id,?,m.remote_id
      FROM json_each(?) d JOIN history_import_ids m ON m.remote_id=d.value`).run(op,JSON.stringify(plan.deleted));
    sql.prepare(`DELETE FROM history_import_changes AS c WHERE seq>? AND kind='deleted' AND EXISTS (
      SELECT 1 FROM history_import_ids m JOIN json_each(?) d ON m.remote_id=d.value
      WHERE m.session_id=c.session_id AND m.source_id=c.id)`).run(historyHead,JSON.stringify(plan.deleted));
    const excluded = new Set<string>();
    for (const {r,root,versions,keep,snapshot} of plan.targets) {
      for (const [ordinal,part] of keep.entries()) {
        const record: RecordV1 = {
          id:ulid(), schema:1, device:root.device, source:root.source, source_ref:"cut-"+ulid(), kind:"span",
          t_start:iso(epoch+BigInt(part.span[0]),root.t_start), t_end:iso(epoch+BigInt(part.span[1]),root.t_end ?? root.t_start),
          title:"对话", body:part.text, capture:{method:"asr"},
          sensitivity:versions.some(v => v.sensitivity === "private") ? "private" : versions.find(v => v.id === r.revision)!.sensitivity,
        };
        sql.prepare("INSERT INTO cut_fragments VALUES(?,?,?,?,?,?,?)").run(op,root.id,ordinal,record.id,record.source_ref,...part.span);
        const ingest = () => this.db.ingest([record]);
        const inserted = localWindows.has(root.id) ? ingestLocalAudio(this.db,root.device,ingest) : ingest();
        check(inserted.accepted === 1 && this.db.stored(record.id)?.body === part.text,"replacement_failed");
        sql.prepare("INSERT INTO cut_roots VALUES(?,?,?,?,?,?)").run(record.id,r.owner,r.origin,...part.span,JSON.stringify(part.lines));
        // Windows keeps each block clock at its original position. The new
        // root and generation scope the registration to this fragment.
        if (root.source === "windows.audio") sql.prepare("INSERT INTO cut_tracks VALUES(?,?,?)")
          .run(record.id,r.manifest,JSON.stringify(r.tracks));
        if (!snapshot.scope.startsWith("root:")) sql.prepare("UPDATE conversation_alias_roots SET scope=? WHERE record_id=?")
          .run(snapshot.scope,record.id);
        if (snapshot.excluded) excluded.add(record.id);
      }
    }
    if (excluded.size) markDistillExclusions(new DistillStore(this.db),excluded,now);
    for (const {target,role} of [...plan.scene.copies,...plan.targets.map(t => ({target:t.r.owner,role:"recorder"}))]) {
      sql.prepare(`INSERT OR IGNORE INTO cut_delivery(op,target,role,seq,phase)
        SELECT ?,?,?,coalesce(max(seq),0)+1,'pending' FROM cut_delivery WHERE target=? AND role=?`).run(op,target,role,target,role);
    }
  }
}
