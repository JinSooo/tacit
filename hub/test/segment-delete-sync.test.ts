import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { userInfo } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import fixture from "../../schema/fixtures/segment-delete.json";
import { SegmentDeleteSync } from "../src/devices/segment-delete-sync.ts";
import { identityFromRaw, suite, utf8 } from "../src/devices/envelope.ts";
import { decodePairing, DeviceClient, type ResponseEnvelope } from "../src/devices/client.ts";
import type { RelayConfig } from "../src/devices/relay-store.ts";
import { startRelay } from "../../relay/src/bun.ts";
import { auditSecurity } from "../src/security-audit.ts";
import { actor, lab, saveDay } from "./segment-delete-fixture.ts";

const mac = actor, phone = "android-abcdefgh", admin = "mac-bcdefghi", viewer = "mac-cdefghij", ai = "agent-abcdefgh";
const roles:Record<string,string> = {[mac]:"admin",[phone]:"collect",[admin]:"admin",[viewer]:"view",[ai]:"agent"};
const random = () => randomBytes(32).toString("hex");
const recorder = {v:1,role:"recorder",capability:"audio_cut_v1"};
const viewing = {...recorder,role:"viewer"};
type Lab = ReturnType<typeof lab>;

function register(l:Pick<Lab,"sql">,device:string,pk:Buffer,role=roles[device]) {
  const now = new Date().toISOString();
  l.sql.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,?,?,?,?,?)")
    .run(device,"isolated",device.split("-")[0],pk,now,now,role);
}
function setup() {
  const l = lab({public:true});
  l.mapping.copies = [{target:viewer,role:"viewer"}];
  for (const d of Object.keys(roles)) register(l,d,randomBytes(32));
  const service = new SegmentDeleteSync(l.db,{...l.hooks,scene:()=>l.mapping},l.hooks.now);
  const call = (device:string,op:string,b:object,relay=false) => service.execute(device,"audio.cut."+op,{v:1,...b},relay);
  const request = l.req;
  const preview = () => {
    const result = call(mac,"preview",{request});
    expect(result.status).toBe(200);
    return result.body as ReturnType<typeof l.preview>;
  };
  const prepare = (p:ReturnType<typeof l.preview>) => {
    for (const t of p.targets) expect(call(t.owner,"progress",{...recorder,op:p.op,phase:"prepared",ticket:p.planMac,
      proofs:[{...t,proof:random()}]}).status).toBe(200);
  };
  const commit = (p:ReturnType<typeof l.preview>) => call(mac,"commit",{request,cut:p.cut,planMac:p.planMac});
  return {...l,call,request,preview,prepare,commit};
}

test.each(fixture.quota)("SegmentDeleteSync S02 shared quota %j",row => {
  const l = setup();
  try {
    // The Mac owns the root; the second manager pays for both the root and its correction.
    l.mapping.linked = l.mapping.linked.slice(0,1);
    const caller = row.crossIncludingCorrections ? admin : mac;
    const {now} = l.clock;
    auditSecurity(l.sql,"remote.delete",{actor:mac,now:now-120000,code:String(row.day-row.minute)});
    auditSecurity(l.sql,"remote.delete",{actor:admin,now,code:String(row.minute)});
    const result = l.call(caller,"preview",{request:l.req});
    expect(result.status).toBe(200);
    const p = result.body as ReturnType<typeof l.preview>;
    l.prepare(p);
    const body = {request:l.req,planMac:p.planMac,cut:p.cut};
    expect(l.call(caller,"commit",body).status).toBe(row.status);
    expect(l.call(caller,"commit",body).status).toBe(row.status);
    expect(!!l.db.stored(l.ids.m)).toBe(row.status !== 200);
    expect(!!l.db.stored(l.ids.c)).toBe(row.status !== 200);
    expect(l.sql.prepare("SELECT sum(CAST(detail_code AS INTEGER)) FROM security_audit WHERE ok=1 AND action='remote.delete'").pluck().get())
      .toBe(row.day+(row.status===200 ? row.crossIncludingCorrections : 0));
  } finally { l.cleanup(); }
});

test("SegmentDeleteSync S02 permission loss, fake owner, AI, private mailbox, cancellation",() => {
  const l = setup();
  try {
    for (const d of [phone,viewer,ai]) expect(l.call(d,"preview",{request:l.req}).status).toBe(403);
    expect(l.call(mac,"preview",{request:{...l.req,owner:mac}}).status).toBe(400);
    expect(l.call(phone,"preview",{request:{...l.req,scope:"own",members:[l.ids.a]}}).status).toBe(403);
    const p = l.preview();
    expect(l.commit(p).status).toBe(409);
    l.prepare(p);
    l.sql.prepare("UPDATE devices SET role='view' WHERE id=?").run(mac);
    expect(l.commit(p).status).toBe(403);
    expect(l.db.stored(l.ids.m)).toBeTruthy();
    l.sql.prepare("UPDATE devices SET role='admin' WHERE id=?").run(mac);
    expect(l.call(mac,"cancel",{op:p.op}).body).toMatchObject({state:"cancelled"});
    expect(l.call(phone,"pull",{...recorder,after:0,pending:p.op}).body).toMatchObject({decision:{state:"cancelled"}});
    expect(l.commit(p).status).toBe(409);
    l.sql.prepare("UPDATE records SET sensitivity='private' WHERE id=?").run(l.ids.m);
    expect(l.call(mac,"preview",{request:{...l.req,op:ulid()}},true).status).toBe(403);
  } finally { l.cleanup(); }
});

test("SegmentDeleteSync S02 own recording, late prepare and release after expiry",() => {
  const l = setup();
  try {
    const root = l.ids.a!, point = {root,revision:root,line:1};
    const request = {...l.req,scope:"own",members:[root],first:point,last:point};
    l.mapping.linked = l.mapping.linked.filter(t=>t.root === root);
    l.mapping.own = {id:request.segment,start:request.start,members:[root]};
    const p = l.call(phone,"preview",{request});
    expect(p.status).toBe(200);
    l.clock.now += 300001;
    const late = l.call(phone,"pull",{...recorder,after:0,pending:request.op});
    expect(late.body).toMatchObject({decision:{op:request.op,state:"expired",prepare:[]}});
    const {cut,planMac} = p.body as ReturnType<typeof l.preview>;
    expect(l.call(phone,"commit",{request,cut,planMac}).status).toBe(409);
    const retry = {...request,op:ulid()};
    const fresh = l.call(phone,"preview",{request:retry}).body as ReturnType<typeof l.preview>;
    l.prepare(fresh);
    expect(l.call(phone,"commit",{request:retry,cut:fresh.cut,planMac:fresh.planMac}).status).toBe(200);
    expect(l.db.stored(root)).toBeNull();
    expect(l.db.stored(l.ids.m)).toBeTruthy();
    expect(l.sql.prepare("SELECT count(*) FROM security_audit WHERE action='remote.delete' AND ok=1").pluck().get()).toBe(0);
  } finally { l.cleanup(); }
});

test("SegmentDeleteSync S03 recorder offline, duplicate, missing page, old capability and continuity",() => {
  const l = setup();
  try {
    const p = l.preview();
    expect(l.commit(p).body).toMatchObject({error:"not_prepared"});
    expect(l.call(phone,"pull",{role:"recorder",after:0}).body).toMatchObject({error:"upgrade_required"});
    l.prepare(p);
    expect(l.commit(p).status).toBe(200);
    const fresh = "android-bcdefghi";
    register(l,fresh,randomBytes(32),"collect");
    const pull = {...recorder,after:0,target:phone};
    expect(l.call(fresh,"pull",pull).status).toBe(403);
    for (const d of [fresh,phone]) l.sql.prepare("INSERT INTO android_audio_pairing_keys VALUES(?,?)").run(d,Buffer.alloc(32,1));
    expect(l.call(fresh,"pull",pull).body).toMatchObject({head:1,entry:{seq:1,roots:[{root:l.ids.a}]}});
    expect(l.call(viewer,"pull",{...viewing,after:1}).status).toBe(409);
    const {entry} = l.call(viewer,"pull",{...viewing,after:0}).body as {entry:{receipt:string}};
    const ack = (phase:string, extra:object={}) => l.call(viewer,"progress",{...viewing,phase,op:p.op,seq:1,receipt:entry.receipt,...extra});
    expect(ack("blocked",{receipt:random()}).status).toBe(409);
    expect(ack("pending",{error_code:"storage"}).status).toBe(200);
    expect(ack("pending",{error_code:"arbitrary text"}).status).toBe(409);
    expect(l.call(mac,"status",{op:p.op}).body).toMatchObject({delivery:expect.arrayContaining([expect.objectContaining({error_code:"storage"})])});
    expect(ack("cleaned").status).toBe(409);
    for (const phase of ["blocked","switched","cleaned","cleaned","blocked"]) expect(ack(phase).status).toBe(200);
    expect(l.call(viewer,"pull",{...viewing,after:1}).body).toMatchObject({entry:null,head:1});
    expect(l.sql.prepare("SELECT count(*) FROM cut_delivery WHERE phase='pending'").pluck().get()).toBe(2);
  } finally { l.cleanup(); }
});

async function isolated(l:Lab) {
  const identity = random(), hub = await identityFromRaw(identity);
  l.sql.prepare("INSERT INTO distill_state VALUES(?,?)").run("device_hub_id",JSON.stringify(hub.hubID));
  const clients = new Map<string,DeviceClient>(), privateKeys = new Map<string,string>();
  const probe = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()});
  const port = probe.port!;
  await probe.stop(true);
  const lan = "http://127.0.0.1:"+port;
  for (const id of Object.keys(roles)) {
    const raw = random(), key = await identityFromRaw(raw);
    const client = new DeviceClient(hub.keys.publicKey,key.keys,lan);
    client.device = id;
    register(l,id,key.publicKey);
    clients.set(id,client);
    privateKeys.set(id,raw);
  }
  l.mapping.copies = [{role:"viewer",target:viewer}];
  const options = {file:l.file,dir:l.dir,secret:l.secret,identity,hub:hub.hubID,token:random(),agent:random(),mark:random(),
    plan:random(),mapping:l.mapping,date:l.req.date,segment:l.req.segment,port};
  let child:ReturnType<typeof Bun.spawn> | undefined, origin = "";
  const stop = async (signal:"SIGKILL"|"SIGTERM"="SIGTERM") => {
    if (child && child.exitCode === null) { child.kill(signal); await child.exited; }
  };
  const start = async (injectScene=true) => {
    const server = Bun.spawn([process.execPath,join(import.meta.dir,"segment-delete-sync-server.ts")],{
      env:{PATH:process.env.PATH,HOME:l.dir,CFFIXED_USER_HOME:l.dir,BUN_INSTALL_AUTO:"disable"},
      stdin:"pipe",stdout:"pipe",stderr:"inherit",
    });
    child = server;
    server.stdin.write(JSON.stringify({...options,injectScene})); server.stdin.end();
    const data = await server.stdout.getReader().read();
    if (data.done) throw Error("isolated hub did not start");
    origin = JSON.parse(new TextDecoder().decode(data.value)).origin;
    console.log("SegmentDeleteSync hub",server.pid,origin,"device",port);
  };
  const local = (path:string,body:object,token=options.token,method="POST") => fetch(origin+path,{
    method,headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body),
  });
  const send = (who:string,op:string,b:object) => clients.get(who)!.send("audio.cut."+op,{v:1,...b});
  return {start,stop,clients,privateKeys,local,send,options,lan,hub};
}

async function mailbox(client:DeviceClient,op:string,body:object) {
  const box = (await client.send<{relay:RelayConfig}>("relay",{})).body.relay;
  const nonce = randomBytes(16).toString("base64url");
  const envelope = await client.envelope({op:client.wireOperation("audio.cut."+op,body),ts:new Date().toISOString(),nonce,body:{v:1,...body}});
  const url = (name:string) => box.url+"/v1/spaces/"+box.space+"/boxes/"+name+"/messages/"+nonce;
  const headers = {authorization:"Bearer "+box.token,"content-type":"application/json"};
  expect((await fetch(url(box.up),{method:"PUT",headers,body:JSON.stringify(envelope)})).status).toBe(201);
  for (let i=0;i<200;i++) {
    const reply = await fetch(url(box.down),{headers});
    if (reply.status===200) return client.open(await reply.json() as ResponseEnvelope,nonce);
    await reply.body?.cancel();
    await Bun.sleep(50);
  }
  throw Error("isolated mailbox timed out");
}

if (process.env.TACIT_CUT_ISOLATED === "1") test("SegmentDeleteSync S02 S03 direct, local, mailbox, kill after commit",async () => {
  const l = lab({public:true}), h = await isolated(l);
  const relay = startRelay({hostname:"127.0.0.1",port:0});
  const {clients,send,local} = h;
  const request = l.req, path = "/v1/audio/cut/preview";
  try {
    await h.start(false);
    // Without a trusted scene, the production registry rejects these unregistered roots.
    expect(await send(mac,"preview",{request})).toMatchObject({status:409,body:{error:"needs_review"}});
    expect((await local(path,{v:1,request})).status).toBe(409);
    await h.stop();
    await h.start();
    expect((await local(path,{},"wrong")).status).toBe(401);
    expect((await local(path,{},h.options.agent)).status).toBe(403);
    for (const d of [viewer,phone,ai]) expect((await send(d,"preview",{request})).status).toBe(403);
    expect((await send(mac,"preview",{request,owner:admin})).status).toBe(400);
    const cancelled = {...request,op:ulid()};
    expect((await local(path,{v:1,request:cancelled})).status).toBe(200);
    expect((await local("/v1/audio/cut/cancel",{v:1,op:cancelled.op})).status).toBe(200);
    const setup = await local("/v1/settings/relay",{mode:"sync",url:"http://127.0.0.1:"+relay.server.port},undefined,"PUT");
    expect(setup.status).toBe(200);
    expect((await mailbox(clients.get(viewer)!,"preview",{request})).status).toBe(403);
    const remote = clients.get(admin)!;
    // The private flag comes from the authenticated database, never from a device claim.
    l.sql.prepare("UPDATE records SET sensitivity='private' WHERE id=?").run(l.ids.m);
    const privateRequest = {...request,op:ulid()};
    expect((await mailbox(remote,"preview",{request:privateRequest})).status).toBe(403);
    expect((await send(admin,"preview",{request:privateRequest})).status).toBe(200);
    expect((await mailbox(remote,"status",{op:privateRequest.op})).status).toBe(403);
    expect((await send(admin,"cancel",{op:privateRequest.op})).status).toBe(200);
    l.sql.prepare("UPDATE records SET sensitivity='normal' WHERE id=?").run(l.ids.m);
    const check = {...request,op:ulid()};
    expect((await mailbox(remote,"preview",{request:check})).status).toBe(200);
    expect((await mailbox(remote,"cancel",{op:check.op})).status).toBe(200);
    const p = await send(admin,"preview",{request});
    expect(p.status).toBe(200);
    const commit = {request,planMac:p.body.planMac,cut:p.body.cut};
    expect((await send(admin,"commit",commit)).status).toBe(409);
    for (const d of [phone,mac]) {
      const pull = await send(d,"pull",{...recorder,after:0});
      const assignment = (pull.body.decision as {prepare:Mapped[]}).prepare;
      expect(assignment.length).toBe(1);
      const {root,generation,manifest} = assignment[0];
      const b = {...recorder,op:request.op,phase:"prepared",ticket:p.body.planMac,proofs:[{root,generation,manifest,proof:random()}]};
      expect((await send(d,"progress",b)).status).toBe(200);
    }
    auditSecurity(l.sql,"remote.delete",{actor:mac,now:Date.now(),code:"198"});
    await h.stop();
    await h.start();
    expect((await send(admin,"commit",commit)).status).toBe(429);
    expect(l.db.stored(l.ids.a)).toBeTruthy();
    expect(l.sql.prepare("SELECT count(*) FROM cut_delivery").pluck().get()).toBe(0);
    l.sql.prepare("UPDATE security_audit SET at=? WHERE action='remote.delete' AND ok=1").run(new Date(Date.now()-90000).toISOString());
    const [a,b] = await Promise.all([mailbox(remote,"commit",commit),send(mac,"commit",commit)]);
    expect([a.status,b.status]).toEqual([200,403]);
    await h.stop("SIGKILL");
    await h.start();
    const recovered = await send(admin,"commit",commit);
    expect(recovered.body.fragments).toEqual((a.body as {fragments:unknown[]}).fragments);
    expect(recovered.body.fragments).toHaveLength(4);
    expect(l.sql.prepare("SELECT detail_code FROM security_audit WHERE action='remote.delete' AND ok=1 AND detail_code!='198'").pluck().all()).toEqual(["3"]);
    // Bind the previous recorder key to this invitation and the freshly paired key.
    const pair = async (withProof:boolean) => {
      const response = await local("/v1/settings/devices/pairing",{role:"collect"});
      expect(response.status).toBe(200);
      const invite = decodePairing((await response.json() as {uri:string}).uri);
      const fresh = await DeviceClient.fromInvite(invite,h.lan), old = clients.get(phone)!;
      const body = await fresh.pairingBody(invite);
      const proof = await suite.createSenderContext({recipientPublicKey:fresh.hub,senderKey:old.keys,
        info:utf8("tacit-android-audio-continuity-v1")});
      const audio_continuity = withProof ? {v:1,
        pk:Buffer.from(await suite.kem.serializePublicKey(old.keys.publicKey)).toString("base64url"),
        enc:Buffer.from(proof.enc).toString("base64url"),
        ct:Buffer.from(await proof.seal(new Uint8Array(),utf8(invite.code+":"+body.device_pk))).toString("base64url")} : undefined;
      const joined = await fresh.send<{device_id:string}>("pair",{...body,audio_continuity});
      expect(joined.status).toBe(200);
      fresh.device = joined.body.device_id;
      return fresh;
    };
    const unlinked = await pair(false), repaired = await pair(true);
    const former = {...recorder,target:phone,after:0};
    expect((await unlinked.send("audio.cut.pull",former)).status).toBe(403);
    expect((await repaired.send("audio.cut.pull",former)).body).toMatchObject({entry:{seq:1,target:phone}});
    expect((await repaired.send("audio.cut.status",{v:1,op:request.op})).status).toBe(403);
    console.log("SegmentDeleteSync continuity",repaired.device,"recovers",phone,"seq=1; unrelated denied");
    for (const d of [mac,phone,viewer]) {
      const spec = d===viewer ? viewing : d===phone ? {...recorder,target:phone} : recorder;
      const endpoint = d===phone ? repaired : clients.get(d)!;
      const {body} = await endpoint.send("audio.cut.pull",{...spec,after:0});
      const {receipt} = body.entry as {receipt:string};
      expect(body).toMatchObject({head:1,entry:{seq:1,phase:"pending"}});
      for (const phase of ["blocked","switched","cleaned","cleaned"])
        expect((await endpoint.send("audio.cut.progress",{...spec,phase,seq:1,op:request.op,receipt})).status).toBe(200);
    }
    console.log("SegmentDeleteSync reopened",l.sql.prepare("SELECT target,role,seq,acked_seq FROM cut_delivery ORDER BY target").all());
    expect((await clients.get(admin)!.send("devices.role.update",{id:mac,role:"view"})).status).toBe(200);
    expect((await clients.get(admin)!.send("devices.role.update",{id:admin,role:"view"})).status).toBe(409);
  } finally { await h.stop(); relay.stop(true); l.cleanup(); }
},40000);
type Mapped = {root:string;generation:number;manifest:string};

test("SegmentDeleteSync S02 missing independent root key cannot mint a database",() => {
  const l = lab();
  try {
    const dir = join(l.dir,"empty");
    expect(() => loadConfig({RA_DATA_DIR:dir,RA_PORT:"0",RA_SECRET_BACKEND:"sealed-file"}))
      .toThrow(expect.objectContaining({code:"master_key_unreadable"}));
    expect(existsSync(join(dir,"history.db"))).toBe(false);
    expect(existsSync(join(dir,"secrets.enc"))).toBe(false);
  } finally { l.cleanup(); }
});

function requireTestDevice() {
  if (process.env.ANDROID_SERIAL !== "emulator-5556") throw Error("requires ANDROID_SERIAL=emulator-5556");
  const home = userInfo().homedir;
  const pid = parseInt(readFileSync(join(home,".android/avd/tacit-e2e-1210.avd/hardware-qemu.ini.lock"),"utf8"));
  const args = Bun.spawnSync(["ps","-p",String(pid),"-o","args="]).stdout.toString();
  if (!/ -avd tacit-e2e-1210( |$)/.test(args) || !/ -port 5556( |$)/.test(args))
    throw Error("isolated AVD not running on 5556");
  return process.env.ANDROID_HOME || join(home,"Library/Android/sdk");
}

type Registration = {root:string;origin:string;manifest:string;pk:string;viewer?:string};
if (process.env.TACIT_CUT_ISOLATED === "1") test("SegmentDeleteSync S01 S03 native Swift and Android publish after hub SIGKILL",async () => {
  const sdk = requireTestDevice();
  const l = lab({public:true}), h = await isolated(l);
  const registrations = new Map<string,Registration>();
  const paused = new Set<string>();
  let viewerReady = false;
  const open = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const rendezvous = Bun.serve({hostname:"127.0.0.1",port:0,idleTimeout:120,async fetch(req) {
    const name = new URL(req.url).pathname.slice(1);
    if (req.method !== "POST") return new Response(null,{status:404});
    if (name === "viewer-ready") { viewerReady = true; return Response.json({}); }
    if (name === "resume-mac" || name === "resume-phone") {
      paused.add(name);
      await resume.promise;
      return Response.json({});
    }
    if (!["mac","phone"].includes(name) || registrations.has(name)) return new Response(null,{status:403});
    registrations.set(name,await req.json() as Registration);
    await open.promise;
    return Response.json({hub:h.hub.hubID,pk:h.hub.publicKey.toString("base64url"),port:h.options.port});
  }});
  const assetDir = "android/app/src/androidTest/assets", asset = join(assetDir,"segment-sync-port");
  const created = !existsSync(assetDir);
  const tasks:Promise<void>[] = [];
  let owned = false, failure:unknown;
  async function run(command:string[], match:RegExp,dir=".",extra:Record<string,string>={}) {
    const proc = Bun.spawn(command,{cwd:dir,env:{...process.env,...extra},stdout:"pipe",stderr:"pipe"});
    const [out,err,code] = await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
    const log = out+"\n"+err;
    if (code || !match.test(log)) throw Error(command[0]+" failed\n"+log.slice(-3500));
    console.log("SegmentDeleteSync",command[0],proc.pid,log.match(match)?.[0]);
  }
  async function until(done:()=>boolean) {
    const until = Date.now()+100000;
    while (!done()) {
      if (failure) throw failure;
      if (Date.now()>until) throw Error("native barrier timed out");
      await Bun.sleep(25);
    }
  }
  try {
    mkdirSync(assetDir,{recursive:true});
    writeFileSync(asset,String(rendezvous.port),{flag:"wx"});
    owned = true;
    await run(["env","-u","CFFIXED_USER_HOME","-u","JAVA_TOOL_OPTIONS","ANDROID_HOME="+sdk,"./gradlew","--offline",
      ":app:assembleDebug",":app:assembleDebugAndroidTest"],/BUILD SUCCESSFUL.*/,"android",{HOME:userInfo().homedir});
    for (const apk of ["debug/app-debug.apk","androidTest/debug/app-debug-androidTest.apk"]) {
      const result = Bun.spawnSync([join(sdk,"build-tools/35.0.0/apksigner"),
        "verify","--print-certs",join("android/app/build/outputs/apk",apk)]);
      if (result.exitCode || !/CN=Tacit(?:,|$)/m.test(result.stdout.toString())) throw Error("unexpected APK certificate");
      console.log("SegmentDeleteSync",apk,"CN=Tacit");
    }
    requireTestDevice();
    const start = (task:Promise<void>) => tasks.push(task.catch(e=>{failure=e;}));
    start(run(["collector/swift.sh","test","--filter","SegmentDeleteSyncTests"],/SegmentDeleteSync Swift recorder.*/,".",
      {HOME:l.dir,CFFIXED_USER_HOME:l.dir,TACIT_CUT_TEST_PORT:String(rendezvous.port)}));
    start(run(["python3","-B","android/scripts/verify-device.py","--class","top.jinso.tacit.audio.SegmentDeleteSyncDeviceTest"],
      /Device tests: 1 passed; 0 hardware-only skips; 0 errors.*/,".",{ANDROID_HOME:sdk}));
    await until(()=>registrations.size===2);
    const m = registrations.get("mac")!, a = registrations.get("phone")!;
    for (const [who,key] of [[mac,m.pk],[phone,a.pk],[viewer,m.viewer!]])
      l.sql.prepare("UPDATE devices SET public_key=? WHERE id=?").run(Buffer.from(key,"base64url"),who);
    const sources = [m,a];
    const records = sources.map((r,i)=>({...l.records[i],id:r.root,source_ref:r.origin,
      body:["竹篮装好。","薄荷蜜罐","领取纸箱。"].map(x=>"对方："+x).join("\n")}));
    expect(l.db.ingest(records).accepted).toBe(2);
    const point = {root:m.root,revision:m.root,line:1};
    const request = {...l.req,members:[m.root,a.root],first:point,last:point};
    saveDay(l.db,request);
    l.mapping.linked = sources.map((r,i)=>({...l.mapping.linked[i],root:r.root,revision:r.root,manifest:r.manifest,
      generation:0,origin:r.origin,lines:l.mapping.linked[1].lines}));
    await h.start();
    const p = await h.send(admin,"preview",{request});
    expect(p.status).toBe(200);
    open.resolve();
    // Let both prepared replies reach their callers before changing the withdrawal epoch.
    await until(()=>viewerReady && paused.has("resume-phone"));
    expect(l.sql.prepare("SELECT count(*) FROM cut_prepare WHERE proof IS NOT NULL").pluck().get()).toBe(2);
    const commit = {request,cut:p.body.cut,planMac:p.body.planMac};
    const sentAt = performance.now();
    const result = await h.send(admin,"commit",commit);
    expect(result.status).toBe(200);
    await until(()=>l.sql.prepare("SELECT acked_seq FROM cut_delivery WHERE target=? AND role='viewer'").pluck().get(viewer)===1);
    const elapsed = performance.now()-sentAt;
    console.log("SegmentDeleteSync direct commit request to Swift viewer cache + widget ACK (ms)",elapsed);
    expect(elapsed).toBeLessThan(1000);
    // The database can show the viewer ACK before Swift receives its HTTP reply.
    // Interrupt only the pending recorder deliveries, once both clients are offline.
    await until(()=>paused.size===2);
    expect(l.sql.prepare("SELECT count(*) FROM cut_delivery WHERE role='recorder' AND phase='pending'").pluck().get()).toBe(2);
    await h.stop("SIGKILL");
    await h.start();
    const receipt = await h.send(admin,"commit",commit);
    expect(receipt.body.fragments).toEqual(result.body.fragments);
    expect(receipt.body.fragments).toHaveLength(4);
    resume.resolve();
    await Promise.all(tasks);
    if (failure) throw failure;
    await h.stop(); await h.start();
    const rows = l.sql.prepare("SELECT target,seq,phase,acked_seq FROM cut_delivery ORDER BY target").all();
    console.log("SegmentDeleteSync native second restart",rows);
    expect(rows).toEqual([phone,mac,viewer].map(target=>({target,seq:1,phase:"cleaned",acked_seq:1})));
    expect(l.sql.prepare("SELECT detail_code FROM security_audit WHERE action='remote.delete' AND ok=1").pluck().all()).toEqual(["2"]);
    for (const d of [m,a]) expect(l.db.stored(d.root)).toBeFalsy();
    for (const f of receipt.body.fragments as {new_id:string}[]) expect(l.db.stored(f.new_id)?.body).not.toContain("薄荷蜜罐");
  } finally {
    open.resolve(); resume.resolve();
    await rendezvous.stop(true);
    await h.stop();
    await Promise.all(tasks);
    if (owned) rmSync(asset);
    if (created) rmdirSync(assetDir);
    l.cleanup();
  }
},240000);
