import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyPrivate, inspectDatabase } from "./backup.ts";
import { HubDB } from "./db.ts";
import { projectionWithdrawal } from "./devices/projection-store.ts";
import { DistillStore } from "./distill/store.ts";
import { excludedDistillRoot, markDistillExclusions } from "./distill/segment-exclusion.ts";
import { replaceFile, syncDirectory } from "./file-operations.ts";
import { materializePoint } from "./incremental-backup.ts";
import { checkedKeys, mac, type CutKeys } from "./segment-cut-marks.ts";
import { bindCutVerifier, replayDecision } from "./segment-cut-replay.ts";
import { check } from "./segment-cut-range.ts";
import { participantScope } from "./conversation-participant-alias.ts";

type Head = {hub:string;seq:number;digest:string};
type Authority = {
  live:HubDB;
  keys:CutKeys;
  // Must come from an authenticated channel independent of the candidate backup.
  latest:()=>Head | null;
};
type Snapshot = {kind:"full";path:string} | {kind:"incremental";path:string;point:string} |
  {kind:"frozen";path:string;session:string;snapshot:string;withdrawalHead:number};
const ledger = ["cut_keys","cut_refs","cut_marks","cut_origins","cut_ops","cut_targets","cut_fragments",
  "cut_roots","cut_delivery","cut_history","cut_prepare","cut_private"];
const present = (db:HubDB,name:string) => !!db.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const hubID = (db:HubDB) => db.db.prepare("SELECT json_extract(v,'$') FROM distill_state WHERE k='device_hub_id'").pluck().get();

/** For a live authority, never a head supplied by the bundle being checked. */
export function segmentLedgerHead(live:HubDB, keys:CutKeys):Head {
  check(hubID(live) === keys.hub && !live.db.prepare("SELECT 1 FROM cut_ops WHERE state='preview'").get());
  const known = checkedKeys(live,keys);
  const {seq,total} = live.db.prepare<[],{seq:number;total:number}>(
    "SELECT coalesce(max(seq),0) seq,count(*) total FROM cut_ops WHERE state='committed'").get()!;
  check(seq === total && (!seq || known.size));
  const hash = createHash("sha256");
  for (const name of ledger) {
    if (!present(live,name)) continue;
    hash.update(name);
    for (const row of live.db.prepare("SELECT * FROM "+name+(name === "cut_marks" ? " ORDER BY owner,source,end_us,start_us,kind,version,tag" : " ORDER BY rowid")).iterate()) hash.update(JSON.stringify(row));
  }
  return {hub:keys.hub,seq,digest:hash.digest("hex")};
}

function verify(authority:Authority) {
  const independent = authority.latest();
  check(independent,"missing_head");
  const current = segmentLedgerHead(authority.live,authority.keys);
  check(current.hub === independent.hub && current.seq === independent.seq && current.digest === independent.digest,"stale_head");
  return current;
}

function reconcile(stage:HubDB, {live,keys}:Authority, session?:string) {
  check(hubID(stage) === keys.hub,"wrong_hub");
  check(!stage.db.prepare("SELECT 1 FROM cut_ops WHERE state='preview'").get());
  checkedKeys(stage,keys);
  const known = checkedKeys(live,keys);
  const mapped = new Map<string,string>();
  if (session) {
    for (const row of live.db.prepare<[string],{source_id:string;remote_id:string}>(
      "SELECT source_id,remote_id FROM cut_history WHERE session_id=?").all(session)) mapped.set(row.remote_id,row.source_id);
    check(mapped.size,"unmapped_history");
  }
  const excluded = new Set<string>();
  const store = new DistillStore(stage);
  bindCutVerifier(stage,{keys});
  projectionWithdrawal(stage.db,() => {
    const hashes = new Map<string,string>();
    const remove:string[] = [], insert:string[] = [];
    for (const {root,versions} of live.db.prepare<[],{root:string;versions:string}>("SELECT root,versions FROM cut_targets").all()) {
      if (session && !mapped.has(root)) continue;
      const source = mapped.get(root) ?? root;
      if (stage.stored(source)) {
        remove.push(source);
        const scope = participantScope(stage,source);
        stage.db.prepare("DELETE FROM conversation_participant_aliases WHERE scope=?").run(scope);
      }
      for (const id of JSON.parse(versions) as string[]) {
        const local = mapped.get(id) ?? id;
        const row = stage.stored(local);
        const tomb = live.db.prepare<[string],{content_hash:string;source:string;deleted_at:string}>(
          "SELECT source,content_hash,deleted_at FROM tombstones WHERE id=?").get(id);
        check(tomb,"incomplete_ledger");
        if (row) {
          // Divergent edits, an ambiguous imported revision or a reused ID stay quarantined.
          check([...known.values()].some(key => mac(key,["cut-version",keys.hub,{...row,id}]).toString("hex") === tomb.content_hash));
          hashes.set(local,tomb.content_hash);
        } else stage.db.prepare("INSERT OR IGNORE INTO tombstones(id,source,source_ref,content_hash,deleted_at) VALUES(?,?,NULL,?,?)")
          .run(local,tomb.source,tomb.content_hash,tomb.deleted_at);
      }
      for (const {new_id} of live.db.prepare<[string],{new_id:string}>("SELECT new_id FROM cut_fragments WHERE root=?").all(root))
        if (live.stored(new_id)) insert.push(new_id);
    }
    const before = stage.db.prepare("SELECT coalesce(max(seq),0) FROM history_import_changes").pluck().get();
    if (remove.length) {
      check(stage.replaceCutVersions(remove,hashes) === hashes.size);
      stage.db.prepare("DELETE FROM history_import_changes WHERE seq>? AND kind='deleted'").run(before);
      stage.db.prepare("DELETE FROM device_changes WHERE record_id IN (SELECT value FROM json_each(?))").run(JSON.stringify([...hashes.keys()]));
    } else check(!hashes.size);
    for (const id of insert) {
      const {t_received, ...record} = live.stored(id)!;
      if (!stage.stored(id)) check(stage.ingest([record]).accepted === 1);
      const actual = stage.stored(id);
      check(actual && actual.source_ref === record.source_ref && actual.body === record.body &&
        actual.sensitivity === record.sensitivity && actual.t_start === record.t_start && actual.t_end === record.t_end);
      if (excludedDistillRoot(live,id)) excluded.add(id);
      const scope = participantScope(live,id);
      if (!scope.startsWith("root:")) stage.db.prepare("UPDATE conversation_alias_roots SET scope=? WHERE record_id=?").run(scope,id);
    }
    if (excluded.size) markDistillExclusions(store,excluded,Date.now());
    for (const name of ledger) {
      if (!present(live,name)) continue;
      if (!present(stage,name)) {
        check(name === "cut_prepare" || name === "cut_private");
        stage.db.exec(live.db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").pluck().get(name) as string);
      }
      stage.db.exec("DELETE FROM "+name);
      const write = stage.db.prepare("INSERT INTO "+name+" VALUES("+
        stage.db.prepare("PRAGMA table_info("+name+")").all().map(()=>"?").join(",")+")");
      for (const row of live.db.prepare("SELECT * FROM "+name).raw().iterate()) write.run(...row as unknown[]);
    }
    for (const {id} of stage.db.prepare<[],{id:string}>("SELECT id FROM records").all()) {
      const row = stage.stored(id)!;
      check(!live.db.prepare("SELECT 1 FROM tombstones WHERE id=?").get(id));
      if (known.size && ["mac.audio","android.audio"].includes(row.source)) {
        const decision = replayDecision(stage,row,"upload");
        check(decision === "accept" || (decision === "needs_review" && live.stored(id)?.body === row.body &&
          live.stored(id)?.source_ref === row.source_ref),"replay");
      }
    }
    stage.db.exec("DELETE FROM relay_receipts");
    checkedKeys(stage,keys);
  });
}

/** Isolated publication only. No production restore caller opts in while the feature is closed. */
export function restoreSegmentSnapshot(source:Snapshot,destination:string,secret:string,authority:Authority) {
  const inPlace = source.kind === "frozen" && destination === source.path;
  check(inPlace || !existsSync(destination),"destination_exists");
  const scratch = mkdtempSync(join(dirname(destination),".cut-restore-"));
  const file = join(scratch,"history.db");
  try {
    const stat = inPlace ? lstatSync(source.path,{bigint:true}) : null;
    if (source.kind === "frozen") {
      check(lstatSync(source.path).isFile() && !["-wal","-shm","-journal"].some(s=>existsSync(source.path+s)));
      copyPrivate(source.path,file);
    } else materializePoint(source.path,source.kind === "incremental" ? source.point : undefined,scratch,secret,"database");
    return authority.live.db.transaction(() => {
      const head = verify(authority);
      const sql = authority.live.db;
      if (source.kind === "frozen") {
        check(sql.prepare("SELECT 1 FROM history_import_sessions WHERE id=? AND snapshot_id=? AND hub_id=? AND finished_at IS NOT NULL")
          .get(source.session,source.snapshot,head.hub),"wrong_session");
        check(sql.prepare("SELECT coalesce(max(seq),0) FROM history_import_changes").pluck().get() === source.withdrawalHead,
          "stale_history");
      }
      const stage = new HubDB(file,secret,{fileMustExist:true});
      try { reconcile(stage,authority,source.kind === "frozen" ? source.session : undefined); }
      finally { stage.close(); }
      inspectDatabase(file,secret);
      const next = verify(authority);
      check(next.digest === head.digest,"stale_head");
      if (source.kind === "frozen" && inPlace && stat) {
        const current = lstatSync(destination,{bigint:true});
        check(current.ino === stat.ino && current.dev === stat.dev && current.ctimeNs === stat.ctimeNs &&
          current.nlink === 1n && !["-wal","-shm","-journal"].some(s=>existsSync(destination+s)),"snapshot_changed");
        replaceFile(file,destination);
        syncDirectory(dirname(destination));
        // Never clear the old-client barrier before the writable snapshot is durable.
        // A crash before the live transaction commits leaves reconciliation retryable.
        sql.prepare(`INSERT OR IGNORE INTO history_import_ids SELECT DISTINCT h.session_id,f.new_id,f.new_id
          FROM cut_history h JOIN cut_fragments f ON f.op=h.op AND f.root=h.remote_id
          JOIN records r ON r.id=f.new_id WHERE h.session_id=?`).run(source.session);
        sql.prepare("DELETE FROM cut_history WHERE session_id=?").run(source.session);
      } else linkSync(file,destination);
      syncDirectory(dirname(destination));
      return head.seq;
    }).immediate();
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}
