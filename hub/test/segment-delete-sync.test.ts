import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import fixture from "../../schema/fixtures/segment-delete.json";
import { SegmentDeleteSync } from "../src/devices/segment-delete-sync.ts";
import { identityFromRaw } from "../src/devices/envelope.ts";
import { DeviceClient, type ResponseEnvelope } from "../src/devices/client.ts";
import type { RelayConfig } from "../src/devices/relay-store.ts";
import { startRelay } from "../../relay/src/bun.ts";
import { auditSecurity } from "../src/security-audit.ts";
import { actor, lab } from "./segment-delete-fixture.ts";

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
    const ack = (phase:string) => l.call(viewer,"progress",{...viewing,phase,op:p.op,seq:1});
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
  const start = async (enabled=true) => {
    const server = Bun.spawn([process.execPath,join(import.meta.dir,"segment-delete-sync-server.ts")],{
      env:{PATH:process.env.PATH,HOME:l.dir,CFFIXED_USER_HOME:l.dir,BUN_INSTALL_AUTO:"disable"},
      stdin:"pipe",stdout:"pipe",stderr:"inherit",
    });
    child = server;
    server.stdin.write(JSON.stringify({...options,enabled})); server.stdin.end();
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
  const envelope = await client.envelope({op:"audio.cut."+op,ts:new Date().toISOString(),nonce,body:{v:1,...body}});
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
    expect(await send(mac,"preview",{request})).toEqual(await send(mac,"unknown",{request}));
    expect((await local(path,{v:1,request})).status).toBe(404);
    await h.stop();
    await h.start();
    expect((await local(path,{},"wrong")).status).toBe(401);
    expect((await local(path,{},h.options.agent)).status).toBe(403);
    for (const d of [viewer,phone,ai]) expect((await send(d,"preview",{request})).status).toBe(403);
    expect((await send(mac,"preview",{request,owner:admin})).status).toBe(400);
    const cancelled = {...request,op:ulid()};
    expect((await local(path,{v:1,request:cancelled})).status).toBe(200);
    expect((await local("/v1/audio/cut/cancel",{v:1,op:cancelled.op})).status).toBe(200);
    const setup = await local("/v1/settings/relay",{mode:"custom",url:"http://127.0.0.1:"+relay.server.port},undefined,"PUT");
    expect(setup.status).toBe(200);
    expect((await mailbox(clients.get(viewer)!,"preview",{request})).status).toBe(403);
    const remote = clients.get(admin)!;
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
    const [a,b] = await Promise.all([send(admin,"commit",commit),send(mac,"commit",commit)]);
    expect([a.status,b.status]).toEqual([200,403]);
    await h.stop("SIGKILL");
    await h.start();
    const recovered = await send(admin,"commit",commit);
    expect(recovered.body.fragments).toEqual(a.body.fragments);
    expect(recovered.body.fragments).toHaveLength(4);
    expect(l.sql.prepare("SELECT detail_code FROM security_audit WHERE action='remote.delete' AND ok=1 AND detail_code!='198'").pluck().all()).toEqual(["3"]);
    for (const d of [mac,phone,viewer]) {
      const spec = d===viewer ? viewing : recorder;
      expect((await send(d,"pull",{...spec,after:0})).body).toMatchObject({head:1,entry:{seq:1,phase:"pending"}});
      for (const phase of ["blocked","switched","cleaned","cleaned"])
        expect((await send(d,"progress",{...spec,phase,seq:1,op:request.op})).status).toBe(200);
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
