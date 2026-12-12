import { randomBytes } from "node:crypto";
import { test, expect } from "bun:test";
import data from "../../schema/fixtures/segment-delete.json";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { AudioStore } from "../src/audio.ts";
import { HubDB } from "../src/db.ts";
import { historyImport } from "../src/devices/history-import.ts";
import { readUserExport } from "../src/export/read.ts";
import { writeUserExport } from "../src/export/write.ts";
import { fingerprint,normalizeTranscript } from "../src/segment-cut-marks.ts";
import { bindCutVerifier } from "../src/segment-cut-replay.ts";
import { actor,at,lab } from "./segment-delete-fixture.ts";

const detached = (r:RecordV1) => ({...r,id:ulid(),source_ref:ulid()});
test("SegmentDeleteHub H04 fixed protocol vector and conservative normalization",() => {
  const {raw,input,hmacSha256} = data.replay.vector;
  expect(normalizeTranscript(raw)).toBe(input[7]!);
  const key = Buffer.from(Array.from({length:32},(_,i) => i));
  expect(fingerprint(key,input[1]!,input[2]!,input[3]!,input[4]!,input[5]!,input[6]!,normalizeTranscript(raw)).toString("hex")).toBe(hmacSha256);
  expect(normalizeTranscript(" [09:01:03] 对方 2：e\u0301  A\r\n\r纸鸢：好！\t")).toBe("é  A\n\n纸鸢：好！");
  expect(normalizeTranscript("[29:99:99] 我：原样")).toBe("[29:99:99] 我：原样");
});

for (const item of data.replay.cases) test("SegmentDeleteHub H04 replay "+item.id,() => {
  const x = lab({short:item.base === "short"});
  try {
    const r = x.records[1]!, change = item.change;
    x.commit();
    const incoming = {...r,id:change.id ? ulid() : r.id,source_ref:change.ref ?? r.source_ref,
      body:change.text ?? r.body,device:change.device ?? r.device,
      ...(change.span ? {t_start:at(change.span[0]!),t_end:at(change.span[1]!)} : {})};
    if (change.origin !== null) x.hooks.resolve = () => ({owner:r.device,recording:{
      origin:change.origin ?? x.mapping.linked[1]!.origin,generation:x.mapping.linked[1]!.generation}});
    const result = x.db.ingest([incoming],incoming.device,"android");
    const decision = result.accepted ? "accept" : result.duplicates ? "duplicate" : result.rejected[0]?.errors[0];
    expect(decision).toBe(item.result);
    expect(!!x.db.stored(incoming.id)).toBe(item.result === "accept");
  } finally { x.cleanup(); }
});

test("SegmentDeleteHub H04 correction, one line, switched keys, reopened 90 days later, proof and receipts",() => {
  const x = lab({public:true});
  try {
    const {db,sql,hooks,keys,records} = x;
    const original = records[0]!, a = records[1]!;
    const other = new HubDB(x.file,x.secret);
    try {
      bindCutVerifier(other,hooks);
      const receipt = x.commit();
      const retry = () => other.ingest([detached(original)],actor,"mac",{verifyAudioDuplicate:true,fromRelay:true});
      expect(retry()).toMatchObject({accepted:0,duplicates:0,verified_duplicates:0,rejected:[{errors:["reject_replay"]}]});
      const oldCorrection = {...detached(original),body:x.correction.body};
      expect(db.ingest([oldCorrection]).rejected[0]?.errors).toEqual(["reject_replay"]);
      expect(db.ingest([{...detached(a),body:"薄荷蜜罐"}]).rejected[0]?.errors).toEqual(["needs_review"]);
      expect(db.ingest([{...detached(a),t_start:at(1),t_end:at(6000001)}]).rejected[0]?.errors).toEqual(["reject_replay"]);
      expect(db.ingest([{...detached(a),t_start:at(900000)}]).rejected[0]?.errors).toEqual(["needs_review"]);
      expect(db.ingest(receipt.fragments.map(f => {
        const {t_received,...wire} = db.stored(f.new_id)!;
        return wire;
      })).duplicates).toBe(4);
      hooks.resolve = () => ({owner:a.device,recording:{origin:x.mapping.linked[1]!.origin,generation:3}});
      expect(db.ingest([{...detached(a),body:"新识别的词"}]).rejected[0]?.errors).toEqual(["reject_replay"]);
      hooks.resolve = undefined;
      const one = keys.get(1)!;
      keys.set(1,randomBytes(32));
      expect(retry().rejected[0]?.errors).toEqual(["needs_review"]);
      keys.delete(1);
      expect(retry().rejected[0]?.errors).toEqual(["needs_review"]);
      keys.set(1,one);
      keys.set(2,randomBytes(32));
      expect(retry().rejected[0]?.errors).toEqual(["reject_replay"]);
      const marker = "蓝色纸船";
      const tags = sql.prepare("SELECT lower(hex(tag)) FROM cut_marks").pluck().all() as string[];
      expect(tags.length).toBeGreaterThan(3);
      for (const table of ["tombstones","cut_targets","cut_fragments","cut_delivery","cut_ops","cut_roots","operation_runs"]) {
        const serialized = JSON.stringify(sql.prepare("SELECT * FROM "+table).all());
        expect(serialized).not.toContain(marker);
        expect(serialized).not.toContain(original.source_ref!);
        expect(tags.some(tag => serialized.includes(tag))).toBe(false);
      }
      expect(JSON.stringify(receipt)).not.toContain(marker);
      expect(() => new AudioStore(db).embeddings({device:actor,conversation_ref:original.source_ref,t_start:at(0),t_end:at(6000000),
        speakers:[{local:"S1",track:"mic",seconds:10,centroid:[1,...Array(511).fill(0)]}]})).toThrow("对话已删除");
    } finally { other.close(); }
    db.close();
    x.clock.now += 91*86400000;
    const restored = new HubDB(x.file,x.secret,{screenTextClock:hooks.now});
    try {
      expect(restored.ingest([detached(original)]).rejected[0]?.errors).toEqual(["needs_review"]);
      bindCutVerifier(restored,hooks);
      expect(restored.ingest([detached(original)]).rejected[0]?.errors).toEqual(["reject_replay"]);
    } finally { restored.close(); }
  } finally { x.cleanup(); }
});

test("SegmentDeleteHub H04 file and authenticated history imports check before accepting a batch",async () => {
  const x = lab({public:true});
  try {
    const input = detached(x.records[0]!);
    const source = new HubDB(x.dir+"/input.db",randomBytes(32).toString("hex"));
    let path:string;
    try {
      expect(source.ingest([input]).accepted).toBe(1);
      path = (await writeUserExport(source.db,x.dir,true)).path;
    } finally { source.close(); }
    x.commit();
    const verify = {...x.hooks,resolve:() => ({owner:actor})};
    expect(await readUserExport(path,x.dir,x.secret,verify)).toEqual({imported:0,skipped:0,rejected:1});
    expect(x.db.stored(input.id)).toBeNull();
    const send = (op:string,body:Record<string,unknown>) => historyImport(x.db,"admin","lab",x.clock.now,"history.import."+op,body);
    const session = send("begin",{hub_id:"lab",snapshot_id:"a".repeat(64),identities:[{device:actor,kind:"mac",sources:["mac.audio"]}]});
    expect(session.status).toBe(200);
    const {session_id} = session.body as {session_id:string};
    const batch = (batch_number:number) => send("batch",{session_id,batch_number,records:[{...input,distill_excluded:false}]});
    expect(batch(1).body).toMatchObject({items:[{status:"rejected",code:"needs_review"}]});
    x.hooks.resolve = verify.resolve;
    expect(batch(2).body).toMatchObject({items:[{status:"rejected",code:"reject_replay"}]});
    expect(x.db.stored(input.id)).toBeNull();
  } finally { x.cleanup(); }
});
