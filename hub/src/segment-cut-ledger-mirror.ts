import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync,
  mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { replaceFile, syncDirectory } from "./file-operations.ts";
import { seal, unseal } from "./backup-envelope.ts";
import { replayingVerifiedCuts } from "./backup-revocations.ts";
import { check } from "./segment-cut-range.ts";
import { HubDB, openHistoryReadOnly } from "./db.ts";
import { projectionWithdrawal } from "./devices/projection-store.ts";
import { DistillStore } from "./distill/store.ts";
import { excludedDistillRoot, markDistillExclusions } from "./distill/segment-exclusion.ts";
import { cutIdentity } from "./segment-cut-keys.ts";
import { checkedKeys, mac, type CutKeys } from "./segment-cut-marks.ts";
import { bindCutVerifier, replayDecision } from "./segment-cut-replay.ts";
import { participantScope } from "./conversation-participant-alias.ts";
import { cliText } from "../../packages/i18n/cli.ts";
import { openSecretStore } from "./secrets/index.ts";
import { exportHistory } from "./history-export.ts";
import { readHubBinding } from "./hub-binding.ts";
import { AUDIO_SOURCES } from "./record-sources.ts";

type SQL = HubDB["db"];
type Watermark = { hub: string; seq: number; ops: string[]; versions: number[] };
export const cutMirrorFile = "tacit-cut-ledger.json";
const pending = "cut_mirror_pending";
const operationID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function committedCuts(db: SQL): Watermark | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cut_ops'").get()) return null;
  const rows = db.prepare<[], { op: string; seq: number }>(
    "SELECT op,seq FROM cut_ops WHERE state='committed' ORDER BY seq").all();
  if (!rows.length) return null;
  const hub = cutIdentity(db);
  const keys = db.prepare<[], { version: number; hub: string }>("SELECT version,hub FROM cut_keys ORDER BY version").all();
  check(typeof hub === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(hub) &&
    rows.every((row, i) => row.seq === i + 1 && operationID.test(row.op)) &&
    keys.length && keys.every(k => k.hub === hub && Number.isSafeInteger(k.version) && k.version > 0), "incomplete_ledger");
  return { hub, seq: rows.length, ops: rows.map(row => row.op), versions: keys.map(k => k.version) };
}

function authenticate(head: Watermark, key: string) {
  check(key, "key_unavailable");
  const derived = createHmac("sha256", key).update("tacit-cut-ledger/v1").digest();
  return createHmac("sha256", derived).update(JSON.stringify(head)).digest();
}

export function encodeCutMirror(head: Watermark, key: string, prior: Watermark | null) {
  check(!prior || (prior.hub === head.hub && prior.seq <= head.seq &&
    prior.ops.every((op, index) => head.ops[index] === op) &&
    prior.versions.every(version => head.versions.includes(version))), "stale_head");
  return JSON.stringify({ ...head, mac: authenticate(head, key).toString("hex") }) + "\n";
}

export function readCutMirror(directory: string, key: string): Watermark | null {
  return loadCutMirror(directory, key)?.head ?? null;
}

const drivePrefix = "tacit-drive-v1\n";

function loadCutMirror(directory: string, key: string): { head: Watermark; encrypted: boolean } | null {
  const path = join(directory, cutMirrorFile);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: string;
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size <= 96 * 1024 * 1024, "invalid_mirror");
    raw = readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
  const encrypted = raw.startsWith(drivePrefix);
  if (encrypted) {
    const value = unseal(raw.slice(drivePrefix.length), key, "drive-ledger", cutMirrorFile);
    check(typeof value === "string", "invalid_mirror");
    raw = value;
  }
  check(Buffer.byteLength(raw) <= 64 * 1024 * 1024, "invalid_mirror");
  const { hub, seq, ops, versions, mac } = JSON.parse(raw);
  const head = { hub, seq, ops, versions };
  check(typeof mac === "string" && /^[a-f0-9]{64}$/.test(mac) &&
    timingSafeEqual(Buffer.from(mac, "hex"), authenticate(head, key)), "invalid_mirror");
  return { head, encrypted };
}

/** Call inside the deletion transaction. The post-commit writer clears it only after directory sync. */
export function markCutMirrorPending(db: SQL, seq: number) {
  db.prepare(`INSERT INTO distill_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v
    WHERE CAST(v AS INTEGER)<CAST(excluded.v AS INTEGER)`).run(pending, String(seq));
}

/** Never clear a newer cut that committed while the mirror was in transit. */
export function acknowledgeCutMirror(db: SQL, seq: number) {
  db.prepare("DELETE FROM distill_state WHERE k=? AND CAST(v AS INTEGER)<=?").run(pending, seq);
}

/** Write before activating a sync folder. Do not acknowledge another destination's pending deletion. */
export function writeCutMirror(directory: string, head: Watermark, backupKey: string, encrypted: boolean) {
  check(lstatSync(directory).isDirectory());
  const prior = loadCutMirror(directory, backupKey);
  const encoded = encodeCutMirror(head, backupKey, prior?.head ?? null);
  // A previously synced folder may be reselected through the local picker.
  // Its client can still be uploading even when Tacit no longer tracks it.
  const protect = encrypted || prior?.encrypted;
  const contents = protect ? drivePrefix + seal(encoded, backupKey, "drive-ledger", cutMirrorFile) : encoded;
  const path = join(directory, cutMirrorFile), temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, contents); fsyncSync(fd); }
    finally { closeSync(fd); }
    replaceFile(temp, path);
  } finally { rmSync(temp, { force: true }); }
  syncDirectory(directory);
  if (protect) check(JSON.stringify(readCutMirror(directory, backupKey)) === JSON.stringify(head), "invalid_mirror");
}

/** Use the verified backup store directory, or null while disconnected. Never use a sealed master key. */
export function mirrorCutLedger(db: SQL, directory: string | null, backupKey: string, encrypted = false): number | null {
  check(!db.inTransaction, "outer_transaction");
  return db.transaction(() => {
    const head = committedCuts(db);
    if (!head) return 0;

    try {
      check(directory);
      writeCutMirror(directory, head, backupKey, encrypted);
    } catch {
      // Commit the pending sequence even when the volume disappeared mid-write.
      markCutMirrorPending(db, head.seq);
      return null;
    }
    acknowledgeCutMirror(db, head.seq);
    return head.seq;
  }).immediate();
}

type Head = {hub:string;seq:number;digest:string};
export type Authority = {
  live:HubDB;
  keys:CutKeys;
  // Must come from an authenticated channel independent of the candidate backup.
  latest?:()=>Head | null;
};
export type Snapshot = {kind:"full";path:string} | {kind:"incremental";path:string;point:string} |
  {kind:"frozen";path:string;session:string;snapshot:string;withdrawalHead:number};
const ledger = ["cut_keys","cut_refs","cut_marks","cut_origins","cut_ops","cut_targets","cut_fragments",
  "cut_roots","cut_tracks","cut_delivery","cut_history","cut_prepare","cut_private"];
const present = (db:HubDB,name:string) => !!db.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const hubID = (db:HubDB) => cutIdentity(db.db);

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
  if (!authority.latest) return segmentLedgerHead(authority.live,authority.keys);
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
        check(name === "cut_prepare" || name === "cut_private" || name === "cut_tracks");
        stage.db.exec(live.db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").pluck().get(name) as string);
      }
      stage.db.exec("DELETE FROM "+name);
      const write = stage.db.prepare("INSERT INTO "+name+" VALUES("+
        stage.db.prepare("PRAGMA table_info("+name+")").all().map(()=>"?").join(",")+")");
      for (const row of live.db.prepare("SELECT * FROM "+name).raw().iterate()) write.run(...row as unknown[]);
    }
    checkReplay(stage,live);
    stage.db.exec("DELETE FROM relay_receipts");
    checkedKeys(stage,keys);
  });
}

function checkReplay(stage: HubDB, live?: HubDB) {
  for (const {id} of stage.db.prepare<[],{id:string}>("SELECT id FROM records").all()) {
    const row = stage.stored(id)!;
    check(!(live ?? stage).db.prepare("SELECT 1 FROM tombstones WHERE id=?").get(id));
    if (AUDIO_SOURCES.has(row.source)) {
      const decision = replayDecision(stage,row,"upload");
      check(decision === "accept" || (decision === "needs_review" && live && live.stored(id)?.body === row.body &&
        live.stored(id)?.source_ref === row.source_ref),"replay");
    }
  }
}

type Frozen = Extract<Snapshot, { kind: "frozen" }>;

export function reconcileFile(file: string, secret: string, authority: Authority, source?: Frozen) {
  const head = verify(authority);
  const sql = authority.live.db;
  if (source) {
    check(sql.prepare("SELECT 1 FROM history_import_sessions WHERE id=? AND snapshot_id=? AND hub_id=? AND finished_at IS NOT NULL")
      .get(source.session,source.snapshot,head.hub),"wrong_session");
    check(sql.prepare("SELECT coalesce(max(seq),0) FROM history_import_changes").pluck().get() === source.withdrawalHead,
      "stale_history");
  }
  const stage = new HubDB(file,secret,{fileMustExist:true});
  try {
    const saved = committedCuts(stage.db), current = committedCuts(sql);
    check(!saved || (current && saved.ops.every((op,i) => current.ops[i] === op) &&
      saved.versions.every(v => current.versions.includes(v))), "stale_head");
    replayingVerifiedCuts(stage.db);
    reconcile(stage,authority,source?.session);
    check(stage.db.pragma("integrity_check(1)", { simple: true }) === "ok", "incomplete_ledger");
  } finally { stage.close(); }
  return () => {
    check(verify(authority).digest === head.digest,"stale_head");
    return head.seq;
  };
}

export function finishFrozen(live: HubDB, session: string) {
  // The old-client barrier can only be lifted after the verified file is durable.
  live.db.prepare(`INSERT OR IGNORE INTO history_import_ids SELECT DISTINCT h.session_id,f.new_id,f.new_id
    FROM cut_history h JOIN cut_fragments f ON f.op=h.op AND f.root=h.remote_id
    JOIN records r ON r.id=f.new_id WHERE h.session_id=?`).run(session);
  live.db.prepare("DELETE FROM cut_history WHERE session_id=?").run(session);
}

export type CutRestore = {
  liveDir?: string;
  /** Raw media cannot be reconciled by replaying text deletions. */
  exactMedia?: boolean;
  keys?: CutKeys;
  history?: Pick<Frozen, "session" | "snapshot" | "withdrawalHead">;
};
export type RestoreNotice = { warning?: string };
export const cutRestoreBlocked = "backup_cut_unverified";

function trusted<T>(read: () => T): T {
  try { return read(); }
  catch { throw Object.assign(new Error(cutRestoreBlocked), { code: cutRestoreBlocked }); }
}

function restoreKeys(hub: string, directory: string): CutKeys {
  const store = openSecretStore({ dataDir: directory });
  const cache = new Map<number, Buffer>();
  return {
    hub,
    current() { throw new Error("read_only"); },
    read(version) {
      if (!cache.has(version)) {
        const hex = store.read("cut-fingerprint-" + version);
        check(hex && /^[0-9a-f]{64}$/.test(hex), "key_unavailable");
        cache.set(version, Buffer.from(hex, "hex"));
      }
      return cache.get(version);
    },
  };
}

function liveLibrary(directory: string | undefined, file: string, key: string, source?: string) {
  if (!directory) return;
  const path = join(directory, "history.db");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || resolve(path) === resolve(file)) return;
  // A backup (including a hard link to it) can never vouch for itself.
  const original = lstatSync(source ?? file);
  if (stat.dev === original.dev && stat.ino === original.ino) return;
  check(stat.isFile() && stat.nlink === 1 && !existsSync(join(directory,"manifest.json")));
  if (readHubBinding(directory).remote) return;
  const secret = openSecretStore({ dataDir: directory }).read("db-key");
  check(secret, "key_unavailable");
  return { library: new HubDB(path, secret, { fileMustExist: true, frozen: true }), sameKey: secret === key };
}

function frozenSession(live: HubDB, file: string, key: string, history: CutRestore["history"]): Frozen {
  if (history) return {kind:"frozen",path:file,...history};
  const snapshot = exportHistory(file, key, undefined, 1).snapshot_id;
  const sessions = live.db.prepare<[string], { id: string }>(
    "SELECT id FROM history_import_sessions WHERE snapshot_id=? AND finished_at IS NOT NULL").all(snapshot);
  check(sessions.length === 1, "wrong_session");
  // Without a caller-supplied cursor only a genuinely empty withdrawal stream is proven complete.
  return {kind:"frozen",path:file,session:sessions[0]!.id,snapshot,withdrawalHead:0};
}

function verifyMirrored(file: string, key: string, keys: CutKeys) {
  const stage = new HubDB(file, key, { fileMustExist: true, frozen: true });
  try {
    segmentLedgerHead(stage, keys);
    check(!stage.db.prepare(`SELECT 1 FROM cut_ops o WHERE state='committed' AND
      NOT EXISTS (SELECT 1 FROM cut_targets t WHERE t.op=o.op)`).get());
    check(!stage.db.prepare(`SELECT 1 FROM cut_targets t, json_each(t.versions) v
      WHERE NOT EXISTS (SELECT 1 FROM tombstones WHERE id=v.value) OR EXISTS (SELECT 1 FROM records WHERE id=v.value)`).get());
    bindCutVerifier(stage, { keys });
    checkReplay(stage);
  } finally { stage.close(); }
}

export type RestoreSource = {
  file: string; key: string; directory: string;
  /** Omit for a portable check. Only the supplied recovery material can verify the ledger. */
  keyDir?: string;
  original?: string; frozen?: boolean;
  /** Runs under the same writer reservation, before a replay changes the staged database. */
  review?: (live: SQL | undefined, sameKey: boolean) => void;
};
type Checked = { file: string; recheck: () => void; reconciled?: boolean; warning?: string; mirror?: Watermark };
export type Publication = Checked & {
  /** Windows cannot replace a file that is still open. A caller that holds exclusive history access
   * ends the reservation here, after its last recheck and right before replacing the live library. */
  releaseLive: () => void;
};

/** Keep the live writer reservation through the actual publication, including desktop rekeying.
 * A mirror proves a matching snapshot only. It has no retained text to repair an older one. */
export function withCutRestore<T>(source: RestoreSource, options: CutRestore,
  publish: (ready: Publication) => T): T {
  const { file, key, directory, keyDir, frozen } = source;
  const localLibrary = trusted(() => liveLibrary(options.liveDir, file, key, source.original));
  const live = localLibrary?.library;
  const releaseLive = () => {
    if (live?.db.inTransaction) live.db.exec("ROLLBACK");
    live?.close();
  };
  let scratch: string | undefined;
  try {
    const run = () => {
      source.review?.(live?.db, localLibrary?.sameKey ?? false);
      const ready = trusted<Checked & { history?: Frozen }>(() => {
        const db = openHistoryReadOnly(file, key);
        let saved, hub;
        try {
          saved = committedCuts(db);
          hub = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='distill_state'").get() &&
            cutIdentity(db);
        } finally { db.close(); }
        const current = live && committedCuts(live.db);
        const same = live && hub && hubID(live) === hub;
        if (options.exactMedia && same && current) {
          check(JSON.stringify(current) === JSON.stringify(saved), "stale_head");
        }
        const local = current && same && !options.exactMedia;
        const mirror = local ? null : readCutMirror(directory, key);
        if (!saved && (!current || (options.exactMedia && !same)) && !mirror) {
          const warning = !same && hub ? cliText("无法确认备份之后是否删除过对话片段",
            "Could not confirm whether any conversation segments were deleted after this backup.") : undefined;
          return { file, recheck: () => check(!readCutMirror(directory,key)), warning };
        }
        check(typeof hub === "string" && hub);
        const keys = options.keys ?? (keyDir ? restoreKeys(hub, local ? options.liveDir! : keyDir) : undefined);
        check(keys && keys.hub === hub, "wrong_hub");
        let stage = file;
        if (frozen) {
          scratch = mkdtempSync(join(dirname(file), ".cut-restore-"));
          stage = join(scratch, "history.db");
          copyFileSync(file, stage, constants.COPYFILE_EXCL);
          if (process.platform !== "win32") chmodSync(stage, 0o600);
        }
        if (local && live) {
          const history = frozen && (!saved || saved.seq < current.seq)
            ? frozenSession(live, file, key, options.history) : undefined;
          const recheck = reconcileFile(stage, key, {live, keys}, history);
          return { file: stage, recheck, history, reconciled: true };
        }
        check(saved && mirror && JSON.stringify(saved) === JSON.stringify(mirror), "stale_head");
        verifyMirrored(stage, key, keys);
        return { file: stage, mirror, recheck: () => check(JSON.stringify(readCutMirror(directory,key)) === JSON.stringify(mirror)) };
      });
      const result = publish({ ...ready, recheck: () => trusted<void>(ready.recheck), releaseLive });
      if (ready.history && live) finishFrozen(live, ready.history.session);
      return result;
    };
    if (!live) return run();
    live.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      if (live.db.inTransaction) live.db.exec("COMMIT");
      return result;
    } finally { if (live.db.inTransaction) live.db.exec("ROLLBACK"); }
  } finally {
    live?.close();
    if (scratch) rmSync(scratch,{recursive:true,force:true});
  }
}
