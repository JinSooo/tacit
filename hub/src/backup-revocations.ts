import { createHash } from "node:crypto";
import { cliText } from "../../packages/i18n/cli.ts";
import type { HubDB } from "./db.ts";

type SQL = HubDB["db"];
export type Revocations = { origin: string; seq: number; token: string; legacy: string | null; quarantine: string | null };
export const unverified = () => Object.assign(new Error("backup_revocation_unverified"), { code: "backup_revocation_unverified" });
const table = (sql: SQL, name: string) => !!sql.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const hex = /^[0-9a-f]{32}$/;

// Once at upgrade, retain a commitment to withdrawals already in the library.
// Older copies can match it without sharing a generation counter. Do not turn
// the existing cut ledger into ordinary deletions: it has its own replay rules.
function legacyWithdrawals(sql: SQL) {
  const hash = createHash("sha256");
  let any = false;
  const cuts = table(sql, "cut_targets");
  const deleted = sql.prepare<[], { id: string }>(`SELECT id FROM tombstones
    ${cuts ? "WHERE id NOT IN (SELECT v.value FROM cut_targets t, json_each(t.versions) v)" : ""} ORDER BY id`);
  for (const { id } of deleted.iterate()) { hash.update(JSON.stringify(["deleted", id])); any = true; }
  const hidden = sql.prepare<[], { id: string }>(`SELECT id FROM records
    WHERE corrects IS NOT NULL AND sensitivity='private' ORDER BY corrects,id`);
  for (const { id } of hidden.iterate()) { hash.update(JSON.stringify(["private", id])); any = true; }
  if (table(sql, "withdrawn_passages")) {
    for (const id of sql.prepare("SELECT id FROM withdrawn_passages ORDER BY id").pluck().iterate()) {
      hash.update(JSON.stringify(["withdrawn", id]));
      any = true;
    }
  }
  return any ? hash.digest("hex") : null;
}

/** Called in the schema transaction, after saved_passages and the cut tables.
 * Only random receipts survive. The receipt at an older sequence proves
 * ancestry even if two restored computers have made equally many changes. */
export function ensureBackupRevocations(sql: SQL) {
  if (!table(sql, "backup_revocations")) {
    sql.exec(`CREATE TABLE backup_revocations(
      seq INTEGER PRIMARY KEY, token TEXT NOT NULL DEFAULT(lower(hex(randomblob(16)))), legacy TEXT, quarantine TEXT
    )`);
    sql.prepare("INSERT INTO backup_revocations(seq,legacy) VALUES(0,?)").run(legacyWithdrawals(sql));
  }
  sql.exec(`
    CREATE TRIGGER IF NOT EXISTS backup_record_deleted AFTER INSERT ON tombstones
      WHEN NEW.source_ref IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM cut_locks l JOIN cut_targets t ON t.op=l.op, json_each(t.versions) v WHERE v.value=NEW.id
      ) BEGIN
      INSERT INTO backup_revocations(seq) VALUES(NULL);
    END;
    CREATE TRIGGER IF NOT EXISTS backup_private_correction AFTER INSERT ON records
      WHEN NEW.corrects IS NOT NULL AND NEW.sensitivity='private' BEGIN
      INSERT INTO backup_revocations(seq) VALUES(NULL);
    END;
    CREATE TRIGGER IF NOT EXISTS backup_private_change AFTER UPDATE OF sensitivity ON records
      WHEN OLD.sensitivity<>'private' AND NEW.sensitivity='private' BEGIN
      INSERT INTO backup_revocations(seq) VALUES(NULL);
    END;
    CREATE TRIGGER IF NOT EXISTS backup_passage_removed AFTER DELETE ON saved_passages
      WHEN NOT EXISTS (
        SELECT 1 FROM cut_locks l JOIN cut_targets t ON t.op=l.op WHERE t.root=OLD.record_id
      ) BEGIN
      INSERT INTO backup_revocations(seq) VALUES(NULL);
    END;
  `);
}

/** Only on the private connection used to replay verified cuts. That replay
 * inserts the cut tombstones before copying cut_targets, so the normal
 * live-writer trigger cannot recognize them yet. Do not fork the ordinary
 * withdrawal history or suppress the actual tombstones and link removals. */
export function replayingVerifiedCuts(sql: SQL) {
  if (table(sql, "backup_revocations")) sql.exec(`
    CREATE TEMP TRIGGER replay_cut_only BEFORE INSERT ON main.backup_revocations
    BEGIN SELECT RAISE(IGNORE); END
  `);
}

/** Wake the existing scheduled backup worker after a committed withdrawal.
 * A connection-local trigger avoids a UDF dependency in older applications,
 * independent backup readers and offline writers. The durable head also
 * drives the normal scheduler if this process exits or the volume is away. */
export function watchBackupRevocations(sql: SQL, schedule: () => void) {
  const read = sql.prepare("SELECT token FROM backup_revocations ORDER BY seq DESC LIMIT 1").pluck();
  let known = read.get(), queued = false;
  sql.function("tacit_backup_changed", () => {
    if (!queued) {
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!sql.open || sql.inTransaction) return;
        try {
          const current = read.get();
          if (current === known) return; // The outer transaction rolled back.
          schedule();
          known = current;
        } catch { /* A failed wake-up is retried by the existing scheduler. */ }
      });
    }
    return null;
  });
  sql.exec(`CREATE TEMP TRIGGER IF NOT EXISTS wake_backup AFTER INSERT ON main.backup_revocations
    BEGIN SELECT tacit_backup_changed(); END`);
}

export function parseRevocations(value: unknown): Revocations {
  if (!value || typeof value !== "object") throw unverified();
  const { origin, seq, token, legacy, quarantine } = value as Revocations;
  if (typeof origin !== "string" || !hex.test(origin) || !Number.isSafeInteger(seq) || seq < 0 ||
      typeof token !== "string" || !hex.test(token) || (seq === 0 && token !== origin) ||
      (legacy !== null && (typeof legacy !== "string" || !/^[0-9a-f]{64}$/.test(legacy))) ||
      (quarantine !== null && (typeof quarantine !== "string" || !hex.test(quarantine)))) throw unverified();
  return { origin, seq, token, legacy, quarantine };
}

export function revocations(sql: SQL): Revocations | null {
  if (!table(sql, "backup_revocations")) return null;
  return parseRevocations(sql.prepare(`SELECT root.token origin,r.seq,r.token,root.legacy,root.quarantine
    FROM backup_revocations root, backup_revocations r WHERE root.seq=0 ORDER BY r.seq DESC LIMIT 1`).get());
}

const sameHistory = (a: Revocations, b: Revocations) =>
  a.origin === b.origin && a.seq === b.seq && a.token === b.token && a.legacy === b.legacy;

export const sameRevocations = (a: Revocations | null, b: Revocations | null) =>
  a === b || !!(a && b && sameHistory(a, b) && a.quarantine === b.quarantine);

/** Never replace a newer or divergent authenticated mirror, including when
 * the writer itself was restored from a stale snapshot. */
export function requireAncestor(sql: SQL, head: Revocations | null, prior: Revocations | null) {
  if (!prior) return;
  if (!head || prior.origin !== head.origin || prior.legacy !== head.legacy || prior.seq > head.seq ||
      sql.prepare("SELECT token FROM backup_revocations WHERE seq=?").pluck().get(prior.seq) !== prior.token) {
    throw unverified();
  }
}

export function hasPassages(sql: SQL) {
  return table(sql, "saved_passages") && !!sql.prepare("SELECT 1 FROM saved_passages LIMIT 1").get();
}

export type RevocationSnapshot = { head: Revocations | null; legacy: string | null };
export type RevocationMirror = (snapshot: RevocationSnapshot) => Revocations | null;

/** A sync client can roll back a mirror or receive a new point first.
 * An authenticated index may veto a point, never attest to freshness. */
export function checkLatestPoint(snapshot: RevocationSnapshot, latest: Revocations | undefined) {
  const prior = snapshot.head;
  if (!latest) return;
  if (!prior) {
    if (latest.seq || (latest.legacy && latest.legacy !== snapshot.legacy)) throw unverified();
  } else if (latest.origin !== prior.origin || (latest.seq >= prior.seq && !sameHistory(prior, latest))) {
    throw unverified();
  }
}

// An old library with the same database key may contain tombstones but no
// receipts. It can veto a point, never clear a pending item. A matching origin
// remains meaningful after moving the database to a different desktop key.
export function checkLocalRevocations(snapshot: RevocationSnapshot, live: SQL, sameKey: boolean) {
  const current = revocations(live);
  if (current && snapshot.head?.origin === current.origin) {
    if (!sameHistory(snapshot.head, current)) throw unverified();
    return sameRevocations(snapshot.head, current);
  }
  if (sameKey) {
    const legacy = current ? current.legacy : legacyWithdrawals(live);
    if (current?.seq || (legacy && legacy !== snapshot.legacy)) throw unverified();
  }
  return false;
}

/** Only use on the private staged copy. The point cannot attest to its own
 * freshness. A separate key export is a lower bound even when it predates
 * the selected point. Never automatically unseal rows quarantined earlier. */
export function reviewRevocations(sql: SQL, read: RevocationMirror | undefined, recovery: Revocations | null,
  live?: SQL, sameKey = false) {
  const head = revocations(sql);
  const snapshot = { head, legacy: head ? head.legacy : legacyWithdrawals(sql) };
  const local = live && checkLocalRevocations(snapshot, live, sameKey);
  const mirror = read?.(snapshot) ?? null;
  if (head) {
    if (mirror && !sameHistory(head, mirror)) throw unverified();
    requireAncestor(sql, head, recovery);
  } else {
    checkLatestPoint(snapshot, mirror ?? undefined);
    checkLatestPoint(snapshot, recovery ?? undefined);
  }
  const verified = !!(head && (local || sameRevocations(head, mirror) || sameRevocations(head, recovery)));
  let quarantined = false, pending = false;
  if (hasPassages(sql)) {
    if (!verified) sql.transaction(() => {
      quarantined = !!sql.prepare("UPDATE saved_passages SET pending=1 WHERE pending=0").run().changes;
      // This copy and keys later exported from it cannot certify the original
      // file they failed to verify. Keep the origin to veto later withdrawals.
      if (quarantined && head) sql.exec("UPDATE backup_revocations SET quarantine=lower(hex(randomblob(16))) WHERE seq=0");
    }).immediate();
    pending = !!sql.prepare("SELECT 1 FROM saved_passages WHERE pending<>0 LIMIT 1").get();
  }
  return { snapshot, verified, quarantined, pending, recheck() {
    if (read && !sameRevocations(mirror, read(snapshot))) throw unverified();
  } };
}

export function restoreWarning(verified: boolean, pending: boolean, cutWarning?: string) {
  const warnings = [cutWarning];
  if (!verified) warnings.push(cliText("无法核对备份后是否有记录被删除、改为私密，或有摘录和笔记关联被撤下。",
    "Could not check whether records were deleted or made private, or excerpts or note links were withdrawn after this backup."));
  if (pending) warnings.push(cliText(
    "这份记录库会隐藏未核实的摘录和引用。请用原电脑另存的完整密钥验证最新备份。",
    "Unverified excerpts and note links are kept hidden in this library. Verify the latest backup with the full key backup from the original computer.",
  ));
  return warnings.filter(Boolean).join(" ") || undefined;
}
