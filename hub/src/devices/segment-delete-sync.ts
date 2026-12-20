import { changedBatch } from "../history-durability.ts";
import { registeredScene, registerRecording } from "../segment-cut-registry.ts";
import { registrationSchema } from "../segment-cut-schema.ts";
import { bindCutVerifier } from "../segment-cut-replay.ts";
import { mac } from "../segment-cut-marks.ts";
import type { HubDB } from "../db.ts";
import { SegmentCut, type CutHooks } from "../segment-cut.ts";
import type { CutRequest, MappedRoot, VerifiedScene } from "../segment-cut-plan.ts";
import { check, CutError, valid, type Span } from "../segment-cut-range.ts";
import { auditSecurity, reserveRemoteDelete } from "../security-audit.ts";
import { object } from "./envelope.ts";
import { deviceAccess } from "./store.ts";
import { androidAudioOwners } from "./summary-exclusions.ts";

export type SegmentDeleteOptions = Pick<CutHooks,"keys"|"planKey"|"resolve"> & {
  // Trusted, closed capture registry, independent of the request's member list.
  scene?: (date:string, segment:string) => VerifiedScene | undefined;
};
type Body = Record<string,unknown>;
type Task = {op:string; owner:string; root:string; proof:string|null; ticket:string; detail:string};
type Delivery = {op:string; target:string; role:string; seq:number; phase:string; error_code:string|null};
const operations = new Set(["preview","commit","status","cancel","pull","progress"].map(x => "audio.cut."+x));
const id = (v:unknown) => typeof v === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(v);
function fields(value:Body, names:string) {
  const allowed = names.split(" ");
  check(Object.keys(value).every(k => allowed.includes(k)), "invalid_request",400);
}
function span(v:unknown): asserts v is Span {
  check(Array.isArray(v) && v.length === 2 && valid([v[0],v[1]]),"invalid_request",400);
}
function request(value:unknown): CutRequest {
  const r = object(value);
  check(r,"invalid_request",400);
  fields(r,"op scope date segment start members first last selection");
  check(id(r.op) && (r.scope === "own" || r.scope === "shared") &&
    [r.segment,r.start,r.date].every(x => typeof x === "string" && x.length && x.length <= 256) &&
    Array.isArray(r.members) && r.members.length && r.members.every(id),"invalid_request",400);
  for (const point of [r.first,r.last]) {
    const p = object(point);
    check(p && id(p.root) && id(p.revision) && Number.isSafeInteger(p.line) && Number(p.line)>=0,"invalid_request",400);
    fields(p,"root revision line");
  }
  if (r.selection !== undefined) span(r.selection);
  return r as CutRequest;
}

export class SegmentDeleteSync {
  private readonly sql;
  constructor(private db:HubDB, private deps:SegmentDeleteOptions, private now:()=>number,
              private onCommitted?: (seq:number) => void) {
    this.sql = db.db;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cut_prepare(
      op TEXT,owner TEXT,root TEXT,ticket TEXT NOT NULL,detail TEXT NOT NULL,proof TEXT,
      PRIMARY KEY(op,owner,root));
      CREATE TABLE IF NOT EXISTS cut_private(op TEXT PRIMARY KEY);`);
    if (!deps.scene) this.sql.exec(registrationSchema);
    bindCutVerifier(db, deps);
  }

  supports(op:string) { return operations.has(op) || (!this.deps.scene && op === "audio.cut.register"); }

  private authorize(actor:string, scope:CutRequest["scope"]) {
    if (actor === "local") return scope === "shared" ? "local" : false;
    const d = deviceAccess(this.sql,actor);
    check(d,"unpaired",401);
    const allowed = scope === "own" ? d.platform === "android" && d.role !== "agent" :
      d.role === "admin" && d.platform !== "android";
    return allowed && (d.local_only ? "local" : "remote");
  }

  private scene(actor:string,r:CutRequest,relay:boolean) {
    if (relay || r.scope === "own") check(!this.isPrivate(r),"forbidden",403);
    const scene = this.deps.scene ? this.deps.scene(r.date,r.segment) : registeredScene(this.db,actor,r,this.now());
    check(scene,"not_found",404);
    if (r.scope === "own") {
      check(scene.own && scene.linked.every(t => t.owner === actor) &&
        scene.own.members.every(x => r.members.includes(x)) && r.members.every(x => this.db.stored(x)?.device === actor),
        "forbidden",403);
    }
    return scene;
  }

  private isPrivate(r:CutRequest) {
    return this.db.deletionClosure(r.members).some(x => this.db.stored(x)?.sensitivity === "private");
  }

  private service(mapped: CutHooks["mapped"]) {
    const deps = this.deps;
    return new SegmentCut(this.db,{
      keys:deps.keys,resolve:deps.resolve,now:this.now,onCommitted:this.onCommitted,
      get planKey() { return deps.planKey; },
      authorize:(actor,scope) => this.authorize(actor,scope),
      mapped,
      prepared:(op,ticket,t) => !!this.sql.prepare(`SELECT 1 FROM cut_prepare
        WHERE op=? AND owner=? AND root=? AND ticket=? AND proof IS NOT NULL`).get(op,t.owner,t.root,ticket),
      reserve:(actor,count,now,deleted) => {
        if (actor === "local" || deviceAccess(this.sql,actor)?.local_only)
          auditSecurity(this.sql,"local.delete",{actor,now,code:String(deleted.length)});
        return reserveRemoteDelete(this.sql,actor,count,now);
      },
    });
  }

  execute(actor:string, op:string, body:Body, relay:boolean) {
    return this.executeFor(actor,op,body,relay);
  }

  executeLocalRecorder(device:string, op:"audio.cut.pull"|"audio.cut.progress", body:Body) {
    return this.executeFor(device,op,body,false,true);
  }

  private executeFor(actor:string, op:string, body:Body, relay:boolean, localRecorder = false) {
    try {
      check(this.supports(op) && body.v === 1,"invalid_request",400);
      if (actor !== "local" && !localRecorder) {
        const access = deviceAccess(this.sql,actor);
        check(access,"unpaired",401);
        check(access.role !== "agent","forbidden",403);
      }
      let scene: VerifiedScene | undefined;
      const service = this.service((actor,r) => scene = this.scene(actor,r,relay));
      if (op === "audio.cut.commit") {
        fields(body,"v request planMac cut");
        const r = request(body.request);
        this.privateAccess(r.op,relay);
        check(typeof body.planMac === "string" && /^[a-f0-9]{64}$/.test(body.planMac),"invalid_request",400);
        span(body.cut);
        return {status:200,body:service.commit(actor,r,body.planMac,body.cut)};
      }
      // Registrations and delivery acknowledgements are receipts too.
      return {status:200,body:changedBatch(this.sql,() => {
        if (op === "audio.cut.register") {
          fields(body,"v capability origin root generation manifest start span lines tracks");
          return registerRecording(this.db,actor,body);
        }
        if (op === "audio.cut.preview") {
          fields(body,"v request");
          const r = request(body.request);
          const preview = service.preview(actor,r);
          check(scene);
          if (this.isPrivate(r)) this.sql.prepare("INSERT OR IGNORE INTO cut_private VALUES(?)").run(r.op);
          for (const t of preview.targets) {
            const m = scene.linked.find(x => x.root === t.root)!;
            const detail = { ...t,origin:m.origin,epoch:scene.epoch,cut:preview.cut,expires:preview.expires,
              keep:keptGroups(m,preview.cut) };
            this.sql.prepare("INSERT OR IGNORE INTO cut_prepare VALUES(?,?,?,?,?,?)")
              .run(r.op,t.owner,t.root,preview.planMac,JSON.stringify(detail),t.audio === "expired" ? "expired" : null);
          }
          return {...preview,ready:this.ready(r.op)};
        }
        if (op === "audio.cut.cancel" || op === "audio.cut.status") {
          fields(body,"v op");
          check(id(body.op),"invalid_request",400);
          const key = body.op as string;
          this.privateAccess(key,relay);
          const result = service.status(actor,key,op === "audio.cut.cancel");
          return {...result,ready:result.state === "preview" && this.ready(key)};
        }
        return this.delivery(actor,op,body,relay,localRecorder);
      })};
    } catch (e) {
      const error = e instanceof CutError ? e : new CutError(409,"needs_review");
      if (error.status === 403 || error.status === 429) auditSecurity(this.sql,
        error.status === 429 ? "remote.delete" : "auth.denied",{actor,ok:false,code:error.code,now:this.now()});
      return {status:error.status,body:{error:error.code,repreview:error.status === 409}};
    }
  }

  private privateAccess(op:string,relay:boolean) {
    if (relay) check(!this.sql.prepare("SELECT 1 FROM cut_private WHERE op=?").get(op),"forbidden",403);
  }
  private ready(op:string) {
    return !this.sql.prepare("SELECT 1 FROM cut_prepare WHERE op=? AND proof IS NULL").get(op);
  }

  private delivery(actor:string,op:string,b:Body,relay:boolean,localRecorder:boolean) {
    check(b.capability === "audio_cut_v1","upgrade_required",409);
    const role = b.role;
    check(role === "recorder" || role === "viewer" || role === "backup","invalid_request",400);
    const target = b.target ?? actor;
    check(typeof target === "string","forbidden",403);
    if (localRecorder) {
      // A Windows PC that hosts the backend is registered as its local admin device, so its own viewer queue fills too.
      check((role === "recorder" || role === "viewer") && target === actor,"forbidden",403);
    } else {
      check(target === actor || role === "recorder" && androidAudioOwners(this.sql,actor).includes(target),"forbidden",403);
      const access = deviceAccess(this.sql,actor);
      check(access && access.role !== "agent" && (role === "recorder" || access.role !== "collect"),"forbidden",403);
      check(role !== "backup" || access.role === "admin","forbidden",403);
    }
    const common = "v capability role target";
    const queue = this.sql.prepare<[string,string],Delivery>(
      "SELECT * FROM cut_delivery WHERE target=? AND role=? ORDER BY seq").all(target,role);
    const head = queue.at(-1)?.seq ?? 0;
    const next = queue.find(x => x.phase !== "cleaned");
    const tasks = (key:string) => this.sql.prepare<[string,string],Task>(
      "SELECT * FROM cut_prepare WHERE owner=? AND op=? ORDER BY root").all(target,key);
    if (op === "audio.cut.pull") {
      fields(b,common+" after pending");
      check(Number.isSafeInteger(b.after) && Number(b.after)>=0 && Number(b.after) <= head,"invalid_cursor",409);
      const cursor = Number(b.after);
      check(!next || cursor < next.seq,"gap");
      const entry = queue.find(x => x.seq > cursor);
      check(!entry || entry.seq === cursor+1,"gap");
      const result = {head,more:(entry?.seq ?? cursor)<head,entry:entry ? this.page(entry,relay) : null};
      if (role !== "recorder") return result;
      // Query only the recorder's assignment. Cancellation must also survive a lost reply.
      if (b.pending !== undefined) check(id(b.pending),"invalid_request",400);
      const pending = this.sql.prepare<[string,string|null,string|null],{op:string;actor:string;state:string;expires:number}>(
        `SELECT o.op,o.actor,o.state,o.expires FROM cut_ops o JOIN cut_prepare p ON o.op=p.op
         WHERE p.owner=? AND ((? IS NULL AND o.state='preview') OR o.op=?) ORDER BY o.expires LIMIT 1`)
        .get(target,(b.pending ?? null) as string|null,(b.pending ?? null) as string|null);
      if (!pending) {
        check(!b.pending,"needs_review");
        return result;
      }
      this.privateAccess(pending.op,relay);
      if (pending.state === "preview" && pending.expires <= this.now()) {
        // Release only expired locks, even if the initiator is no longer authorized.
        this.sql.prepare("UPDATE cut_ops SET state='expired',plan_mac=NULL WHERE op=? AND state='preview'").run(pending.op);
        this.sql.prepare("DELETE FROM cut_locks WHERE op=?").run(pending.op);
        pending.state = "expired";
      }
      return {...result,decision:{op:pending.op,state:pending.state,
        prepare:pending.state === "preview" && actor === target ? tasks(pending.op).map(task => ({
          ...JSON.parse(task.detail),ticket:task.ticket,
        })) : []}};
    }
    fields(b,common+(b.phase === "prepared" ? " op phase ticket proofs" : " op phase seq receipt error_code"));
    check(id(b.op),"invalid_request",400);
    const key = b.op as string;
    if (b.phase === "prepared") {
      this.privateAccess(key,relay);
      const rows = tasks(key);
      check(role === "recorder" && actor === target && rows.length,"forbidden",403);
      const proofs = b.proofs;
      check(Array.isArray(proofs) && proofs.length === rows.length && this.sql.prepare(
        "SELECT 1 FROM cut_ops WHERE op=? AND state='preview' AND expires>?").get(key,this.now()),"not_prepared");
      for (const row of rows) {
        const p = object(proofs.find(p => object(p)?.root === row.root));
        const m = JSON.parse(row.detail);
        check(row.ticket === b.ticket && p && p.generation === m.generation && p.manifest === m.manifest &&
          typeof p.proof === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(p.proof) &&
          (!row.proof || row.proof === p.proof),"changed");
        this.sql.prepare("UPDATE cut_prepare SET proof=? WHERE op=? AND root=? AND owner=?").run(p.proof,key,row.root,target);
      }
      return {op:key,phase:"prepared"};
    }
    const entry = queue.find(x => x.op === key);
    check(entry,"forbidden",403);
    check(entry.seq === b.seq && (entry.phase === "cleaned" || entry === next),"gap");
    check(b.receipt === this.page(entry,relay).receipt,"changed");
    if (b.error_code !== undefined) {
      check(["storage","key_unavailable","needs_review","busy"].some(code => code === b.error_code) &&
        b.phase === entry.phase && entry.phase !== "cleaned","invalid_phase");
      this.sql.prepare("UPDATE cut_delivery SET error_code=? WHERE op=? AND target=? AND role=?")
        .run(String(b.error_code),key,target,role);
      return {op:key,seq:entry.seq,phase:entry.phase,error_code:b.error_code};
    }
    const phases = ["pending","blocked","switched","cleaned"];
    const i = phases.indexOf(entry.phase), j = phases.findIndex(p => p === b.phase);
    check(j>0 && j<=i+1,"invalid_phase");
    if (j > i) {
      this.sql.prepare("UPDATE cut_delivery SET phase=?,acked_seq=?,error_code=NULL WHERE op=? AND target=? AND role=?")
        .run(phases[j],j===3 ? entry.seq : null,key,target,role);
    }
    return {op:key,seq:entry.seq,phase:phases[Math.max(i,j)]};
  }

  private page(entry:Delivery,relay:boolean) {
    const {op,target,role,seq,phase} = entry;
    // A stable receipt survives lost replies. It never signs the mutable progress or error.
    const base = (payload:unknown) => ({op,target,role,seq,phase,receipt:mac(this.deps.planKey,
      ["cut-delivery-v1",this.deps.keys.hub,op,target,role,seq,payload]).toString("hex")});
    // Viewers receive a generation reset only. No private IDs, proof or transcript.
    if (role === "viewer") return {...base("reset"),reset:true};
    this.privateAccess(op,relay);
    const roots = this.sql.prepare<[string,string,string],{root:string;versions:string;origin:string;generation:number;proof:string}>(
      `SELECT t.root,t.versions,t.origin,t.generation,p.proof,json_extract(p.detail,'$.epoch') epoch FROM cut_targets t JOIN cut_prepare p
       ON p.op=t.op AND p.root=t.root AND p.owner=t.owner WHERE t.op=? AND (?='backup' OR t.owner=?) ORDER BY t.root`).all(op,role,target);
    const payload = roots.map(r => ({...r,versions:JSON.parse(r.versions),fragments:this.sql.prepare(
      "SELECT ordinal,new_id,new_ref,start_us,end_us FROM cut_fragments WHERE op=? AND root=? ORDER BY ordinal").all(op,r.root)}));
    check(payload.length,"needs_review");
    return {...base(payload),roots:payload};
  }
}

function keptGroups(m:MappedRoot,cut:Span) {
  return [m.lines.filter(l => l.span[1]<=cut[0]),m.lines.filter(l => l.span[0]>=cut[1])]
    .filter(group => group.length).map(group => group.map(l => l.line).sort((a,b) => a-b));
}
