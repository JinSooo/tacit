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
import cutExamples from "../../schema/fixtures/segment-delete.json";
import { absolute } from "../src/segment-cut-marks.ts";
import type { CutRequest } from "../src/segment-cut-plan.ts";
import { startServer } from "../src/server.ts";
import { createBackup } from "../src/backup.ts";
import { segmentCutKeys } from "../src/segment-cut-keys.ts";
import { restoreSegmentSnapshot, segmentLedgerHead } from "../src/segment-delete-sync-backup.ts";
import { fixture } from "./helpers.ts";
import { actor as mac, at, saveDay } from "./segment-delete-fixture.ts";

const phone = "android-abcdefgh", remote = "mac-bcdefghi", windows = "win-abcdefgh";
const windowsViewer = "win-bcdefghi";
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

async function serverLab(extra?: string, ownWindows = extra === windows) {
  const dir = mkdtempSync(join(tmpdir(),"cut-register-"));
  const dataDir = join(dir,"data"), master = join(dir,"master");
  mkdirSync(dataDir);
  if (ownWindows) writeFileSync(join(dataDir,"windows-device.json"),JSON.stringify({device:windows}),{mode:0o600});
  writeFileSync(master,randomBytes(32),{mode:0o600});
  const token = random(), secret = random(), deviceKey = random();
  writeFileSync(join(dataDir,"token"),token,{mode:0o600});
  const env = { RA_HUB_MODE:"mac", RA_DATA_DIR:dataDir, RA_SECRET_BACKEND:"sealed-file", RA_MASTER_KEY_FILE:master };
  const store = openSecretStore({env});
  const identity = await identityFromRaw(deviceKey);
  const file = join(dataDir,"history.db");
  let db = new HubDB(file,secret);
  db.db.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run(identity.hubID);
  const devices = new Map<string,CryptoKeyPair>();
  const paired = [mac,phone,remote,...(extra ? [extra] : []),...(ownWindows || extra === windows ? [windowsViewer] : [])];
  for (const id of paired) {
    const d = await identityFromRaw(random());
    devices.set(id,d.keys);
    const platform = id.startsWith("win-") ? "windows" : id.split("-")[0];
    const role = id === phone ? "collect" : id === remote || id === windowsViewer ? "view" : "admin";
    db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,"fixture",platform,d.publicKey,at(0),at(0),role,Number(id === mac));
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
  const localIngest = async (record:RecordV1) => {
    const response = await fetch(new URL("/v1/ingest",server.url),{method:"POST",
      headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:JSON.stringify({device:record.device,records:[record]})});
    return await response.json();
  };
  return { get db(){return db;}, store, notified, local, client, ingest, localIngest,
    saveCutBackup() { createBackup(dataDir,join(dir,"backup"),secret); },
    restoreCutBackup() {
      const keys = segmentCutKeys(db,dataDir,env).keys;
      const latest = () => segmentLedgerHead(db,keys);
      const target = join(dir,"restored.db");
      expect(restoreSegmentSnapshot({kind:"full",path:join(dir,"backup")},target,secret,{live:db,keys,latest})).toBe(1);
      return new HubDB(target,secret,{fileMustExist:true});
    },
    async restart() { await server.stop(true); db.close(); db = new HubDB(file,secret,{fileMustExist:true}); server = start(); },
    async cleanup() { await server.stop(true); db.close(); rmSync(dir,{recursive:true,force:true}); } };
}

test("SegmentDeleteHub local and server modes enable cuts in the default directory and its alias",() => {
  const home = mkdtempSync(join(tmpdir(),"cut-default-"));
  try {
    // os.homedir() is cached. A fresh process uses a disposable default directory.
    const child = Bun.spawnSync([process.execPath,"-e",`
      import {mkdirSync,symlinkSync} from "node:fs";
      import {isAbsolute,join,relative} from "node:path";
      import {dataDirOf} from "./hub/src/hub-json.ts";
      import {HubDB} from "./hub/src/db.ts";
      import {startServer} from "./hub/src/server.ts";
      const normal=dataDirOf();
      const child=relative(process.env.HOME,normal);
      if (!child || isAbsolute(child) || child.startsWith("..")) throw Error("unsafe home");
      mkdirSync(normal,{recursive:true});
      const alias=join(process.env.HOME,"alias");
      symlinkSync(normal,alias,process.platform==="win32"?"junction":"dir");
      for(const [dataDir,mode] of [[normal,"mac"],[alias,"server"]]){
        const db=new HubDB(join(dataDir,"history.db"),process.env.TEST_SUFFIX);
        const token=crypto.randomUUID();
        const server=startServer({db,token,mode,port:0,localStatusPort:0,lanPort:0,settings:{dataDir},
          deviceDeps:{keys:{read:()=>null,write:()=>{}},relayKeys:{read:()=>null,write:()=>{},remove:()=>{}}}});
        for(const op of ["register","preview"]){
          const res=await fetch(new URL("/v1/audio/cut/"+op,server.url),{method:"POST",headers:{authorization:"Bearer "+token},body:"{}"});
          if(res.status!==400) throw Error(op+" "+res.status);
        }
        if(!db.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_prepare'").get()) throw Error("missing registration");
        await server.stop(true);db.close();
      }
    `],{cwd:join(import.meta.dir,"../.."),env:{HOME:home,CFFIXED_USER_HOME:home,LOCALAPPDATA:home,PATH:process.env.PATH,
      RA_SECRET_BACKEND:"sealed-file",TEST_SUFFIX:random()}});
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
    expect(conversationDetail(l.db,a.root).records.some(row => "segment_cut" in row)).toBe(false);
    expect(await local(a)).toEqual({status:200,body:{registered:true}});
    const detail = await l.client(mac).send("conversations.detail",{record_id:a.root});
    expect(detail.status).toBe(200);
    const records = conversationDetail(l.db,a.root).records;
    expect(detail.body).toMatchObject({records});
    expect(records.filter(row => row.segment_cut).map(row => row.id)).toEqual([a.root]);
    expect(records.find(row => row.id === copied.id)).not.toHaveProperty("segment_cut");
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

test("Windows registration accepts the Rust sample clocks through both authenticated paths", async () => {
  const {body,transcript} = cutExamples.windowsRegistration;
  for (const local of [true,false]) {
    const lab = await serverLab(windows);
    try {
      const record = fixture({
        id:body.root, device:windows, source:"windows.audio", source_ref:body.origin,
        kind:"span", t_start:"2027-01-15T08:00:00Z", t_end:"2027-01-15T08:00:03Z",
        capture:{method:"asr"}, body:transcript,
      });
      if (local) {
        expect(await lab.localIngest(record)).toMatchObject({accepted:1});
      } else {
        await lab.ingest(record);
        expect((await lab.local("register",body)).status).toBe(403);
        expect((await lab.client(mac).send("audio.cut.register",body)).status).toBe(403);
      }
      const register = (payload:object) => local ? lab.local("register",payload) : lab.client(windows).send("audio.cut.register",payload);
      // The line cannot be covered by a single track while the other line overlaps it.
      const missing = { ...body, tracks:[body.tracks[1]] };
      expect((await register(missing)).body).toMatchObject({error:"needs_review"});
      expect((await register({ ...body, span:[0,body.span[1] + 1] })).body).toMatchObject({error:"changed"});
      expect((await register(body)).body).toEqual({registered:true});
      expect((await register(body)).body).toEqual({registered:true});
    } finally { await lab.cleanup(); }
  }
});

for (const local of [true,false]) test(`Windows recorder cut protocol over the ${local ? "local token" : "paired envelope"}`, async () => {
  // The local recorder has no paired device row of its own.
  const lab = await serverLab(local ? undefined : windows,local);
  try {
    const origin = ulid();
    const template = recording(windows);
    const record = {...template,source:"windows.audio",source_ref:origin,body:template.body+"\n[10:00:05] 对方：把壶收好。"};
    if (local) expect(await lab.localIngest(record)).toMatchObject({accepted:1});
    else await lab.ingest(record);
    const map = registration(record.id,origin);
    map.lines[2]!.span = [4_000_000,5_000_000];
    map.lines.push({line:4,span:[5_000_000,6_000_000]});
    const send = (op:string,payload:object) => local ? lab.local(op,payload) : lab.client(windows).send("audio.cut."+op,payload);
    expect((await send("register",map)).body).toEqual({registered:true});
    if (local) lab.saveCutBackup();
    const r = request(lab.db,record.id);
    const p = await send("preview",{v:1,request:r});
    expect(p.body).toMatchObject({state:"preview",ready:false,cut:[2_000_000,4_000_000]});
    const commit = () => send("commit",{v:1,request:r,planMac:p.body.planMac,cut:p.body.cut});
    expect((await commit()).body).toMatchObject({error:"not_prepared"});

    expect((await lab.local("pull",{...recorder,after:0,target:mac})).status).toBe(403);
    // The PC hosting the backend is also its local admin device: it reads its own viewer queue, never another device's.
    expect((await lab.local("pull",{...recorder,after:0,role:"viewer"})).status).toBe(local ? 200 : 403);
    expect((await lab.local("pull",{...recorder,after:0,role:"viewer",target:windowsViewer})).status).toBe(403);
    if (!local) expect((await lab.local("pull",{...recorder,after:0})).status).toBe(403);
    expect((await lab.client(mac).send("audio.cut.pull",{...recorder,after:0})).body).not.toHaveProperty("decision");
    expect((await send("pull",{...recorder,after:0})).body).toMatchObject({
      decision:{op:r.op,state:"preview",prepare:[{root:record.id,owner:windows,generation:0,manifest:map.manifest}]},
    });
    const proof = random();
    const prepared = {...recorder,phase:"prepared",op:r.op,ticket:p.body.planMac,
      proofs:[{root:record.id,generation:0,manifest:map.manifest,proof}]};
    expect((await lab.client(mac).send("audio.cut.progress",prepared)).status).toBe(403);
    expect((await send("progress",prepared)).body).toEqual({op:r.op,phase:"prepared"});
    expect((await commit()).body).toMatchObject({state:"committed",deleted_count:1});

    const reply = await send("pull",{...recorder,after:0,pending:r.op});
    expect(reply.body).toMatchObject({head:1,entry:{op:r.op,target:windows,role:"recorder",seq:1,phase:"pending",
      roots:[{root:record.id,origin:map.origin,proof,versions:[record.id]}]}});
    const page = reply.body.entry as {receipt:string; roots:{fragments:{new_ref:string;new_id:string}[]}[]};
    const next = (phase:string) => send("progress",{...recorder,op:r.op,seq:1,receipt:page.receipt,phase});
    expect((await next("cleaned")).body).toMatchObject({error:"invalid_phase"});
    for (const phase of ["blocked","switched","cleaned"]) expect((await next(phase)).body).toMatchObject({phase});
    expect((await send("pull",{...recorder,after:1})).body).toMatchObject({head:1,entry:null});

    const viewing = lab.client(windowsViewer);
    const viewer = await viewing.send("audio.cut.pull",{...recorder,role:"viewer",after:0});
    expect(viewer.body).toMatchObject({head:1,entry:{role:"viewer",target:windowsViewer,reset:true}});
    expect(viewer.body.entry).not.toHaveProperty("roots");
    const reset = viewer.body.entry as {receipt:string};
    for (const phase of ["blocked","switched","cleaned"]) {
      const progress = await viewing.send("audio.cut.progress",{
        ...recorder,role:"viewer",op:r.op,seq:1,receipt:reset.receipt,phase,
      });
      expect(progress.body).toMatchObject({phase});
    }
    expect(lab.db.stored(record.id)).toBeNull();
    const replay = {...record,id:ulid(),source_ref:ulid()};
    const ingest = local ? await lab.localIngest(replay) : (await lab.client(windows).send("ingest",{records:[replay]})).body;
    expect(ingest).toMatchObject({accepted:0});
    expect(lab.db.stored(replay.id)).toBeNull();

    const [part,other] = page.roots[0]!.fragments;
    expect(part!.new_ref).toStartWith("cut-");
    expect(conversationDetail(lab.db,part!.new_id).records.find(row => row.id === part!.new_id)?.segment_cut).toBeTruthy();
    if (local) {
      const restored = lab.restoreCutBackup();
      try {
        expect(restored.stored(record.id)).toBeNull();
        for (const fragment of [part!,other!]) {
          expect(restored.stored(fragment.new_id)?.body).toBe(lab.db.stored(fragment.new_id)?.body);
          expect(conversationDetail(restored,fragment.new_id).records.find(row => row.id === fragment.new_id)?.segment_cut).toBeTruthy();
        }
      } finally { restored.close(); }
    }
    const right = {root:other!.new_id,revision:other!.new_id,line:1};
    const second = {...request(lab.db,part!.new_id,other!.new_id),first:right,last:right};
    expect((await send("preview",{v:1,request:second})).body).toMatchObject({
      state:"preview",cut:[5_000_000,6_000_000],targets:[{root:other!.new_id,generation:1}],
    });
    expect((await send("cancel",{v:1,op:second.op})).status).toBe(200);
    expect(lab.db.delete(part!.new_id)).toBe(true);
    expect(lab.db.stored(other!.new_id)).not.toBeNull();
    const cleanup = (await lab.client(local ? mac : windows).send("audio.sync",{})).body;
    if (!local) expect(cleanup).toMatchObject({delete_conversations:[part!.new_ref]});
  } finally { await lab.cleanup(); }
});
