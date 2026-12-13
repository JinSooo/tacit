import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import { createBackup, restoreBackup } from "../src/backup.ts";
import { HubDB } from "../src/db.ts";
import { exportHistory } from "../src/history-export.ts";
import { reconcileHistory } from "../src/history-reconcile.ts";
import { listBackupPoints, restoreDesktopBackup, saveIncrementalBackup } from "../src/incremental-backup.ts";
import { openSecretStore } from "../src/secrets/index.ts";
import { mirrorCutLedger, type CutRestore } from "../src/segment-cut-ledger-mirror.ts";
import { actor, lab } from "./segment-delete-fixture.ts";

function isolated(run: (x: ReturnType<typeof lab>, base: string) => void) {
  const base = mkdtempSync(join(tmpdir(), "cut-ledger-"));
  const x = lab({public:true});
  const master = join(base,"master");
  const env = { RA_SECRET_BACKEND:"sealed-file", RA_MASTER_KEY_FILE:master, RA_DATA_DIR:x.dir, LC_ALL:"zh_CN.UTF-8" };
  const prior = new Map(Object.keys(env).map(name => [name,process.env[name]]));
  try {
    writeFileSync(master, randomBytes(32), {mode:0o600});
    Object.assign(process.env,env);
    openSecretStore({dataDir:x.dir}).write("db-key",x.secret);
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run(x.hooks.keys.hub);
    run(x,base);
  } finally {
    for (const [name,value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    x.cleanup();
    rmSync(base,{recursive:true,force:true});
  }
}

const filename = "tacit-cut-ledger.json";
for (const kind of ["full","incremental","frozen"] as const) {
  test(`SegmentDeleteSync ${kind} checks the live ledger, mirror, missing head, hub, key and stale sequence before publication`, () => {
    isolated((x,base) => {
      const full = join(base,"full"), frozen = join(base,"history.db");
      const changes = [{id:ulid(),kind:"deleted" as const}];
      let path = "", point = "", mirror = join(base,filename);
      const save = () => {
        if (kind === "full") {
          rmSync(full,{recursive:true,force:true});
          createBackup(x.dir,full,x.secret);
        } else if (kind === "incremental") {
          const state = saveIncrementalBackup(x.dir,base)!;
          expect(state.error).toBeUndefined();
          path = state.path;
          point = listBackupPoints(path)[0]!.id!;
          mirror = join(path,filename);
        } else copyFileSync(x.file,frozen);
      };
      let target: string, file: string, original: Buffer | undefined;
      const attempt = (options: CutRestore = {}) => {
        target = join(base,randomUUID());
        file = kind === "frozen" ? frozen : join(target,"history.db");
        original = existsSync(file) ? readFileSync(file) : undefined;
        const context = {liveDir:undefined, keys:x.hooks.keys, ...options};
        if (kind === "full") return restoreBackup(full,target,x.secret,"database",context);
        if (kind === "frozen") return reconcileHistory(file,x.secret,changes,context);
        mkdirSync(target);
        openSecretStore({dataDir:target}).write("db-key",x.secret);
        return restoreDesktopBackup(path,target,point,x.secret,"database",context);
      };
      const blocked = (options?: CutRestore) => {
        expect(() => attempt(options)).toThrow("backup_cut_unverified");
        if (original) expect(readFileSync(file).equals(original)).toBe(true);
        else expect(existsSync(file)).toBe(false);
      };
      const checkResult = (cut: boolean) => {
        const reopened = new HubDB(file,x.secret,{fileMustExist:true,frozen:true});
        try {
          for (const id of [x.ids.m,x.ids.a,x.ids.c]) expect(!!reopened.stored(id)).toBe(!cut);
          expect(reopened.stored(x.ids.n)?.body).toBe(x.db.stored(x.ids.n)?.body);
          if (cut) {
            const retained = x.sql.prepare<[],{new_id:string}>("SELECT new_id FROM cut_fragments").all();
            expect(retained).toHaveLength(4);
            for (const {new_id} of retained) expect(reopened.stored(new_id)?.body).toBe(x.db.stored(new_id)?.body);
            expect(reopened.db.prepare("SELECT count(*) FROM device_changes WHERE kind='delete'").pluck().get()).toBe(0);
          }
        } finally { reopened.close(); }
      };
      save();
      expect(existsSync(mirror)).toBe(false);
      expect(attempt().warning).toBe("无法确认备份之后是否删除过对话片段");
      checkResult(false);
      if (kind === "full") expect(readFileSync(file!)).toEqual(readFileSync(join(full,"history.db")));
      if (kind === "frozen") expect(readFileSync(file!).equals(original!)).toBe(true);
      const session = randomUUID();
      if (kind === "frozen") {
        const snapshot = exportHistory(frozen,x.secret).snapshot_id;
        x.sql.prepare("INSERT INTO history_import_sessions VALUES(?,?,?,?,?,?,?,?,?)")
          .run(session,actor,"lab",snapshot,"[]","test",x.clock.now+1000,"test",0);
        for (const id of [x.ids.m,x.ids.a,x.ids.c]) x.sql.prepare("INSERT INTO history_import_ids VALUES(?,?,?)").run(session,id,id);
      }
      x.commit();
      const directory = kind === "incremental" ? path : base;
      expect(mirrorCutLedger(x.sql,directory,x.secret)).toBe(1);
      const proof = readFileSync(mirror);
      const signed = JSON.parse(proof.toString());
      expect(Object.keys(signed).sort()).toEqual(["hub","mac","ops","seq","versions"]);
      expect(signed).toMatchObject({hub:"lab",ops:[x.req.op],seq:1,versions:[1]});
      blocked(); // A newer mirror alone cannot reconstruct an earlier recording.
      writeFileSync(mirror,"invalid"); // the same-hub live ledger takes priority
      expect(attempt({liveDir:x.dir}).warning).toBeUndefined();
      checkResult(true);
      if (kind === "frozen") expect(x.sql.prepare("SELECT 1 FROM cut_history WHERE session_id=?").get(session)).toBeUndefined();
      writeFileSync(mirror,proof);
      save();
      expect(attempt().warning).toBeUndefined();
      checkResult(true);
      blocked({keys:{...x.hooks.keys,read:()=>undefined}});
      writeFileSync(mirror,JSON.stringify({...signed,seq:2}));
      blocked();
      rmSync(mirror);
      blocked();
      x.sql.prepare("UPDATE distill_state SET v=json_quote('other') WHERE k='device_hub_id'").run();
      x.sql.prepare("UPDATE cut_keys SET hub='other'").run();
      expect(mirrorCutLedger(x.sql,directory,x.secret)).toBe(1);
      blocked();
      x.sql.prepare("UPDATE distill_state SET v=json_quote('lab') WHERE k='device_hub_id'").run();
      x.sql.prepare("UPDATE cut_keys SET hub='lab'").run();
      // A second committed operation puts the package ahead of a genuinely authenticated old mirror.
      x.sql.prepare(`INSERT INTO cut_ops SELECT ?,actor,scope,state,expires,request_mac,plan_mac,commit_mac,2,deleted_count
        FROM cut_ops WHERE seq=1`).run(ulid());
      rmSync(mirror);
      save();
      writeFileSync(mirror,proof);
      blocked();
    });
  }, 30000);
}

test("SegmentDeleteSync failed mirror writes persist a pending sequence and retry on scheduled backup", () => {
  isolated((x,base) => {
    const first = saveIncrementalBackup(x.dir,base)!;
    x.commit();
    const file = join(first.path,filename);
    mkdirSync(file);
    const pending = () => x.sql.prepare("SELECT v FROM distill_state WHERE k='cut_mirror_pending'").pluck().get();
    const tomorrow = Date.now()+86401000;
    expect(saveIncrementalBackup(x.dir,undefined,true,new Date(tomorrow))?.error).toBeUndefined();
    expect(pending()).toBe("1");
    rmSync(file,{recursive:true});
    expect(saveIncrementalBackup(x.dir,undefined,true,new Date(tomorrow+86401000))?.error).toBeUndefined();
    expect(pending()).toBeUndefined();
    expect(JSON.parse(readFileSync(file,"utf8")).seq).toBe(1);
  });
},15000);

test("SegmentDeleteSync pre-cut libraries keep their encrypted bytes, receipts and old backup layout", () => {
  isolated((x,base) => {
    x.sql.exec("DELETE FROM distill_state WHERE k='device_hub_id'");
    for (const {name} of x.sql.prepare<[],{name:string}>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'cut_*'").all()) {
      x.sql.exec("DROP TABLE "+name);
    }
    const full = join(base,"legacy"), target = join(base,"restored");
    const before = readFileSync(x.file);
    const manifest = createBackup(x.dir,full,x.secret);
    expect(restoreBackup(full,target,x.secret)).toEqual(manifest);
    expect(readFileSync(join(target,"history.db"))).toEqual(before);
    const id = ulid();
    const frozen = join(base,"frozen.db");
    copyFileSync(x.file,frozen);
    expect(reconcileHistory(frozen,x.secret,[{id,kind:"deleted"}])).toEqual({items:[{id,status:"missing"}]});
    expect(readFileSync(frozen)).toEqual(before);
    const state = saveIncrementalBackup(x.dir,base)!;
    expect(state.error).toBeUndefined();
    expect(existsSync(join(state.path,filename))).toBe(false);
    expect(readFileSync(x.file)).toEqual(before);
    const point = listBackupPoints(state.path)[0]!.id!;
    const desktop = join(base,"desktop");
    mkdirSync(desktop);
    openSecretStore({dataDir:desktop}).write("db-key",x.secret);
    expect(restoreDesktopBackup(state.path,desktop,point,x.secret,"database")).toEqual(manifest.database);
    const reopened = new HubDB(join(desktop,"history.db"),x.secret,{fileMustExist:true,frozen:true});
    try {
      for (const id of Object.values(x.ids)) expect(reopened.stored(id)).toEqual(x.db.stored(id));
    } finally { reopened.close(); }
  });
},15000);
