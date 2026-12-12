import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import data from "../../schema/fixtures/segment-delete.json";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { distillExclusionPrefix } from "../src/distill/segment-exclusion.ts";
import { localDateString } from "../src/local-date.ts";
import { iso } from "../src/segment-cut-marks.ts";
import type { CutRequest, VerifiedScene } from "../src/segment-cut-plan.ts";
import type { Span } from "../src/segment-cut-range.ts";
import { SegmentCut, type CutHooks } from "../src/segment-cut.ts";
import { reserveRemoteDelete } from "../src/security-audit.ts";
import { fixture } from "./helpers.ts";

export const at = (us:number) => iso(BigInt(data.epochUs)+BigInt(us));
export const actor = "mac-abcdefgh";
export function saveDay(db:HubDB,req:CutRequest,marker = "折纸活动") {
  new DistillStore(db).upsertDay({date:req.date,brief:marker,detail:{
    summary:marker, timeline:[],cutoff:at(7000000),omitted_record_ids:[],
    items:[{id:req.segment,title:marker,description:marker,record_ids:req.members,
      t_start:req.start,t_end:at(6000000),active_seconds:6,sources:["mac.audio"],apps:[],project_id:null,
      evidence:req.members.map(id => ({id,source:db.stored(id)!.source}))}],
  }});
}

export function lab(options:{short?:boolean;public?:boolean;rich?:boolean} = {}) {
  const dir = mkdtempSync(join(tmpdir(),"cut-")), file = join(dir,"history.db");
  const secret = randomBytes(32).toString("hex");
  const db = new HubDB(file,secret), sql = db.db;
  const cleanup = () => { if (sql.open) db.close(); rmSync(dir,{recursive:true,force:true}); };
  try {
    const {scene,replay} = data;
    const ids: Record<string,string> = {m:ulid(),a:ulid(),n:ulid(),c:ulid()};
    const pair = (span:number[]):Span => [span[0]!,span[1]!];
    const roots = scene.roots.map(r => options.short && r.id === "a" ? {...r,...replay.short,id:"a",revision:"a"} : r);
    const lines = (root:string) => options.short && root === "a" ? [{line:0,...replay.short}] :
      scene.lines.filter(l => l.root === root);
    const records = roots.map(r => fixture({
      id:ids[r.id],source:r.source,device:r.device,source_ref:r.ref,kind:"span",capture:{method:"asr"},
      t_start:at(r.span[0]!),t_end:at(r.span[1]!),body:lines(r.id).map(l => options.rich && r.id === "a" && l.line === 1 ? "对方 1："+l.text+"蓝".repeat(40000) : l.text).join("\n"),
      sensitivity:!options.public && r.private ? "private":"normal",
    }));
    const correction = fixture({id:ids.c,source:"manual.correction",corrects:ids.m,t_start:at(7000000),
      body:records[0]!.body.replace(scene.lines[0]!.text,scene.corrections[0]!.replace),
      context:{extra:{conversation_line_correction:{line_index:0,original_text:scene.lines[0]!.text,expected_revision_id:ids.m!}}}});
    const result = db.ingest([...records,correction]);
    if (result.accepted !== 4) throw new Error(JSON.stringify(result));
    if (!options.public) new DistillStore(db).setState(distillExclusionPrefix+ids.a,true);
    const point = {root:ids.m!,revision:ids.c!,line:1};
    const req:CutRequest = {op:ulid(),scope:"shared",date:localDateString(Date.parse(at(0))),
      start:at(0),segment:scene.segment.id,members:records.map(r => r.id),first:point,last:point,selection:pair(scene.selection.span)};
    saveDay(db,req);
    const mapping:VerifiedScene = {epoch:data.epochUs,span:[0,6000000],copies:[{role:"viewer",target:"viewer"}],
      linked:roots.filter(r => scene.selection.linkedRoots.includes(r.id)).map(r => ({
        root:ids[r.id]!,owner:r.device,revision:ids[r.revision]!,origin:r.origin,generation:r.generation,manifest:ulid(),
        span:pair(r.span),lines:lines(r.id).map(l => ({line:l.line,span:pair(l.span)})),
        tracks:[{id:"mic",anchors:[[0,0],[6000000,96000]]}],audio:"mapped",
      }))};
    const clock = {now:Date.parse(at(0))+86400000};
    const keys = new Map<number,Buffer>();
    const hooks:CutHooks = {now:() => clock.now,authorize:() => "remote",planKey:randomBytes(32),
      mapped:() => mapping,prepared:() => true,reserve:(actor,count,now) => reserveRemoteDelete(sql,actor,count,now),
      keys:{hub:"lab",current:first => {
        if (first && !keys.size) keys.set(1,randomBytes(32));
        const version = Math.max(...keys.keys());
        return {version,key:keys.get(version)!};
      },read:version => keys.get(version)}};
    const service = new SegmentCut(db,hooks);
    const preview = () => service.preview(actor,req);
    const commit = (p = preview()) => service.commit(actor,req,p.planMac,p.cut);
    return {dir,file,secret,db,sql,records,correction,ids,req,mapping,keys,hooks,clock,service,preview,commit,cleanup};
  } catch (e) { cleanup(); throw e; }
}
