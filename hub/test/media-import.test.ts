import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { writeUserExport } from "../src/export/write.ts";
import { readUserExport } from "../src/export/read.ts";
import { createBackup, restoreBackup } from "../src/backup.ts";
import { restoreDesktopBackup } from "../src/incremental-backup.ts";
import { HubDB } from "../src/db.ts";
import { join } from "node:path";
import contract from "../../schema/fixtures/media-import.json";
import { startServer, type MacRunningServer } from "../src/server.ts";
import { mediaDetails, original } from "../src/media/library.ts";
import { agentImport, importStatus } from "../src/media/service.ts";
import { CHUNK, extensions, MAX_BYTES } from "../src/media/types.ts";
import type { MediaWorker } from "../src/media/worker.ts";
import { receiptTransaction } from "../src/history-durability.ts";
import { DistillStore } from "../src/distill/store.ts";
import { localDateString } from "../src/local-date.ts";
import { relatedSpeech } from "../src/media/matches.ts";
import { fixture, setup } from "./helpers.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const mp4 = Buffer.from("000000206674797069736F6D0000020069736F6D69736F32617663316D703431","hex");
let ctx:ReturnType<typeof setup>, server:MacRunningServer, worker:MediaWorker;
function start() {
  server = startServer({db:ctx.db,token:ctx.config.token,agentToken:ctx.config.agentToken,
    port:0,lanPort:0,env:{RA_DATA_DIR:ctx.dir},settings:{dataDir:ctx.dir},mediaWorker:(...args) => worker(...args)});
}
beforeEach(() => {
  ctx = setup();
  worker = async () => ({cues:[{kind:"ocr",at_ms:0,text:"琥珀展台入口"}]});
  start();
});
afterEach(async () => { await server.stop(true); ctx.cleanup(); });

function request(path:string,method = "GET",body?:Buffer|object,token:string|null = ctx.config.token,headers:Record<string,string> = {}) {
  return fetch(new URL("/v1/" + path,server.url),{method,
    headers:{...token ? { Authorization:"Bearer " + token } : {},"Content-Type":Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",...headers},
    body:Buffer.isBuffer(body) ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined});
}
async function begin(bytes:Buffer,values:Record<string,unknown> = {},agent = false) {
  const response = await request(agent ? "agent/import?tool=codex" : "media/import","POST",{
    file_name:"展台.png",size:bytes.length,group_id:crypto.randomUUID(),...agent ? {channel:"mcp"} : {}, ...values,
  },agent ? ctx.config.agentToken : ctx.config.token);
  expect(response.status).toBe(200);
  return await response.json() as {id:string;upload:string;chunk_size:number;state:string};
}
const send = (ticket:{upload:string},bytes:Buffer,offset = 0) => request("media/upload/" + ticket.upload + "?offset=" + offset,"PUT",bytes,null);
async function save(bytes = png,options:Record<string,unknown> = {},agent = false) {
  const ticket = await begin(bytes,options,agent);
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const response = await send(ticket,bytes.subarray(offset,offset + CHUNK),offset);
    expect(response.status).toBe(200);
    const result = await response.json();
    if (offset + CHUNK >= bytes.length) return result;
    expect(result.offset).toBe(offset + CHUNK);
  }
  throw new Error("missing receipt");
}
async function state(id:string,expected = "ready") {
  for (let n = 0; n < 80; n++) {
    const info = mediaDetails(ctx.db,id)[0];
    if (info?.state === expected) return info;
    await Bun.sleep(10);
  }
  throw new Error("did not reach " + expected + " for synthetic item");
}
async function agent(path:string) {
  const res = await request("agent/" + path + "&tool=codex","GET",undefined,ctx.config.agentToken);
  expect(res.status).toBe(200);
  return res.json();
}
function vaultFiles() {
  return readdirSync(ctx.db.mediaVault!.directory).map(name => join(ctx.db.mediaVault!.directory,name));
}

test("encrypted original, redacted OCR and search are committed before and after independent recognition", async () => {
  for (const k of ["image","audio","video"] as const) expect(Object.keys(extensions[k])).toEqual(contract.extensions[k]);
  expect(MAX_BYTES).toBe(contract.max_bytes);
  let complete!: (value:unknown) => void;
  const job = new Promise(resolve => { complete = resolve; });
  worker = async () => job;
  const item = await save(png,{title:"示例展厅",body:"入口草稿",source_ref:"sample-asset"},true);
  expect(item).toMatchObject({state:"processing",kind:"image",duplicate:false});
  expect(vaultFiles().length).toBe(1);
  expect(readFileSync(vaultFiles()[0]!).includes(png)).toBeFalse();
  const path = "media/" + item.id;
  expect((await request(path + "/original","GET",undefined,ctx.config.agentToken)).status).toBe(403);
  expect((await request(path + "/original","GET",undefined,null)).status).toBe(401);
  expect(Buffer.from(await (await request(path + "/original")).arrayBuffer())).toEqual(png);
  complete({cues:[{kind:"ocr",at_ms:0,text:"琥珀展台入口 token=syntheticCredential12345890"}]});
  const info = await state(item.id);
  expect(info.cues[0]!.text).not.toContain("syntheticCredential");
  expect(ctx.db.stored(item.id)?.body).toContain("琥珀展台入口");
  ctx.db.checkRecordSearchIndex();
  expect(ctx.db.list(new URLSearchParams({q:"展台入口"})).records).toHaveLength(1);
  const audit = ctx.db.db.prepare("SELECT tool,kind,args FROM agent_reads WHERE kind='import'").all();
  expect(audit).toHaveLength(1);
  expect(JSON.stringify(audit)).not.toContain("展厅");
  expect(JSON.stringify(audit)).not.toContain("sample-asset");
  expect((await request(path,"DELETE")).status).toBe(200);
  expect(vaultFiles()).toEqual([]);
  expect(ctx.db.list(new URLSearchParams({q:"展台入口"})).records).toHaveLength(0);
  expect(mediaDetails(ctx.db,item.id)).toEqual([]);
  expect((await request(path + "/original")).status).toBe(404);
  ctx.db.checkRecordSearchIndex();
});

test("dedup across clients, distinct attachments, source versions, visibility and post-delete retries", async () => {
  const a = fixture(), b = fixture(), priv = fixture({sensitivity:"private"});
  ctx.db.ingest([a,b,priv]);
  const item = await save(png,{attach_to:a.id,project:"虚构项目",source_ref:"slide-1"});
  const copy = await save(png,{attach_to:"v:"+b.id,project:"另一个项目",channel:"cli",source_ref:"slide-1"},true);
  expect(copy).toMatchObject({id:item.id,duplicate:true});
  expect(vaultFiles()).toHaveLength(1);
  const updated = await save(Buffer.concat([png,Buffer.from("revision")]),{source_ref:"slide-1"},true);
  expect(updated.id).not.toBe(item.id);
  const first = mediaDetails(ctx.db,a.id)[0]!;
  expect(new Set(first.attachments)).toEqual(new Set([a.id,b.id]));
  expect(first.versions).toEqual([updated.id]);
  expect(first.projects.sort()).toEqual(["虚构项目","另一个项目"].sort());
  const hidden = await save(png,{sensitivity:"private",source_ref:"slide-1",title:"不应展示的样例"},true);
  expect(hidden.id).not.toBe(item.id);
  expect(hidden.duplicate).toBeUndefined();
  const repeated = await save(png,{sensitivity:"private"},true);
  expect(repeated.id).not.toBe(hidden.id);
  expect(repeated.duplicate).toBeUndefined();
  expect(repeated.delivered).toBeTrue();
  expect(vaultFiles()).toHaveLength(3);
  expect(mediaDetails(ctx.db,item.id,true)[0]!.versions).toEqual([updated.id]);
  expect(JSON.stringify(await agent("get?id=" + hidden.id))).not.toContain("不应展示");
  expect((await request("agent/import?tool=codex","POST",{...contract.metadata,channel:"mcp",attach_to:priv.id},ctx.config.agentToken)).status).toBe(400);
  expect(ctx.db.delete(b.id)).toBeTrue();
  expect(mediaDetails(ctx.db,item.id)[0]!.attachments).toEqual([a.id]);
  expect(ctx.db.delete(item.id)).toBeTrue();
  const ticket = await begin(png,{},true);
  expect((await send(ticket,png)).status).toBe(400);
  expect(vaultFiles()).toHaveLength(2);
  const hiddenId = ctx.db.db.prepare<[],{id:string}>("SELECT id FROM records WHERE source='manual.media' AND sensitivity='private'").get()!.id;
  expect(hiddenId).not.toBe(hidden.id);
  expect(original(ctx.db,hiddenId)?.id).toBe(hiddenId);
  await state(hiddenId);
  expect((await agent("get?id=" + hiddenId)).kind).toBe("private_record");
  expect((await agent("get?id=" + hidden.id + "&level=detail")).item).toEqual({id:hidden.id,media:{id:hidden.id,state:"ready"}});
  expect((await request("agent/get?tool=other&id=" + hidden.id,"GET",undefined,ctx.config.agentToken)).status).toBe(404);
  expect(ctx.db.delete(hiddenId)).toBeTrue();
  expect((await request("agent/get?tool=codex&id=" + hidden.id,"GET",undefined,ctx.config.agentToken)).status).toBe(404);
});

test("bounded range reads authenticate every block and incomplete transfers never appear as records", async () => {
  const bytes = Buffer.concat([mp4,Buffer.alloc(CHUNK,77)]);
  const ticket = await begin(bytes,{file_name:"film.mp4"});
  expect(ticket.state).toBe("saving");
  expect((await send(ticket,bytes.subarray(0,CHUNK))).status).toBe(200);
  expect((await send(ticket,bytes.subarray(0,CHUNK))).status).toBe(409);
  expect(ctx.db.stored(ticket.id)).toBeNull();
  await server.stop(true);
  start();
  expect((await send(ticket,bytes.subarray(CHUNK),CHUNK)).status).toBe(404);
  expect(vaultFiles()).toHaveLength(0);
  worker = async () => contract.info.items[0];
  const saved = await save(bytes,{file_name:"film.mp4"});
  const path = "media/" + saved.id + "/original";
  const range = (value:string) => request(path,"GET",undefined,ctx.config.token,{Range:value});
  const slice = await range("bytes=" + (CHUNK - 2) + "-" + (CHUNK + 3));
  expect(slice.status).toBe(206);
  expect(Buffer.from(await slice.arrayBuffer())).toEqual(bytes.subarray(CHUNK-2,CHUNK+4));
  expect(Buffer.from(await (await range("bytes=-4")).arrayBuffer())).toEqual(bytes.subarray(-4));
  expect((await range("bytes=1-0")).status).toBe(416);
  expect((await range("bytes=0-1,8-11")).status).toBe(416);
  expect((await request(path,"HEAD")).headers.get("content-length")).toBe(String(bytes.length));
  expect((await state(saved.id)).cues[1]!.at_ms).toBe(18000);
  const file = vaultFiles()[0]!, data = readFileSync(file);
  // Passing the first-block availability check cannot validate a later block.
  data[data.length - 1] ^= 255;
  writeFileSync(file,data);
  const response = ctx.db.mediaVault!.response(original(ctx.db,saved.id)!,new Request("http://localhost/"));
  await expect(response.arrayBuffer()).rejects.toThrow();
  expect(mediaDetails(ctx.db,saved.id)[0]!.available).toBeFalse();
  expect(await save(bytes,{file_name:"film.mp4"})).toMatchObject({id:saved.id,duplicate:true});
  await state(saved.id);
  expect(Buffer.from(await (await range("bytes=-4")).arrayBuffer())).toEqual(bytes.subarray(-4));
  expect(vaultFiles()).toHaveLength(1);
  const replacement = vaultFiles()[0]!, changed = readFileSync(replacement);
  changed[20] ^= 255;
  writeFileSync(replacement,changed);
  expect(mediaDetails(ctx.db,saved.id)[0]!.available).toBeFalse();
  expect((await request(path)).status).toBe(404);
});

test("rollback retains the original, failed recognition is retryable and a late result cannot restore a deletion", async () => {
  worker = async () => { throw new Error("synthetic"); };
  const {id} = await save();
  expect((await state(id,"failed")).available).toBeTrue();
  expect(() => receiptTransaction(ctx.db.db,() => { ctx.db.delete(id); throw new Error("rollback"); })).toThrow("rollback");
  expect(mediaDetails(ctx.db,id)[0]!.available).toBeTrue();
  let finish!:(v:unknown) => void, started!:() => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  worker = async () => new Promise(resolve => { finish = resolve; started(); });
  expect((await request("media/" + id + "/retry","POST")).status).toBe(200);
  await active;
  expect(ctx.db.delete(id)).toBeTrue();
  finish({cues:[{kind:"ocr",at_ms:0,text:"合成内容"}]});
  await Bun.sleep(20);
  expect(ctx.db.stored(id)).toBeNull();
  expect(vaultFiles()).toEqual([]);
});

test("only the import route can create managed media and it rejects paths and a fabricated container",async () => {
  expect(ctx.db.ingest([fixture({source:"manual.media"})]).accepted).toBe(0);
  for (const input of [{file_name:"/tmp/test.png"},{size:0},{file_name:"a.pdf"},{upload:"x"},{occurred_at:"2026-02-30T00:00:00Z"}]) {
    expect((await request("media/import","POST",{...contract.metadata,...input})).status).toBe(400);
  }
  expect((await request("media/import","POST",contract.metadata,ctx.config.agentToken)).status).toBe(403);
  const bytes = Buffer.from("not a png file");
  expect((await send(await begin(bytes),bytes)).status).toBe(400);
  expect(ctx.db.list(new URLSearchParams()).records).toHaveLength(0);
});

test("timeline, get, project and scoped media search share public membership and preserve external attribution",async () => {
  const store = new DistillStore(ctx.db);
  const cwd = "/synthetic/amber", project = "展台测试";
  store.upsertProject({id:"amber",name:project,confirmed:1,keys:{repos:[cwd],hosts:[],chats:[]},brief:"示例展台",last_ms:1000});
  const anchor = fixture({title:"关联记录"});
  ctx.db.ingest([anchor]);
  worker = async file => file.kind === "image" ? {cues:[{kind:"ocr",at_ms:0,text:"展厅北门"}]} : contract.info.items[0];
  const group_id = crypto.randomUUID(), occurred_at = "2026-10-02T15:30:00+08:00", date = localDateString(Date.parse(occurred_at));
  const common = {group_id,occurred_at,project,attach_to:anchor.id};
  const a = await save(png,{...common,title:"平面图"});
  const b = await save(mp4,{...common,title:"走廊演示",file_name:"合成录像.mp4",tags:["布景确认","Paint, A"]},true);
  const hidden = await save(png,{...common,sensitivity:"private",title:"私密展厅",tags:["布景确认","内部草图"]});
  await state(a.id); await state(b.id); await state(hidden.id);
  const read = await agent("get?id=" + b.id + "&level=detail");
  expect(read.item.media).toMatchObject({kind:"video",channel:"mcp",operator:"codex",state:"ready",attribution:"external",
    attach_to:anchor.id,available:true,duration_ms:25000,tags:["布景确认","Paint, A"]});
  expect((await agent("search?q=布景确认&media=video")).records.map((r:any) => r.id)).toEqual(["v:" + b.id]);
  expect((await agent("search?q=内部草图&media=image")).records).toEqual([]);
  expect((await agent("search?q=布景确认&media=image")).records).toEqual([]);
  expect((await agent("search?q=布景确认%20展厅北门&cwd=" + encodeURIComponent(cwd))).records[0]?.id).toBe("v:" + b.id);
  expect(read.item.body).not.toContain("布景确认");
  expect(read.item.media.cues[1]!.at_ms).toBe(18000);
  expect(read.item.body).toContain("00:00:18");
  expect(JSON.stringify(read)).not.toContain("tmedia");
  const parent = await agent("get?id=" + anchor.id);
  expect(parent.item.attachments.map((item:any) => item.id)).toEqual([a.id,b.id]);
  const found = await agent("search?q=展厅北门&media=video&cwd=" + encodeURIComponent(cwd));
  expect(found.records).toHaveLength(1);
  expect(found.records[0]).toMatchObject({id:"v:" + b.id,media:"video",source:"manual.media"});
  expect((await agent("search?media=image")).records.map((r:any) => r.id)).toEqual(["v:" + a.id]);
  expect((await agent("search?q=展厅北门&media=audio")).records).toEqual([]);
  expect((await request("agent/search?tool=codex&q=展厅&media=office")).status).toBe(400);
  const context = await agent("context?cwd=" + encodeURIComponent(cwd));
  expect(context.text).toContain(b.id);
  expect(context.text).not.toContain(hidden.id);
  const timeline = await agent("timeline?from=" + date + "&to=" + date + "&source=manual.media");
  expect(timeline.days).toHaveLength(1);
  expect(timeline.days[0]!.segments).toHaveLength(1);
  const seg = timeline.days[0]!.segments[0]!;
  expect(seg.t_start).toBe(seg.t_end);
  expect((await agent("get?id=" + seg.id)).evidence).toHaveLength(2);
  expect(JSON.stringify(timeline)).not.toContain("私密");
  const local = await (await request("days/" + date)).json();
  expect(local.drafts.map((d:any) => d.record_ids.length)).toEqual([2,1]);
  expect(local.drafts[0].active_seconds).toBe(0);
  store.persistFrames(0);
  expect(store.frames().some(f => f.record_ids.includes(b.id))).toBeFalse();
  expect(ctx.db.db.prepare("SELECT 1 FROM pending_frame_records WHERE record_id=?").get(b.id)).toBeUndefined();
});

test("timeline handles only group siblings sharing every explicitly linked project", async () => {
  const store = new DistillStore(ctx.db);
  for (const id of ["a","b"]) {
    store.upsertProject({id,name:"展台" + id,confirmed:1,keys:{repos:["/synthetic/" + id],hosts:[],chats:[]},brief:"样例",last_ms:1});
  }
  const common = {group_id:crypto.randomUUID(),occurred_at:"2026-11-03T15:00:00+08:00",project:"a"};
  const one = await save(png,common);
  const two = await save(Buffer.concat([png,Buffer.from("sibling")]),common);
  expect((await save(png,{project:"b"},true)).id).toBe(one.id);
  const day = localDateString(Date.parse(common.occurred_at));
  const scoped = (id:string) => agent("timeline?from=" + day + "&to=" + day + "&cwd=/synthetic/" + id);
  const b = (await scoped("b")).days[0].segments;
  expect(b).toHaveLength(1);
  const detail = await agent("get?id=" + b[0].id);
  expect(detail.evidence).toHaveLength(1);
  expect(JSON.stringify(detail)).toContain(one.id);
  expect(JSON.stringify(detail)).not.toContain(two.id);
  expect((await scoped("a")).days[0].segments).toHaveLength(2);
  expect((await agent("get?id=" + one.id)).item.media.projects.sort()).toEqual(["展台a","展台b"]);
});

test("long media pages keep their own timed excerpts, reject stale cursors and preserve Unicode notes", async () => {
  const rows = Array.from({length:340},(_,i) => ({
    kind:"speech" as const, at_ms:1000*i, text:"展台第" + i + "项 " + "说明".repeat(28) + " 🎥",
  }));
  worker = async () => ({duration_ms:340000,partial:true,cues:rows});
  const note = "🎞️ 我的说明";
  const id = (await save(mp4,{file_name:"示例.mp4",body:note})).id;
  await state(id,"failed");
  const path = "get?id=" + id + "&level=detail";
  const first = await agent(path);
  expect(first.next_cursor).toBeTruthy();
  let page = first, body = "", pages = 0;
  const seen = new Set<number>();
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(40000);
    expect(page.item.media.cue_count).toBe(rows.length);
    expect(page.item.body_range.start).toBe(Array.from(body).length);
    for (const c of page.item.media.cues) {
      expect(page.item.body).toContain(c.text);
      seen.add(c.at_ms);
    }
    body += page.item.body;
    if (!page.next_cursor) break;
    expect(pages++).toBeLessThan(40);
    page = await agent(path + "&cursor=" + encodeURIComponent(page.next_cursor));
  }
  expect(seen.size).toBe(rows.length);
  expect(body).toBe(ctx.db.stored(id)!.body);
  expect(body.startsWith(note)).toBeTrue();
  worker = async () => ({duration_ms:340000,cues:rows.slice(0,20)});
  expect((await request("media/" + id + "/retry","POST")).status).toBe(200);
  await state(id);
  const stale = await request("agent/" + path + "&tool=codex&cursor=" + encodeURIComponent(first.next_cursor),"GET",undefined,ctx.config.agentToken);
  expect(stale.status).toBe(409);
});

test("overlong recognition preserves full local cues, marks partial text and masks key blocks across fields",async () => {
  worker = async () => ({cues:[{kind:"ocr",at_ms:0,text:"🎥".repeat(16)},{kind:"ocr",at_ms:1000,text:"长".repeat(199990)}]});
  const id = (await save(mp4,{file_name:"示例.mp4",title:"-----BEGIN PRIVATE KEY-----",
    body:"ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567\n-----END PRIVATE KEY-----\n保留普通描述"})).id;
  const info = await state(id,"failed");
  expect(info.cues).toHaveLength(2);
  const record = ctx.db.stored(id)!;
  expect(record.body).toContain("保留普通描述");
  expect(record.body).toContain("🎥".repeat(16));
  expect(record.body).not.toContain("长");
  expect(record.body).not.toContain("ABCDEFG");
  expect(record.title).not.toContain("BEGIN PRIVATE KEY");
});

test("the nearest real observation drives playback even when the worker coalesces repeated OCR lines",async () => {
  for (const [i,sample] of contract.frame_observations.entries()) {
    const times = sample.frames.filter(([,text]) => text === "琥珀展台").map(([ms]) => ms);
    worker = async () => ({cues:[
      {kind:"ocr",at_ms:0,text:"琥珀展台\n临时雨棚",repeats_ms:[times.slice(1),[]]},
      {kind:"speech",at_ms:sample.at_ms,text:sample.speech},
      {kind:"speech",at_ms:22000,text:"临时雨棚"},
    ]});
    const item = await save(Buffer.concat([mp4,Buffer.from([i])]),{file_name:"sample.mp4"});
    const info = await state(item.id);
    expect(info.matches?.[0]?.frame_at_ms ?? null).toBe(sample.frame_at_ms);
    expect(info.matches?.some(m => m.phrase === "临时雨棚")).toBeFalsy();
    const read = (await agent("get?id="+item.id+"&level=detail")).item;
    expect(read.media.matches?.[0]?.frame_at_ms ?? null).toBe(sample.frame_at_ms);
    expect(read.body.match(/OCR 琥珀展台/g)).toHaveLength(1);
    expect(JSON.stringify(read)).not.toContain("repeats_ms");
  }
});

test("only explicitly linked, visible speech can corroborate a picture, and video uses the actual cue clocks",async () => {
  for (const sample of contract.shared_words) {
    const frame = {kind:"ocr" as const,at_ms:0,text:sample.picture};
    const spoken = {kind:"speech" as const,at_ms:sample.at_ms,text:sample.speech};
    if (sample.linked) {
      const anchor = fixture({source:"mac.audio",kind:"span",t_start:"2026-10-30T01:29:58+08:00",t_end:"2026-10-30T01:30:15+08:00",
        body:"[01:30:00] 对方：" + sample.speech,capture:{method:"asr"}});
      ctx.db.ingest([anchor]);
      expect(relatedSpeech(ctx.db,"picture",[frame],[anchor.id])[0]?.phrase ?? null).toBe(sample.match);
    } else {
      const frames = sample.repeat_ms ? [frame,{...frame,at_ms:sample.repeat_ms}] : [frame];
      const found = relatedSpeech(ctx.db,"movie",[...frames,spoken],[]).at(0);
      expect(found?.phrase ?? null).toBe(sample.match);
      if (found) expect(found.frame_at_ms).toBe(sample.repeat_ms ?? 0);
    }
  }
  const voice = fixture({source:"mac.audio",kind:"span",t_end:"2026-11-08T10:01:00+08:00",
    body:"[10:00:03] 对方：琥珀展台的入口还要加一盏灯。",capture:{method:"asr"}});
  ctx.db.ingest([voice]);
  const picture = await save(png,{attach_to:voice.id});
  const standalone = await save(Buffer.concat([png,Buffer.from("other")]));
  await state(picture.id);
  expect((await state(standalone.id)).matches).toBeUndefined();
  const read = (await agent("get?id="+picture.id+"&level=detail")).item;
  expect(read.media.matches).toEqual([{phrase:"琥珀展台",frame_at_ms:0,spoken_at:"2026-11-08T02:00:03.000Z",
    record_id:voice.id,version_id:voice.id,line_index:0}]);
  expect(JSON.stringify(read)).not.toContain("一盏灯");
  const hidden = fixture({source:"manual.correction",corrects:voice.id,sensitivity:"private",body:voice.body});
  ctx.db.ingest([hidden]);
  const after = (await agent("get?id="+picture.id+"&level=detail")).item.media;
  expect(after.matches).toBeUndefined();
  expect(after.attachments).toEqual([]);
  worker = async () => ({duration_ms:45000,cues:[
    {kind:"ocr",at_ms:11580,text:"琥珀展台\n西侧出口"},
    {kind:"speech",at_ms:13300,text:"前面是琥珀展台。"},
    {kind:"speech",at_ms:43000,text:"从西侧出口离开。"},
  ]});
  const video = await save(mp4,{file_name:"synthetic.mp4"});
  expect((await state(video.id)).matches).toEqual([{phrase:"琥珀展台",frame_at_ms:11580,
    record_id:video.id,speech_at_ms:13300}]);
});

test("get displays pending bytes only to the requesting agent and resolves duplicate and interrupted tickets",async () => {
  const first = await save();
  const duplicate = await begin(png,{},true);
  expect((await agent("get?id="+duplicate.id)).item.media).toEqual({
    id:duplicate.id,state:"saving",available:false,kind:"image",saved_bytes:0,size:png.length,
  });
  expect((await request("agent/get?tool=other&id="+duplicate.id,"GET",undefined,ctx.config.agentToken)).status).toBe(404);
  expect((await send(duplicate,png)).status).toBe(200);
  expect((await agent("get?id="+duplicate.id)).item.record_id).toBe(first.id);
  const interrupted = await begin(png,{},true);
  await server.stop(true);
  start();
  expect((await agent("get?id="+interrupted.id)).item.media).toMatchObject({state:"rejected",error:"interrupted"});
  expect((await send(interrupted,png)).status).toBe(404);
  expect(ctx.db.delete(first.id)).toBeTrue();
  expect((await request("agent/get?tool=codex&id="+duplicate.id,"GET",undefined,ctx.config.agentToken)).status).toBe(404);
});

test("waiting CLI and MCP selections do not consume the 32 live transfers or refuse a later photo",async () => {
  const queued = [];
  for (let n = 0; n < 33; n++)
    queued.push(await begin(mp4,{file_name:"clip.mp4",size:16 * CHUNK,channel:n % 2 ? "cli" : "mcp"},true));
  expect((await save(png,{},true)).state).toBe("processing");
  expect(vaultFiles()).toHaveLength(1);
  const slots = [];
  for (let n = 0; n < 32; n++) slots.push(await begin(png));
  const waiting = await begin(png,{},true);
  const busy = await send(waiting,png);
  expect(busy.status).toBe(429);
  expect(await busy.json()).toMatchObject({error:"import_busy",retry_after_s:expect.any(Number)});
  expect((await agent("get?id="+waiting.id)).item.media).toMatchObject({state:"saving",reason:"import_busy",saved_bytes:0});
  await request("media/upload/" + slots[0]!.upload,"DELETE",undefined,null);
  expect(await (await send(waiting,png)).json()).toMatchObject({duplicate:true});
  expect(ctx.db.db.prepare("SELECT blob FROM pending_media").all()).toHaveLength(0);
  expect((await agent("get?id="+queued[32]!.id)).item.media.saved_bytes).toBe(0);
});

async function fillEditWindow() {
  for (let i = 0; i < 20; i++) await save(Buffer.concat([png,Buffer.from([i])]),{},true);
  expect(ctx.db.db.prepare("SELECT id FROM imported_media").all()).toHaveLength(20);
}

test("the 21st edit waits, rechecks permissions and commits once, without exposing the private record",async () => {
  await fillEditWindow();
  const db = ctx.db.db;
  db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES('test-agent','合成工具','mac',x'00','2026-01-01','2026-01-01','agent',1)").run();
  // Exercise the real timer at the end of the shared ten-minute window.
  db.prepare("UPDATE agent_reads SET at=? WHERE kind='import'").run(new Date(Date.now()-599000).toISOString());
  const pending = await begin(png,{title:"第一次说明"},true);
  const pause = await send(pending,png);
  expect(pause.status).toBe(202);
  expect(await pause.json()).toEqual({id:pending.id,state:"saving",kind:"image",reason:"rate_limited",retry_after_s:1});
  expect((await agent("get?id="+pending.id)).item.media).toMatchObject({state:"saving",reason:"rate_limited",
    retry_after_s:1,available:false,saved_bytes:png.length});
  expect(ctx.db.stored(pending.id)).toBeNull();
  expect((await send(pending,png)).status).toBe(409);
  const duplicate = await begin(png,{title:"第二次说明"},true);
  expect((await send(duplicate,png)).status).toBe(202);
  const hidden = await begin(png,{sensitivity:"private",channel:"cli"},true);
  expect((await send(hidden,png)).status).toBe(202);
  const revoked = agentImport(ctx.db,"codex",{channel:"mcp",file_name:"temp.png",group_id:crypto.randomUUID(),size:png.length+1},
    "test-agent").body as {upload:string;id:string};
  expect((await send(revoked,Buffer.concat([png,Buffer.from([77])]))).status).toBe(202);
  db.prepare("DELETE FROM devices WHERE id='test-agent'").run();
  // Duplicate and app deliveries do not use the shared budget.
  expect((await save(Buffer.concat([png,Buffer.from([5])]),{},true)).duplicate).toBeTrue();
  expect(db.prepare("SELECT id FROM imported_media").all()).toHaveLength(20);
  for (let i=0; i<150 && db.prepare("SELECT 1 FROM pending_media").get(); i++) await Bun.sleep(20);
  expect(db.prepare("SELECT blob FROM pending_media").all()).toHaveLength(0);
  expect(db.prepare("SELECT id FROM imported_media").all()).toHaveLength(22);
  expect((await state(pending.id)).title).toBe("第一次说明");
  expect((await agent("get?id="+duplicate.id)).item.record_id).toBe(pending.id);
  expect((await agent("get?id="+hidden.id)).item.media).toEqual({id:hidden.id,state:"ready"});
  expect(importStatus(ctx.db,revoked.id,{tool:"codex",device:"test-agent"})?.media)
    .toMatchObject({state:"rejected",error:"import_unavailable"});
  expect(vaultFiles()).toHaveLength(22);
});

test("cancelling and restarting clean up rate-limited originals without acknowledging an import",async () => {
  await fillEditWindow();
  const first = await begin(png,{},true), second = await begin(png,{},true);
  expect((await send(first,png)).status).toBe(202);
  expect((await send(second,png)).status).toBe(202);
  expect(vaultFiles()).toHaveLength(22);
  expect((await request("media/upload/"+first.upload,"DELETE",undefined,null)).status).toBe(200);
  expect(vaultFiles()).toHaveLength(21);
  await server.stop(true);
  start();
  for (const item of [first,second])
    expect((await agent("get?id="+item.id)).item.media).toMatchObject({state:"rejected",error:"interrupted"});
  expect(vaultFiles()).toHaveLength(20);
  expect(ctx.db.db.prepare("SELECT blob FROM pending_media").all()).toHaveLength(0);
});

test("real agent CLI and MCP import the same local file and query one saved record",async () => {
  const {mkdtempSync,rmSync} = await import("node:fs");
  const home = mkdtempSync(join(ctx.dir,"../tacit-selection-"));
  // MCP only grants automatic access to a project, never to the user's home directory.
  const folder = join(home,"project");
  try {
    mkdirSync(folder);
    const name = "虚构图片.png", path = join(folder,name);
    writeFileSync(path,png);
    const run = async (args:string[],input = "") => {
      const env = {PATH:process.env.PATH,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
        TACIT_CWD:folder,RA_PORT:String(server.port),RA_DATA_DIR:ctx.dir,RA_HUB_MODE:"mac"};
      const child = Bun.spawn([process.execPath,process.platform === "win32" ? "--config=NUL" : "--config=/dev/null",
        "--no-env-file",join(import.meta.dir,"../src/cli.ts"),...args],{cwd:folder,env,stdin:new TextEncoder().encode(input),
        stdout:"pipe",stderr:"pipe"});
      const [out,err,code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(out).not.toContain(folder);
      return JSON.parse(out);
    };
    const cli = await run(["agent","import",name,"--title","展馆资料","--ref","board:01"]);
    const item = cli.items[0];
    expect(item).toMatchObject({duplicate:false,state:"processing",kind:"image"});
    await state(item.id);
    const mcp = await run(["mcp","--tool","cli"],JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",
      params:{name:"history_import",arguments:{files:[path],tags:["合成样例"]}}}) + "\n");
    expect(JSON.parse(mcp.result.content[0].text).items[0]).toMatchObject({duplicate:true,state:"ready",id:item.id});
    const scoped = await run(["agent","search","展台入口","--media","image"]);
    expect(scoped.records).toEqual([]);
    const result = await run(["agent","search","展台入口","--media","image","--all"]);
    expect(result.records[0].id).toBe("v:" + item.id);
    const details = await run(["agent","get",result.records[0].id,"--level","detail"]);
    expect(details.item.media.available).toBeTrue();
    expect(vaultFiles()).toHaveLength(1);
    expect(ctx.db.delete(item.id)).toBeTrue();
    expect(readFileSync(path)).toEqual(png);
    const movie = join(folder,"虚构演示.mp4");
    writeFileSync(movie,Buffer.concat([mp4,Buffer.alloc(16 * CHUNK)]));
    for (const mode of ["cli","mcp"]) {
      const receipt = mode === "cli" ? await run(["agent","import",movie]) :
        JSON.parse((await run(["mcp","--tool","cli"],JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",
          params:{name:"history_import",arguments:{files:[movie]}}}) + "\n")).result.content[0].text);
      const pending = receipt.items[0];
      expect(pending).toMatchObject({kind:"video",state:"saving"});
      expect(Object.keys(pending).sort()).toEqual(["id","kind","state"]);
      for (let n=0;n<80;n++) {
        const result = await run(["agent","get",pending.id]);
        if (result.item.media.state === "ready") break;
        expect(["saving","processing"]).toContain(result.item.media.state);
        await Bun.sleep(35);
      }
      expect((await run(["agent","get",pending.id])).item.media.available).toBeTrue();
    }
    expect(vaultFiles()).toHaveLength(1);
    const privateReceipt = (await run(["agent","import",name,"--private"])).items[0];
    expect(Object.keys(privateReceipt).sort()).toEqual(["id","kind","state"]);
    const check = (await run(["agent","get",privateReceipt.id,"--level","detail"])).item;
    expect(Object.keys(check.media).sort()).toEqual(["id","state"]);
    expect(JSON.stringify(check)).not.toContain("琥珀展台入口");
  } finally { rmSync(home,{recursive:true,force:true}); }
},20_000);

test("an encrypted database backup retains text, excludes originals and can reconnect a reselected source",async () => {
  const home = join(ctx.dir,"primary-computer"), key = crypto.randomUUID().replaceAll("-","");
  const bundle = join(ctx.dir,"backup.tacitbackup"), target = join(ctx.dir,"other-computer");
  await server.stop(true);
  ctx.db.close();
  mkdirSync(home);
  ctx.dir = home;
  ctx.db = new HubDB(join(home,"history.db"),key);
  start();
  const primary = await save(png,{body:"入口照明补充说明"});
  await state(primary.id);
  await server.stop(true);
  ctx.db.close();
  const manifest = createBackup(home,bundle,key);
  expect(manifest.files.map(file => file.path)).toContain("history.db");
  expect(readdirSync(bundle,{recursive:true,encoding:"utf8"}).some(name => name.endsWith(".tmedia"))).toBeFalse();
  restoreBackup(bundle,target,key);
  ctx.dir = target;
  ctx.db = new HubDB(join(target,"history.db"),key);
  start();
  expect(mediaDetails(ctx.db,primary.id)[0]).toMatchObject({available:false,state:"ready"});
  expect((await agent("get?id=" + primary.id + "&level=detail")).item.body).toContain("琥珀展台入口");
  let complete!: (value:unknown) => void;
  const job = new Promise(resolve => { complete = resolve; });
  worker = async () => job;
  try {
    expect(await save(png)).toMatchObject({id:primary.id,duplicate:true,state:"processing"});
    expect(ctx.db.effective(primary.id)?.context?.extra?.media_state).toBe("processing");
  } finally { complete({cues:[{kind:"ocr",at_ms:0,text:"琥珀展台入口"}]}); }
  expect((await state(primary.id)).available).toBeTrue();
  const source = new HubDB(join(home,"history.db"),key);
  try {
    expect(mediaDetails(source,primary.id)[0]?.available).toBeTrue();
  } finally { source.close(); }
});

test("desktop restore to a new key preserves media identity, versions, visibility and tombstones",async () => {
  const home = join(ctx.dir,"old"), target = join(ctx.dir,"new"), bundle = join(ctx.dir,"move.tacitbackup");
  const key = () => crypto.randomUUID().replaceAll("-","") + crypto.randomUUID().replaceAll("-","");
  const oldKey = key(), newKey = key();
  await server.stop(true);
  ctx.db.close();
  mkdirSync(home);
  ctx.dir = home;
  ctx.db = new HubDB(join(home,"history.db"),oldKey);
  start();
  const common = {source_ref:"board:218"};
  const first = await save(png,{...common,title:"原始批注",tags:["蓝棚"]});
  const hidden = await save(png,{...common,sensitivity:"private"});
  const deleted = await save(mp4,{file_name:"example.mp4"});
  await state(first.id); await state(hidden.id); await state(deleted.id);
  expect(ctx.db.delete(deleted.id)).toBeTrue();
  await server.stop(true); ctx.db.close();
  createBackup(home,bundle,oldKey);
  mkdirSync(target);
  const prior = process.env.RA_DB_KEY;
  try {
    process.env.RA_DB_KEY = newKey;
    restoreDesktopBackup(bundle,target,undefined,oldKey,"database",{liveDir:undefined});
  } finally {
    if (prior === undefined) delete process.env.RA_DB_KEY;
    else process.env.RA_DB_KEY = prior;
  }
  ctx.dir = target;
  ctx.db = new HubDB(join(target,"history.db"),newKey);
  start();
  expect(mediaDetails(ctx.db,first.id)[0]!.available).toBeFalse();
  expect(await save(png,{title:"再次选择"},true)).toMatchObject({id:first.id,duplicate:true});
  expect(await state(first.id)).toMatchObject({title:"原始批注",tags:["蓝棚"],available:true});
  expect(mediaDetails(ctx.db,hidden.id)[0]!.available).toBeFalse();
  expect(Buffer.from(await (await request("media/" + first.id + "/original")).arrayBuffer())).toEqual(png);
  // A whole-machine transfer can leave a ciphertext file of the right size
  // at the right path. The new library cannot play it under the old key.
  const name = original(ctx.db,hidden.id)!.blob + ".tmedia";
  copyFileSync(join(home,"imported-media",name),join(target,"imported-media",name));
  expect(mediaDetails(ctx.db,hidden.id)[0]!.available).toBeFalse();
  expect(await save(png,{sensitivity:"private"})).toMatchObject({id:hidden.id,duplicate:true});
  await state(hidden.id);
  expect(Buffer.from(await (await request("media/" + hidden.id + "/original")).arrayBuffer())).toEqual(png);
  const next = await save(Buffer.concat([png,Buffer.from("next")]),common);
  expect(mediaDetails(ctx.db,next.id)[0]!.versions).toEqual([first.id]);
  const again = await send(await begin(mp4,{file_name:"renamed.mp4"}),mp4);
  expect(again.status).toBe(400);
  expect(await again.json()).toMatchObject({error:"deleted"});
  expect(vaultFiles()).toHaveLength(3);
},15_000);

test("a partial video retry replaces only its successful track in the text, timings and index",async () => {
  const frame = {kind:"ocr" as const,...contract.partial_retry.ocr};
  const speech = {kind:"speech" as const,...contract.partial_retry.speech};
  const replacement = {...speech,text:"物料到齐"};
  worker = async () => ({partial:true,cues:[frame]});
  const {id} = await save(mp4,{file_name:"example.mp4",body:"手写说明"});
  await state(id,"failed");
  for (const [fresh,expected] of [[[speech],[frame,speech]], [[frame],[frame,speech]], [[replacement],[frame,replacement]]] as const) {
    worker = async () => ({partial:true,cues:fresh});
    expect((await request("media/" + id + "/retry","POST")).status).toBe(200);
    const info = await state(id,"failed");
    expect(info.cues).toEqual([...expected]);
    for (const cue of expected) expect(ctx.db.list(new URLSearchParams({q:cue.text.slice(0,4)})).records).toHaveLength(1);
    expect(ctx.db.stored(id)?.body.startsWith("手写说明")).toBeTrue();
    ctx.db.checkRecordSearchIndex();
  }
  expect(ctx.db.list(new URLSearchParams({q:"雨棚"})).records).toHaveLength(0);
  for (const failed of [frame,replacement]) {
    // A worker can emit a prefix before a decoder fails. It must not replace
    // the complete result of that track from a previous attempt.
    worker = async () => ({partial:true,failed_tracks:[failed.kind],cues:[{...failed,text:"只读到开头"}]});
    expect((await request("media/" + id + "/retry","POST")).status).toBe(200);
    expect((await state(id,"failed")).cues).toEqual([frame,replacement]);
    expect(ctx.db.list(new URLSearchParams({q:"只读到开头"})).records).toHaveLength(0);
  }
  worker = async () => ({cues:[frame,replacement]});
  expect((await request("media/" + id + "/retry","POST")).status).toBe(200);
  expect((await state(id)).cues).toEqual([frame,replacement]);
});

test("reselecting the original retires an interrupted copy after the new bytes commit",async () => {
  const primary = await save(png);
  await state(primary.id);
  const old = vaultFiles()[0]!;
  writeFileSync(old,Buffer.from("truncated"));
  expect(mediaDetails(ctx.db,primary.id)[0]?.available).toBeFalse();
  expect(await save(png)).toMatchObject({id:primary.id,duplicate:true});
  expect((await state(primary.id)).available).toBeTrue();
  expect(vaultFiles()).toHaveLength(1);
  expect(vaultFiles()).not.toContain(old);
  expect(ctx.db.db.prepare("SELECT blob FROM retired_media").all()).toEqual([]);
});

test("portable text exports restore searchable history without packaging, claiming or fetching originals",async () => {
  const normal = await save(png,{body:"入口照明补充说明",tags:["留展"]});
  const hidden = await save(mp4,{file_name:"hidden.mp4",sensitivity:"private"});
  await state(normal.id); await state(hidden.id);
  const target = join(ctx.dir,"export");
  mkdirSync(target);
  const bundle = await writeUserExport(ctx.db.db,target,false);
  const rows = readFileSync(join(bundle.path,"records.jsonl"),"utf8");
  expect(rows).toContain("琥珀展台入口");
  expect(rows).not.toContain(hidden.id);
  expect(rows).not.toContain(original(ctx.db,normal.id)!.blob);
  expect(rows).not.toContain(png.toString("base64"));
  const destination = setup();
  try {
    const restore = () => readUserExport(bundle.path,destination.dir,destination.config.dbKey);
    expect(await restore()).toMatchObject({imported:1,rejected:0});
    expect(mediaDetails(destination.db,normal.id)[0]).toMatchObject({kind:"image",available:false,tags:["留展"]});
    expect(destination.db.list(new URLSearchParams("q=留展")).records.map(r => r.id)).toEqual([normal.id]);
    expect(destination.db.effective(normal.id)?.body).toContain("琥珀展台入口");
    expect(await restore()).toMatchObject({skipped:1,rejected:0});
    expect(destination.db.delete(normal.id)).toBeTrue();
    expect(await restore()).toMatchObject({skipped:1,rejected:0});
    expect(mediaDetails(destination.db,normal.id)).toEqual([]);
    expect(mediaDetails(ctx.db,normal.id)[0]!.available).toBeTrue();
  } finally { destination.cleanup(); }
});

test("native player leases are read-only, scoped to one item and revoked on close",async () => {
  const {id} = await save();
  const play = "media/" + id + "/play";
  expect((await request(play,"POST",{},ctx.config.agentToken)).status).toBe(403);
  const {url} = await (await request(play,"POST")).json();
  expect(url).not.toContain(ctx.config.token);
  expect((await fetch(url,{method:"POST"})).status).toBe(404);
  expect((await fetch(url,{headers:{Origin:"https://example.invalid"}})).status).toBe(404);
  expect(Buffer.from(await (await fetch(url)).arrayBuffer())).toEqual(png);
  expect((await request(play,"DELETE")).status).toBe(200);
  expect((await fetch(url)).status).toBe(404);
});
