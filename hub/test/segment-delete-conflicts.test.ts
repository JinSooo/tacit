import { test,expect } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import data from "../../schema/fixtures/segment-delete.json";
import { actor, at, lab, saveDay } from "./segment-delete-fixture.ts";
import { fixture } from "./helpers.ts";

for (const name of [...data.conflicts,"downgrade","cancel","unprepared","quota","sharedVoiceKey"]) {
  test("SegmentDeleteHub H03 "+name,() => {
    const x = lab();
    try {
      const {sql,req,ids,mapping,hooks,db} = x;
      const p = x.preview();
      const root = mapping.linked[0]!;
      switch (name) {
        case "expired": x.clock.now += 300000; break;
        case "memberAdded": {
          const extra = fixture();
          expect(db.ingest([extra]).accepted).toBe(1);
          saveDay(db,{...req,members:[...req.members,extra.id]}); break;
        }
        case "startMoved": saveDay(db,{...req,start:at(1000)}); break;
        case "newCorrection":
          expect(db.ingest([fixture({source:"manual.correction",corrects:ids.n,t_start:at(8000000)})]).accepted).toBe(1); break;
        case "unmappedCorrection":
          expect(db.ingest([fixture({source:"manual.correction",corrects:ids.c,body:"无法定位",t_start:at(8000000)})]).accepted).toBe(1);
          root.revision = db.effective(ids.m!)!.id; break;
        case "sharedVoiceKey":
          expect(db.ingest([{...x.records[1]!,id:ulid(),source_ref:x.records[0]!.source_ref}]).accepted).toBe(1);
          break;
        case "fileChanged": root.manifest = ulid(); break;
        case "aliasChanged": sql.prepare("INSERT INTO conversation_participant_aliases VALUES(?,?,?,?,0)")
          .run("root:"+ids.a,"1","纸鸟",ulid()); break;
        case "changedOwner": root.owner = "other"; break;
        case "nonceReusedWithOtherBody": req.selection = [2900000,3000000]; break;
        case "staleGeneration": root.generation++; break;
        case "downgrade": hooks.authorize = () => false; break;
        case "cancel": expect(x.service.cancel(actor,req.op).state).toBe("cancelled"); break;
        case "unprepared": hooks.prepared = (_,__,r) => r.owner === actor; break;
        case "quota": hooks.reserve = () => false; break;
        default: throw new Error(name);
      }
      const status = name === "downgrade" ? 403 : name === "quota" ? 429 : 409;
      expect(() => x.commit(p)).toThrow(expect.objectContaining({status}));
      expect(db.stored(ids.a!)).toBeTruthy();
      expect(sql.prepare("SELECT count(*) FROM tombstones").pluck().get()).toBe(0);
      expect(x.keys.size).toBe(0);
      if (name === "expired") expect(x.service.status(actor,req.op).state).toBe("expired");
    } finally { x.cleanup(); }
  });
}

test("SegmentDeleteHub H03 two independent writers race for one receipt and one quota charge",async () => {
  const x = lab(), workers:Worker[] = [];
  try {
    const preview = x.preview();
    expect(() => x.service.preview(actor,{...x.req,op:ulid()})).toThrow("busy");
    const gate = new Int32Array(new SharedArrayBuffer(4));
    let ready = 0;
    const run = () => new Promise((resolve,reject) => {
      const worker = new Worker(new URL("./segment-delete-worker.ts",import.meta.url).href);
      workers.push(worker);
      worker.onerror = reject;
      worker.onmessage = e => {
        if (e.data !== "ready") return resolve(e.data);
        if (++ready === 2) { Atomics.store(gate,0,1); Atomics.notify(gate,0); }
      };
      worker.postMessage({file:x.file,secret:x.secret,actor,request:x.req,preview,scene:x.mapping,
        key:x.hooks.planKey,now:x.clock.now,signal:gate.buffer});
    });
    const results = await Promise.all([run(),run()]);
    expect(results[0]).toEqual(results[1]);
    expect(x.sql.prepare("SELECT count(*) FROM cut_fragments").pluck().get()).toBe(4);
    expect(x.sql.prepare("SELECT count(*) FROM security_audit WHERE action='remote.delete'").pluck().get()).toBe(1);
    x.hooks.authorize = () => false;
    expect(() => x.commit(preview)).toThrow("forbidden");
  } finally { for (const w of workers) w.terminate(); x.cleanup(); }
},15000);
