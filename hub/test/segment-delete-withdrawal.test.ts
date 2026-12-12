import { expect, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { AudioStore } from "../src/audio.ts";
import { enqueueAgentAudit,flushAgentAudit } from "../src/agent-audit.ts";
import { AgentReads } from "../src/agent.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { setConversationRelisten } from "../src/conversation-relisten.ts";
import { conversationsIn, saveSummary, storedSummary } from "../src/conversations.ts";
import { projectionHead, projectionInvalidationSince } from "../src/devices/projection-store.ts";
import { historyImport } from "../src/devices/history-import.ts";
import { enqueueRepairedAndroidDeletions } from "../src/devices/summary-exclusions.ts";
import { DistillStore } from "../src/distill/store.ts";
import { QuoteMarks } from "../src/quote-marks.ts";
import { contentRevision, RuntimeLog } from "../src/runtime-log.ts";
import { actor, at, lab, saveDay } from "./segment-delete-fixture.ts";
import { fixture,seedVoiceprint } from "./helpers.ts";

test("SegmentDeleteHub H06 withdraw citations, cross-day summaries, aliases, voice, audit, model and AI cursor",() => {
  const x = lab({public:true,rich:true});
  try {
    const {db,sql,ids,req,records} = x;
    const a = records[1]!, marker = "薄荷蜜罐", base = Date.parse(at(0));
    for (const [i,r] of records.slice(0,2).entries()) sql.prepare(
      "INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,?,?,?,?,'view')")
      .run(r.device,"Synthetic",r.source.split(".")[0],Buffer.of(i+1),at(0),at(0));
    const other = fixture({...a,id:ulid(),source_ref:"unrelated",body:"保留另一场",t_start:at(3600000000),t_end:at(3610000000)});
    expect(db.ingest([other]).accepted).toBe(1);
    const alias = {v:1,record_id:a.id,revision_id:a.id,line_index:1,alias_revision:ulid(),expected_alias_revision:null,name:"纸鸟"};
    expect(setParticipantAlias(db,alias).status).toBe(200);
    const listener = {platform:"android",device:a.device};
    const relisten = {record_id:a.id,revision_id:a.id,batch_id:ulid(),
      lines:[{line_index:0,original_text:"竹篮装好。",replacement:marker}]};
    expect(setConversationRelisten(db,relisten,listener).status).toBe(200);
    const summary = {title:marker,summary:marker,points:[marker],point_sources:[[{record_id:a.id,revision_id:a.id,line_index:1}]]};
    const group = conversationsIn(db,base,base+6000,a.device)[0]!;
    expect(saveSummary(db,group,summary)).toBe(true);
    expect(storedSummary(db,group)?.point_sources).toEqual(summary.point_sources);
    const marks = new QuoteMarks(db), start = a.body.indexOf(marker);
    marks.set({record_id:a.id,version_id:a.id,start,end:start+marker.length,marked:true});
    expect(marks.list({}).marks.length).toBe(1);
    const audio = new AudioStore(db);
    const vector = [1,...Array(511).fill(0)];
    const voice = {device:actor,conversation_ref:"old-m",t_start:at(0),t_end:at(6000000),
      speakers:[{local:"S1",track:"mic",seconds:120,centroid:vector}]};
    const speaker = audio.embeddings(voice).speakers[0]!;
    const request = (audio.sync(actor).sample_requests as {id:string}[])[0]!;
    audio.uploadSamples({request_id:request.id,clips:[{mime:"audio/wav",data:"YWJj"}]});
    seedVoiceprint(db,{vector,threshold:0.5});
    const store = new DistillStore(db);
    store.upsertProject({id:"project",name:"合成",keys:{repos:[],hosts:[],chats:[]},brief:marker});
    store.upsertThread({id:"thread",title:marker,status:"active",project_id:"project",brief:marker});
    store.createFrame({id:"frame",key:"audio:test",record_ids:[a.id],t_start_ms:base,t_end_ms:base+6000,chars:6,private:0,status:"new"});
    store.assign("frame","thread","user",1);
    store.writeFact({id:"fact",kind:"decision",text:marker,origin:"user",thread_id:"thread",project_id:"project",
      valid_at:at(0),created_at:at(0),evidence:[a.id]});
    saveDay(db,req,marker);
    const next = new Date(Date.parse(req.date)+86400000).toISOString().slice(0,10);
    saveDay(db,{...req,date:next},marker);
    store.setState("timeline_corrections:"+next,{s1:{description:marker,record_ids:[a.id],revision:1}});
    store.setState("now",{brief:marker,detail:{threads:[]}});
    const log = new RuntimeLog(db), model = ulid(), context = ulid();
    const observer = log.begin(model,{system:"合成",prompt:marker,tier:"minute",schema:{type:"object"}},
      {provider:"openai-compatible",model:"synthetic"});
    log.context(context,marker,[a.id],contentRevision(db));
    const reads = new AgentReads(db);
    const page = (cursor?:string) => reads.read("get",new URLSearchParams({id:a.id,tool:"codex",level:"detail",...cursor ? {cursor}: {}}));
    const cursor = (page().body as {next_cursor:string}).next_cursor;
    expect(cursor).toBeTruthy();
    expect(page(cursor).status).toBe(200);
    reads.read("search",new URLSearchParams({tool:"codex",q:marker}));
    const search = () => db.list(new URLSearchParams({q:marker})).records.map(r => r.id);
    expect(search()).toContain(a.id);
    const pending = ulid();
    sql.transaction(() => enqueueAgentAudit(db,[pending,new Date().toISOString(),"codex","search",
      JSON.stringify({q:marker}),"[]",0,1]))();
    sql.prepare("INSERT INTO relay_receipts VALUES(?,?,?,?,?,?)").run("lab","up","old","hash",marker,1);
    const session_id = crypto.randomUUID();
    sql.prepare("INSERT INTO history_import_sessions VALUES(?,?,?,?,?,?,?,NULL,0)")
      .run(session_id,actor,"lab","snapshot","[]",at(0),x.clock.now+10000);
    sql.prepare("INSERT INTO history_import_ids VALUES(?,?,?)").run(session_id,ids.m,ids.m);
    const head = projectionHead(sql);
    const receipt = x.commit();
    flushAgentAudit(db);
    expect(sql.prepare("SELECT args FROM agent_reads WHERE id=?").pluck().get(pending)).toBe("{}");
    expect(sql.prepare("SELECT 1 FROM relay_receipts").get()).toBeUndefined();
    expect(sql.prepare("SELECT 1 FROM history_import_changes WHERE kind='deleted'").get()).toBeUndefined();
    expect(historyImport(db,actor,"lab",x.clock.now,"history.import.changes",{session_id,after:0}))
      .toEqual({status:409,body:{error:"needs_review"}});
    expect(search()).toEqual([ids.n!]);
    expect(db.stored(other.id)?.body).toBe(other.body);
    expect(page(cursor).status).toBe(404);
    expect(marks.list({}).marks).toHaveLength(0);
    expect(setParticipantAlias(db,alias).status).toBe(409);
    expect(setConversationRelisten(db,relisten,listener).status).toBe(409);
    expect(saveSummary(db,group,summary)).toBe(false);
    expect(storedSummary(db,group)).toBeNull();
    expect(() => observer.request("api",{prompt:marker})).toThrow();
    observer.response(marker);
    for (const id of [model,context]) expect(log.detail(id)).toMatchObject({content_state:"deleted",request:null});
    expect(JSON.stringify(sql.prepare("SELECT * FROM runtime_calls").all())).not.toContain(marker);
    expect(sql.prepare("SELECT 1 FROM agent_reads WHERE json_type(args,'$.q') IS NOT NULL").get()).toBeUndefined();
    for (const day of [req.date,next]) expect(store.day(day)).toMatchObject({brief:null,detail:null});
    expect(store.getState("timeline_corrections:"+next)).toBeNull();
    expect(store.getState("now")).toBeNull();
    expect(store.thread("thread")?.brief ?? null).toBeNull();
    expect(store.project("project")?.brief).toBeNull();
    expect(audio.speaker(speaker.speaker_id)).toBeUndefined();
    expect(audio.speaker("fixture-me")?.seconds).toBe(60);
    expect(audio.sync(actor).delete_conversations).toEqual([]);
    enqueueRepairedAndroidDeletions(sql,"android-bcdefghi",[a.device,"android-bcdefghi"]);
    for (const table of ["conversation_participant_aliases","sample_requests","voice_embeddings","voice_samples",
      "conversation_point_sources","conversation_relisten","facts","android_audio_deletions","device_changes"]) {
      expect([table,sql.prepare("SELECT count(*) FROM "+table).pluck().get()]).toEqual([table,0]);
    }
    const invalidation = projectionInvalidationSince(sql,head.seq);
    for (const id of [ids.a,ids.m,ids.c]) expect(invalidation.items?.some(i => i.kind === "record_gone" && i.id === id)).toBe(true);
    expect(receipt.delivery).toHaveLength(3);
    expect(db.ingest([x.correction]).duplicates).toBe(1);
  } finally { x.cleanup(); }
});
