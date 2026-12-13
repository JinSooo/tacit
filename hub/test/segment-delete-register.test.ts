import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { conversationDetail } from "../src/conversations.ts";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { timelineRecord } from "../src/timeline.ts";
import { DeviceClient } from "../src/devices/client.ts";
import { identityFromRaw } from "../src/devices/envelope.ts";
import { localDateString } from "../src/local-date.ts";
import { openSecretStore } from "../src/secrets/index.ts";
import { absolute } from "../src/segment-cut-marks.ts";
import type { CutRequest } from "../src/segment-cut-plan.ts";
import { startServer } from "../src/server.ts";
import { fixture } from "./helpers.ts";
import { actor as mac, at, saveDay } from "./segment-delete-fixture.ts";

const phone = "android-abcdefgh", remote = "mac-bcdefghi";
const random = () => randomBytes(32).toString("hex");
const capability = "audio_cut_v1";
const recorder = { v:1, capability, role:"recorder" };
const recording = (device: string) => fixture({
  device, source:device === phone ? "android.audio" : "mac.audio", source_ref:ulid(),
  kind:"span", t_start:at(0), t_end:at(6_000_000), capture:{method:"asr"},
  body:"[10:00:00] 我：先把花盆搬进来。\n\n[10:00:02] 对方：留两盆紫罗兰。\n[10:00:04] 我：最后再浇水。",
});
function registration(root: string, origin = ulid()) {
  return {
    v:1, capability, root, origin, generation:0, manifest:random(), start:String(absolute(at(0))),
    span:[0,6_000_000], lines:[{line:0,span:[0,2_000_000]},{line:2,span:[2_000_000,4_000_000]},{line:3,span:[4_000_000,6_000_000]}],
    tracks:[{id:"block-a",anchors:[[0,0],[3_000_000,48_000]]},{id:"block-b",anchors:[[3_000_000,0],[6_000_000,48_000]]}],
  };
}
function request(db:HubDB, root:string, ...others:string[]):CutRequest {
  const point = { root, revision:root, line:2 };
  const r:CutRequest = { op:ulid(), date:localDateString(Date.parse(at(0))), segment:"s1", scope:"shared",
    start:at(0), members:[root,...others], first:point, last:point };
  saveDay(db,r);
  return r;
}

async function serverLab(enabled = true) {
  const dir = mkdtempSync(join(tmpdir(),"cut-register-"));
  const dataDir = join(dir,"data"), master = join(dir,"master");
  mkdirSync(dataDir);
  writeFileSync(master,randomBytes(32),{mode:0o600});
  const token = random(), secret = random(), deviceKey = random();
  writeFileSync(join(dataDir,"token"),token,{mode:0o600});
  const env = { RA_HUB_MODE:"mac", RA_DATA_DIR:dataDir, RA_SECRET_BACKEND:"sealed-file", RA_MASTER_KEY_FILE:master,
    TACIT_SEGMENT_DELETE_PREVIEW:enabled ? "1" : "0" };
  const store = openSecretStore({env});
  const identity = await identityFromRaw(deviceKey);
  const file = join(dataDir,"history.db");
  let db = new HubDB(file,secret);
  db.db.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run(identity.hubID);
  const devices = new Map<string,CryptoKeyPair>();
  for (const id of [mac,phone,remote]) {
    const d = await identityFromRaw(random());
    devices.set(id,d.keys);
    db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,"fixture",id.split("-")[0],d.publicKey,at(0),at(0),id === phone ? "collect" : id === remote ? "view" : "admin",Number(id === mac));
  }
  const notified: [number,boolean][] = [];
  const start = () => startServer({ db, env, token, port:0, lanPort:0, settings:{dataDir},
    deviceDeps:{ name:"fixture", keys:{read:()=>deviceKey,write:()=>{throw Error("unexpected write");}},
      relayKeys:{read:()=>null,write:()=>{},remove:()=>{}}, onCommitted:seq => notified.push([seq,db.db.inTransaction]) } });
  let server = start();
  function client(id:string) {
    const client = new DeviceClient(identity.keys.publicKey,devices.get(id)!,server.url.origin);
    client.device = id;
    return client;
  }
  async function ingest(record:RecordV1) {
    const reply = await client(record.device).send("ingest",{records:[record]});
    expect(reply.body).toMatchObject({accepted:1});
    return record.id;
  }
  async function local(op:string, body:object) {
    const response = await fetch(new URL("/v1/audio/cut/"+op,server.url),{method:"POST",
      headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
    return {status:response.status, body:await response.json() as Record<string,unknown>};
  }
  return { get db(){return db;}, store, notified, local, client, ingest,
    async restart() { await server.stop(true); db.close(); db = new HubDB(file,secret,{fileMustExist:true}); server = start(); },
    async cleanup() { await server.stop(true); db.close(); rmSync(dir,{recursive:true,force:true}); } };
}

test("SegmentDeleteHub disabled service treats register and preview as unknown on both transports",async () => {
  const l = await serverLab(false);
  try {
    const device = l.client(mac);
    for (const op of ["register","preview"]) {
      expect(await device.send("audio.cut."+op,{})).toEqual(await device.send("audio.cut.unknown",{}));
      expect(await l.local(op,{})).toEqual(await l.local("unknown",{}));
    }
    expect(l.db.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_tracks'").get()).toBeUndefined();
    expect(l.store.has("cut-plan")).toBe(false);
  } finally { await l.cleanup(); }
});

test("SegmentDeleteHub default production directory and symlink stay disabled even with preview=1",() => {
  const home = mkdtempSync(join(tmpdir(),"cut-default-"));
  try {
    // os.homedir() is cached. A fresh process uses a disposable default directory.
    const child = Bun.spawnSync([process.execPath,"-e",`
      import {mkdirSync,symlinkSync} from "node:fs";
      import {join} from "node:path";
      import {dataDirOf} from "./hub/src/hub-json.ts";
      import {HubDB} from "./hub/src/db.ts";
      import {startServer} from "./hub/src/server.ts";
      const normal=dataDirOf();
      if (!normal.startsWith(process.env.HOME+"/")) throw Error("unsafe home");
      mkdirSync(normal,{recursive:true});
      const alias=join(process.env.HOME,"alias");
      symlinkSync(normal,alias);
      for(const dataDir of [normal,alias]){
        const db=new HubDB(join(dataDir,"history.db"),process.env.TEST_SUFFIX);
        const token=crypto.randomUUID();
        const server=startServer({db,token,mode:"mac",port:0,lanPort:0,settings:{dataDir},
          deviceDeps:{keys:{read:()=>null,write:()=>{}},relayKeys:{read:()=>null,write:()=>{},remove:()=>{}}}});
        for(const op of ["register","preview"]){
          const res=await fetch(new URL("/v1/audio/cut/"+op,server.url),{method:"POST",headers:{authorization:"Bearer "+token},body:"{}"});
          if(res.status!==404) throw Error(op+" "+res.status);
        }
        if(db.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_prepare'").get()) throw Error("unexpected registration");
        await server.stop(true);db.close();
      }
    `],{cwd:join(import.meta.dir,"../.."),env:{HOME:home,CFFIXED_USER_HOME:home,PATH:process.env.PATH,
      RA_SECRET_BACKEND:"sealed-file",TEST_SUFFIX:random(),TACIT_SEGMENT_DELETE_PREVIEW:"1"}});
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test("SegmentDeleteHub registration binds the authenticated recorder, local capture receipt and exact LF mapping",async () => {
  const l = await serverLab();
  try {
    const a = registration(await l.ingest(recording(mac)));
    const b = registration(await l.ingest(recording(phone)));
    const c = registration(await l.ingest(recording(remote)));
    const local = (body:object) => l.local("register",body);
    const service = l.client(phone);
    const send = (body:object) => service.send("audio.cut.register",body);
    expect((await local(b)).status).toBe(403);
    expect((await local(c)).status).toBe(403);
    const copied = recording(mac);
    l.db.ingest([copied]);
    expect((await local(registration(copied.id))).status).toBe(403);
    expect((await send(a)).status).toBe(403);
    expect((await send({...b,owner:phone})).status).toBe(400);
    expect((await send({...b,lines:b.lines.slice(1)})).status).toBe(409);
    expect((await send({...b,lines:[b.lines[0],{...b.lines[1],line:1},b.lines[2]]})).status).toBe(409);
    expect((await send({...b,lines:[b.lines[0],{line:2,span:[1,3_000_000]},b.lines[2]]})).status).toBe(409);
    expect((await send({...b,tracks:[{id:"mic",anchors:[[0,0],[3,0]]}]})).status).toBe(400);
    expect((await send({...b,tracks:b.tracks.slice(0,1)})).status).toBe(409);
    expect((await send({...b,manifest:"local/file"})).status).toBe(400);
    expect((await send({...b,start:"0"})).status).toBe(409);
    expect(l.db.db.prepare("SELECT count(*) FROM cut_origins").pluck().get()).toBe(0);
    expect(await local(a)).toEqual({status:200,body:{registered:true}});
    expect(await send(b)).toEqual({status:200,body:{registered:true}});
    expect((await send({...b,lines:b.lines.map(({line,span})=>({span,line}))})).status).toBe(200);
    expect((await send({...b,manifest:random()})).body).toMatchObject({error:"changed"});
    expect((await send({...b,origin:ulid()})).body).toMatchObject({error:"changed"});
    expect(l.db.db.prepare("SELECT count(*) FROM cut_tracks").pluck().get()).toBe(2);
    expect(l.db.delete(b.root)).toBe(true);
    expect((await send(b)).status).toBe(404);
    expect(l.db.db.prepare("SELECT count(*) FROM cut_tracks").pluck().get()).toBe(1);
    expect(l.store.has("cut-plan")).toBe(false);
    expect(l.store.has("cut-fingerprint-1")).toBe(false);
  } finally { await l.cleanup(); }
});

for (const zone of ["Z", "+08:00", "-08:00"]) test(`SegmentDeleteHub Mac fractional final block registers and commits on an unsummarized draft (${zone})`, async () => {
  const l = await serverLab();
  try {
    const t_start = "2025-01-15T10:00:00"+zone, t_end = "2025-01-15T10:00:06"+zone;
    const root = await l.ingest({...recording(mac), t_start, t_end});
    const {date,segment_id} = timelineRecord(l.db,root)!;
    expect(segment_id).toBeNull();
    const draft = new DistillStore(l.db).dayView(date,{historicalDrafts:true})!.drafts[0];
    expect(draft.record_ids).toEqual([root]);
    const a = registration(root);
    a.start = String(absolute(t_start));
    a.span[1] = a.lines[2].span[1] = 6_125_001;
    a.tracks = a.lines.map(({span:[from,to]},i) => ({
      id:"mic-"+i, anchors:[[from,0],[to,Math.round((to-from)*0.016)]],
    }));
    // A longer interval needs a matching clock and must stay inside the truncated second.
    expect((await l.local("register",{...a,span:[0,6_125_002]})).status).toBe(409);
    expect((await l.local("register",{...a,span:[0,7_000_001],
      tracks:[{id:"mic",anchors:[[0,0],[7_000_001,112_000]]}]})).status).toBe(409);
    expect(await l.local("register",a)).toEqual({status:200,body:{registered:true}});
    const point = {root,revision:root,line:2};
    const request: CutRequest = {op:ulid(),scope:"shared",date,segment:draft.id,start:draft.t_start,
      members:draft.record_ids,first:point,last:point};
    const p = await l.local("preview",{v:1,request});
    expect(p.body).toMatchObject({state:"preview",cut:[2_000_000,4_000_000],deleted_count:1});
    expect((await l.client(mac).send("audio.cut.progress",{...recorder,phase:"prepared",op:request.op,
      ticket:p.body.planMac,proofs:[{root,generation:0,manifest:a.manifest,proof:random()}]})).status).toBe(200);
    const result = await l.local("commit",{v:1,request,planMac:p.body.planMac,cut:p.body.cut});
    expect(result.body).toMatchObject({state:"committed",deleted_count:1});
    expect(l.db.stored(root)).toBeNull();
    const original = recording(mac).body.split("\n");
    const kept = l.db.db.prepare<[],{id:string;body:string;t_start:string;t_end:string}>(
      "SELECT id,body,t_start,t_end FROM records ORDER BY t_start").all();
    const ids = kept.map(row => row.id);
    const day = new DistillStore(l.db).dayView(date,{historicalDrafts:true})!;
    expect(day?.drafts?.flatMap((item: {record_ids:string[]}) => item.record_ids).sort()).toEqual([...ids].sort());
    expect(day.detail?.omitted_record_ids ?? []).toEqual([]);
    const detail = conversationDetail(l.db, ids[0]!);
    expect(Date.parse(detail.turns[0]!.at)).toBe(Date.parse(t_start));
    expect(detail.record_ids).toEqual(ids);
    expect(kept.map(({id,...record}) => record)).toEqual([
      {body:original[0],t_start:"2025-01-15T10:00:00.000000"+zone,t_end:"2025-01-15T10:00:02.000000"+zone},
      {body:original[3],t_start:"2025-01-15T10:00:04.000000"+zone,t_end:"2025-01-15T10:00:06.125001"+zone}]);
  } finally { await l.cleanup(); }
});

test("SegmentDeleteHub local Mac envelope registers three VAD blocks separated by silence",async () => {
  const l = await serverLab();
  try {
    const d = l.client(mac);
    const a = registration(await l.ingest(recording(mac)));
    expect(l.db.stored(a.root)?.device).toBe(mac);
    const parts = [[0,1_000_000],[2_000_000,3_000_000],[4_000_000,5_000_000]];
    a.tracks = parts.map(([from,to],i) => ({id:"mic-"+i,anchors:[[from,0],[to,16_000]]}));
    a.lines = a.lines.map(({line},i) => ({line,span:parts[i]}));
    const register = (body:object) => d.send("audio.cut.register",body);
    for (const span of [[1_000_000,2_000_000],[500_000,2_500_000]]) {
      const lines = a.lines.map(row => row.line === 2 ? {...row,span} : row);
      expect((await register({...a,lines})).body).toMatchObject({error:"needs_review"});
    }
    expect(await register(a)).toMatchObject({status:200,body:{registered:true}});
    expect(l.db.db.prepare("SELECT owner FROM cut_roots WHERE root=?").pluck().get(a.root)).toBe(mac);
    expect((await l.local("register",a)).status).toBe(200);
    const r = request(l.db,a.root);
    const p = await d.send("audio.cut.preview",{v:1,request:r});
    expect(p.body).toMatchObject({cut:parts[1],targets:[{owner:mac,samples:[{id:"mic-1",range:[0,16_000]}]}]});
    expect(p.body.devices).toEqual({[mac]:"fixture",[remote]:"fixture"});
    expect((await d.send("audio.cut.progress",{...recorder,phase:"prepared",op:r.op,ticket:p.body.planMac,
      proofs:[{root:a.root,generation:0,manifest:a.manifest,proof:random()}]})).status).toBe(200);
    const result = await d.send("audio.cut.commit",{v:1,request:r,planMac:p.body.planMac,cut:p.body.cut});
    expect(result.body).toMatchObject({state:"committed",devices:p.body.devices});
    expect((await d.send("audio.cut.status",{v:1,op:r.op})).body.devices).toEqual(p.body.devices);
    expect(l.db.stored(a.root)).toBeNull();
    const original = recording(mac).body.split("\n");
    expect(l.db.db.prepare("SELECT body FROM records ORDER BY t_start").pluck().all()).toEqual([original[0],original[3]]);
  } finally { await l.cleanup(); }
});

test("SegmentDeleteHub simultaneous lines require concurrent clocks and expand together",async () => {
  const l = await serverLab();
  try {
    const a = registration(await l.ingest(recording(mac)));
    a.lines[0].span = [0,3_000_000];
    a.tracks = [{id:"mic",anchors:[[0,0],[6_000_000,96_000]]}];
    const register = () => l.client(mac).send("audio.cut.register",a);
    expect((await register()).body).toMatchObject({error:"needs_review"});
    a.tracks.push({id:"sys",anchors:[[2_000_000,0],[4_000_000,32_000]]});
    a.lines[0].span = [2_500_000,3_000_000];
    expect((await register()).body).toMatchObject({error:"changed"});
    a.lines[0].span = [0,3_000_000];
    expect((await register()).status).toBe(200);
    const r = request(l.db,a.root);
    const p = await l.local("preview",{v:1,request:r});
    expect(p.body).toMatchObject({cut:[0,4_000_000],targets:[{removed:a.lines.slice(0,2),
      samples:[{id:"mic",range:[0,64_000]},{id:"sys",range:[0,32_000]}]}]});
  } finally { await l.cleanup(); }
});

test("SegmentDeleteSync registered segment survives restart, cuts across blocks and never delivers to unverified recorders",async () => {
  const l = await serverLab();
  try {
    const a = registration(await l.ingest(recording(mac)));
    const b = registration(await l.ingest(recording(phone)),a.origin);
    const other = registration(await l.ingest(recording(mac)));
    const r = request(l.db,a.root,b.root,other.root);
    const preview = () => l.local("preview",{v:1,request:r});
    expect((await preview()).body).toMatchObject({error:"needs_review"});
    expect((await l.client(phone).send("audio.cut.register",b)).status).toBe(200);
    expect((await l.local("register",a)).status).toBe(200);
    expect((await l.local("register",other)).status).toBe(200);
    l.db.db.prepare("UPDATE devices SET name=? WHERE id=?").run("书房电脑",mac);
    l.db.db.prepare("UPDATE devices SET name=? WHERE id=?").run("随身手机",phone);
    const p = await preview();
    expect(p.body.devices).toEqual({[mac]:"书房电脑",[remote]:"fixture",[phone]:"随身手机"});
    expect((await l.local("status",{v:1,op:r.op})).body.devices).toEqual({});
    expect(p.body).toMatchObject({state:"preview",ready:false,cut:[2_000_000,4_000_000],deleted_count:1});
    expect(p.body.copies).toEqual([{target:remote,role:"viewer"},{target:phone,role:"unverified"}]);
    expect(p.body.targets).toMatchObject([{owner:mac,root:a.root,revision:a.root,samples:[
      {id:"block-a",range:[32_000,48_000]},{id:"block-b",range:[0,16_000]}]}]);
    expect(l.store.has("cut-plan")).toBe(true);
    expect(l.store.has("cut-fingerprint-1")).toBe(false);
    await l.restart();
    expect((await preview()).body.planMac).toBe(p.body.planMac);
    const payload = {v:1,request:r,planMac:p.body.planMac,cut:p.body.cut};
    expect((await l.local("commit",payload)).body).toMatchObject({error:"not_prepared"});
    const device = l.client(mac);
    const pull = await device.send("audio.cut.pull",{...recorder,after:0});
    expect(pull.body.decision).toMatchObject({op:r.op,prepare:[{root:a.root,ticket:p.body.planMac}]});
    expect((await device.send("audio.cut.progress",{...recorder,phase:"prepared",op:r.op,ticket:p.body.planMac,
      proofs:[{root:a.root,generation:0,manifest:a.manifest,proof:random()}]})).status).toBe(200);
    l.db.db.prepare("UPDATE devices SET name=? WHERE id=?").run("办公电脑",mac);
    const result = await l.local("commit",payload);
    expect(result.body.devices).toEqual({[mac]:"办公电脑",[remote]:"fixture"});
    expect((await l.local("status",{v:1,op:r.op})).body.devices).toEqual(result.body.devices);
    expect(result.body).toMatchObject({state:"committed",seq:1,deleted_count:1});
    expect(l.notified).toEqual([[1,false]]);
    // The commit itself records the watermark that the backup mirror must catch up to.
    expect(l.db.db.prepare("SELECT v FROM distill_state WHERE k='cut_mirror_pending'").pluck().get()).toBe("1");
    expect(l.db.stored(a.root)).toBeNull();
    expect(l.db.stored(b.root)?.body).toBe(recording(phone).body);
    expect(l.db.stored(other.root)?.body).toBe(recording(mac).body);
    expect(l.db.db.prepare("SELECT body FROM records WHERE source_ref GLOB 'cut-*' ORDER BY t_start").pluck().all())
      .toEqual([recording(mac).body.split("\n")[0],recording(mac).body.split("\n")[3]]);
    expect(l.db.db.prepare("SELECT target,role FROM cut_delivery ORDER BY target").all())
      .toEqual([{target:mac,role:"recorder"},{target:remote,role:"viewer"}]);
    expect((await l.local("register",a)).body).toMatchObject({error:"stale_generation"});
    expect(l.store.has("cut-fingerprint-1")).toBe(true);
    await l.restart();
    expect(await l.local("commit",payload)).toEqual(result);
    expect(l.notified).toEqual([[1,false]]);
    expect(l.db.ingest([recording(mac)]).rejected[0].errors).toEqual(["reject_replay"]);
  } finally { await l.cleanup(); }
});

test("SegmentDeleteHub only links registered siblings with the same recorder and origin, using current revisions",async () => {
  const l = await serverLab();
  try {
    const a = registration(await l.ingest(recording(mac)));
    const b = registration(await l.ingest(recording(mac)),a.origin);
    for (const item of [a,b]) expect((await l.local("register",item)).status).toBe(200);
    const row = l.db.stored(b.root)!;
    const corrected = fixture({source:"manual.correction",corrects:b.root,t_start:at(7_000_000),
      body:row.body.replace("紫罗兰","风信子"),context:{extra:{conversation_line_correction:{
        line_index:2, original_text:"留两盆紫罗兰。", expected_revision_id:b.root,
      }}}});
    expect(l.db.ingest([corrected]).accepted).toBe(1);
    expect((await l.local("register",b)).body).toMatchObject({error:"changed"});
    const r = request(l.db,a.root,b.root);
    const result = await l.local("preview",{v:1,request:r});
    expect(result.body.targets).toMatchObject([
      {root:a.root,revision:a.root},{root:b.root,revision:corrected.id},
    ].sort((x,y)=>x.root<y.root ? -1 : 1));
    expect(result.body.deleted_count).toBe(3);
  } finally { await l.cleanup(); }
});

test("SegmentDeleteHub Android own requires the whole registered recording and refuses a mixed shared segment",async () => {
  const l = await serverLab();
  try {
    const a = registration(await l.ingest(recording(phone)));
    const b = registration(await l.ingest(recording(phone)),a.origin);
    const d = l.client(phone);
    for (const item of [a,b]) expect((await d.send("audio.cut.register",item)).status).toBe(200);
    const r = {...request(l.db,a.root,b.root),scope:"own",segment:a.origin};
    const preview = (members:string[]) => d.send("audio.cut.preview",{v:1,request:{...r,members,op:ulid()}});
    expect((await preview([a.root])).status).toBe(403);
    const p = await preview(r.members);
    expect(p.status).toBe(200);
    expect((await d.send("audio.cut.cancel",{v:1,op:p.body.op})).status).toBe(200);
    request(l.db,a.root,b.root,await l.ingest(recording(mac)));
    expect((await preview(r.members)).status).toBe(403);
  } finally { await l.cleanup(); }
});
