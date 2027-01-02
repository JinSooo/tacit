import { test,expect } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes,randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import { historyImport } from "../src/devices/history-import.ts";
import { HubDB } from "../src/db.ts";
import { createBackup } from "../src/backup.ts";
import { listBackupPoints } from "../src/incremental-backup.ts";
import { restoreSegmentSnapshot,segmentLedgerHead } from "../src/segment-delete-sync-backup.ts";
import { writeUserExport } from "../src/export/write.ts";
import { readUserExport } from "../src/export/read.ts";
import { bindCutVerifier } from "../src/segment-cut-replay.ts";
import { actor,lab } from "./segment-delete-fixture.ts";

test("SegmentDeleteSync S04 full, incremental, frozen and export cannot publish a stale recording",async () => {
  const x = lab({public:true}), dir = mkdtempSync(join(tmpdir(),"cut-snapshot-"));
  const full = join(dir,"full"), frozen = join(dir,"snapshot.db");
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    const session = randomUUID(), snapshot = "a".repeat(64);
    x.sql.prepare("INSERT INTO history_import_sessions VALUES(?,?,?,?,?,?,?,?,?)")
      .run(session,actor,"lab",snapshot,"[]","test",x.clock.now+1000,"test",0);
    for (const id of [x.ids.m,x.ids.a,x.ids.c]) x.sql.prepare("INSERT INTO history_import_ids VALUES(?,?,?)").run(session,id,id);
    const root = join(dir,"master");
    writeFileSync(root,randomBytes(32),{mode:0o600});
    const env = {PATH:process.env.PATH,HOME:dir,CFFIXED_USER_HOME:dir,RA_DATA_DIR:x.dir,RA_SECRET_BACKEND:"sealed-file",
      RA_MASTER_KEY_FILE:root,RA_HUB_MODE:"mac",RA_PORT:"0",RA_LAN_PORT:"0",BUN_INSTALL_AUTO:"disable"};
    const cli = (...args:string[]) => {
      const run = Bun.spawnSync([process.execPath,join(import.meta.dir,"../src/cli.ts"),...args],
        {env,stdin:Buffer.from(x.secret+"\n")});
      if (run.exitCode) throw Error(run.stderr.toString().slice(-350));
      return run.stdout.toString();
    };
    cli("keys","import-db-key");
    createBackup(x.dir,full,x.secret);
    copyFileSync(x.file,frozen);
    const {path,error} = JSON.parse(cli("backup","save","--data-dir",x.dir,"--output",dir));
    expect(error).toBeUndefined();
    const point = listBackupPoints(path)[0].id!;
    expect(point).toBeTruthy();
    const exported = await writeUserExport(x.sql,dir,true);
    const old = segmentLedgerHead(x.db,x.hooks.keys);
    const committed = x.commit();
    const head = segmentLedgerHead(x.db,x.hooks.keys);
    const auth = {live:x.db,keys:x.hooks.keys,latest:()=>head};
    const source = {kind:"full" as const,path:full};
    const blocked = join(dir,"blocked.db");
    let calls = 0;
    for (const latest of [()=>null,()=>old,()=>({...head,hub:"unrelated"}),()=>++calls===1 ? head : old]) {
      expect(()=>restoreSegmentSnapshot(source,blocked,x.secret,{...auth,latest})).toThrow();
      expect(existsSync(blocked)).toBe(false);
    }
    expect(calls).toBe(2);
    expect(()=>restoreSegmentSnapshot(source,blocked,x.secret,{...auth,keys:{...auth.keys,read:()=>undefined}})).toThrow();
    expect(existsSync(blocked)).toBe(false);
    const frozenInput = {kind:"frozen" as const,path:frozen,session,snapshot,withdrawalHead:0};
    for (const input of [source,{kind:"incremental" as const,path,point},frozenInput]) {
      const output = join(dir,input.kind+".db");
      expect(restoreSegmentSnapshot(input,output,x.secret,auth)).toBe(1);
      const reopened = new HubDB(output,x.secret,{fileMustExist:true});
      try {
        bindCutVerifier(reopened,auth);
        for (const id of [x.ids.m,x.ids.a,x.ids.c]) expect(reopened.stored(id)).toBeNull();
        for (const f of committed.fragments) expect(reopened.stored(f.new_id)?.body).toBe(x.db.stored(f.new_id)?.body);
        expect(reopened.stored(x.ids.n)).toBeTruthy();
        const replay = {...x.records[0],id:ulid(),source_ref:ulid()};
        expect(reopened.ingest([replay]).accepted).toBe(0);
        expect(reopened.stored(replay.id)).toBeNull();
        expect(reopened.db.prepare("SELECT count(*) FROM device_changes WHERE kind='delete'").pluck().get()).toBe(0);
        console.log("SegmentDeleteSync S04",input.kind,"reopened seq=1 old=0 retained=4 replay=0");
      } finally { reopened.close(); }
    }
    const imported = await readUserExport(exported.path,x.dir,x.secret,{...auth,resolve:()=>({owner:actor})});
    expect(imported.imported).toBe(0);
    const before = new HubDB(frozen,x.secret,{fileMustExist:true,frozen:true});
    try { expect(before.stored(x.ids.m)).toBeTruthy(); } finally { before.close(); }
    const changes = () => historyImport(x.db,actor,"lab",x.clock.now,"history.import.changes",
      {session_id:session,after:0,distill_exclusions:true});
    expect(changes().status).toBe(409);
    expect(()=>restoreSegmentSnapshot({...frozenInput,withdrawalHead:1},frozen,x.secret,auth)).toThrow();
    expect(restoreSegmentSnapshot(frozenInput,frozen,x.secret,auth)).toBe(1);
    expect(changes().body).toMatchObject({more:false,changes:[]});
    const updated = new HubDB(frozen,x.secret,{fileMustExist:true,frozen:true});
    try { expect(updated.stored(x.ids.m)).toBeNull(); } finally { updated.close(); }
    x.sql.transaction(() => x.db.withdrawHistoryPrivacy(x.ids.n,x.db.stored(x.ids.n)!)).immediate();
    for (const input of [source,{kind:"incremental" as const,path,point}]) {
      expect(() => restoreSegmentSnapshot(input,blocked,x.secret,auth)).toThrow("backup_revocation_unverified");
      expect(existsSync(blocked)).toBe(false);
    }
  } finally { x.cleanup(); rmSync(dir,{recursive:true,force:true}); }
},30000);
