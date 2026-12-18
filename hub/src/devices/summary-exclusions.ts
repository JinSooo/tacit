import type { HubDB } from "../db.ts";
import { distillExclusionPrefix } from "../distill/segment-exclusion.ts";
import { createHash } from "node:crypto";
import { base64url, object, suite, utf8 } from "./envelope.ts";

type SQL = HubDB["db"];
const kind = "summary_exclusion";
const acknowledgments = "android_summary_exclusion_acks";

export const summaryExclusionSyncSchema = `
CREATE TABLE IF NOT EXISTS ${acknowledgments} (
  device TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY(device, record_id)
);
CREATE TABLE IF NOT EXISTS android_audio_pairing_keys (
  device TEXT PRIMARY KEY, key_hash BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS android_audio_pairing_hash ON android_audio_pairing_keys(key_hash);
CREATE TABLE IF NOT EXISTS android_audio_deletions (
  device TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY(device, record_id)
);
CREATE INDEX IF NOT EXISTS android_audio_deletion_record ON android_audio_deletions(record_id);
CREATE TABLE IF NOT EXISTS android_audio_deletion_acks (
  device TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY(device, record_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS device_summary_exclusion_pending
  ON device_changes(device, record_id) WHERE kind='${kind}';
CREATE INDEX IF NOT EXISTS device_summary_exclusion_record
  ON device_changes(record_id) WHERE kind='${kind}';
CREATE INDEX IF NOT EXISTS android_summary_exclusion_record
  ON ${acknowledgments}(record_id);
CREATE TRIGGER IF NOT EXISTS android_summary_exclusion_device_deleted AFTER DELETE ON devices BEGIN
  DELETE FROM ${acknowledgments} WHERE device=old.id;
END;
CREATE TRIGGER IF NOT EXISTS android_audio_deletion_device_deleted AFTER DELETE ON devices BEGIN
  DELETE FROM android_audio_deletion_acks WHERE device=old.id;
END;
CREATE TRIGGER IF NOT EXISTS android_summary_exclusion_record_deleted AFTER DELETE ON records BEGIN
  DELETE FROM ${acknowledgments} WHERE device=old.device AND record_id=old.id;
  DELETE FROM device_changes WHERE kind='${kind}' AND device=old.device AND record_id=old.id;
END;
CREATE TRIGGER IF NOT EXISTS android_audio_alias_record_deleted AFTER DELETE ON records
WHEN old.source='android.audio' AND old.corrects IS NULL BEGIN
  DELETE FROM ${acknowledgments} WHERE record_id=old.id AND device<>old.device;
  DELETE FROM device_changes WHERE kind='${kind}' AND record_id=old.id AND device<>old.device;
END;`;

const keyHash = (key: Buffer) => createHash("sha256").update(key).digest();
const continuityInfo = "tacit-android-audio-continuity-v1";

export function rememberAndroidPairing(sql: SQL, device: string) {
  const owner = sql.prepare<[string], { public_key: Buffer }>(
    "SELECT public_key FROM devices WHERE id=? AND platform='android'").get(device);
  if (owner) sql.prepare("INSERT OR IGNORE INTO android_audio_pairing_keys VALUES(?,?)").run(device, keyHash(owner.public_key));
}

export async function verifyAndroidPairingProof(raw: unknown, hub: CryptoKeyPair, code: string, newKey: Buffer) {
  const proof = object(raw);
  const key = base64url(proof?.pk, 32), enc = base64url(proof?.enc, 32), ct = base64url(proof?.ct, 16);
  if (proof?.v !== 1 || !key || !enc || !ct) return null;
  try {
    const senderPublicKey = await suite.kem.deserializePublicKey(key);
    const context = await suite.createRecipientContext({ recipientKey: hub, enc, senderPublicKey, info: utf8(continuityInfo) });
    await context.open(ct, utf8(code + ":" + newKey.toString("base64url")));
    return key;
  } catch { return null; }
}

export function registerAndroidPairingProof(sql: SQL, device: string, key: Buffer) {
  const digest = keyHash(key);
  // A phone paired before this schema can still be registered under its first device ID.
  sql.prepare(`INSERT OR IGNORE INTO android_audio_pairing_keys(device,key_hash)
    SELECT id,? FROM devices WHERE platform='android' AND public_key=?`).run(digest, key);
  sql.prepare("INSERT OR IGNORE INTO android_audio_pairing_keys VALUES(?,?)").run(device, digest);
}

/**
 * The device IDs this phone proved it held, itself included. They carry notices about its original audio and let it
 * delete what it uploaded under an earlier ID; reading, correcting and every other operation stay with the current ID.
 */
export function androidAudioOwners(sql: SQL, device: string): string[] {
  const owner = sql.prepare<[string], { public_key: Buffer }>(
    "SELECT public_key FROM devices WHERE id=? AND platform='android'").get(device);
  if (!owner) return [device];
  const digest = sql.prepare<[string], { key_hash: Buffer }>("SELECT key_hash FROM android_audio_pairing_keys WHERE device=?")
    .get(device)?.key_hash ?? keyHash(owner.public_key);
  return sql.prepare<[string, Buffer], { id: string }>(`
    SELECT ? AS id UNION SELECT device FROM android_audio_pairing_keys WHERE key_hash=?
  `).all(device, digest).map(row => row.id);
}

export function enqueueRepairedAndroidDeletions(sql: SQL, device: string, owners: string[]) {
  if (owners.length < 2) return;
  sql.prepare(`
    INSERT INTO device_changes(device,kind,record_id,source,source_ref,created_at)
    SELECT @device,'delete',t.id,t.source,t.source_ref,t.deleted_at
    FROM json_each(@owners) o
    CROSS JOIN android_audio_deletions a ON a.device=o.value
    CROSS JOIN tombstones t ON t.id=a.record_id
    WHERE a.device<>@device
      AND NOT EXISTS (SELECT 1 FROM android_audio_deletion_acks k WHERE k.device=@device AND k.record_id=t.id)
      AND NOT EXISTS (SELECT 1 FROM device_changes c WHERE c.kind='delete' AND c.device=@device AND c.record_id=t.id)
    LIMIT 201
  `).run({ device, owners: JSON.stringify(owners) });
}

// Reconcile against durable marks so old databases and imported marks use the same delivery path.
export function enqueueSummaryExclusions(hub: HubDB, device: string, owners: string[], now: number) {
  hub.db.prepare(`
    INSERT OR IGNORE INTO device_changes(device,kind,record_id,created_at)
    SELECT @device,'${kind}',r.id,@at FROM distill_state s
    CROSS JOIN records r ON r.id=substr(s.k,${distillExclusionPrefix.length + 1})
    WHERE s.k GLOB '${distillExclusionPrefix}*' AND r.source='android.audio' AND r.corrects IS NULL
      AND r.device IN (SELECT value FROM json_each(@owners))
      AND NOT EXISTS (SELECT 1 FROM ${acknowledgments} a WHERE a.device=@device AND a.record_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM device_changes c WHERE c.kind='${kind}' AND c.device=@device AND c.record_id=r.id)
    ORDER BY s.k LIMIT 201`).run({ device, owners: JSON.stringify(owners), at: new Date(now).toISOString() });
}

export function acknowledgeDeviceChanges(sql: SQL, device: string, cursor: number, android: boolean,
  acceptExclusions: boolean, acceptAliases = false) {
  sql.transaction(() => {
    if (android) sql.prepare(`
      INSERT OR IGNORE INTO android_audio_deletion_acks
      SELECT c.device,c.record_id FROM device_changes c
      WHERE c.device=? AND c.seq<=? AND c.kind='delete' AND c.source='android.audio'
        AND EXISTS (SELECT 1 FROM android_audio_deletions d WHERE d.record_id=c.record_id AND d.device<>c.device)
    `).run(device, cursor);
    if (acceptExclusions) sql.prepare(`
      INSERT OR IGNORE INTO ${acknowledgments}
      SELECT device,record_id FROM device_changes WHERE device=? AND seq<=? AND kind='${kind}'
    `).run(device, cursor);
    sql.prepare(`DELETE FROM device_changes WHERE device=? AND seq<=? AND (? OR kind<>'${kind}')
      AND (? OR kind<>'participant_alias')`)
      .run(device, cursor, Number(acceptExclusions), Number(acceptAliases));
  }).immediate();
}

export function ownedSummaryExclusions(sql: SQL, owners: string[], ids: readonly string[]) {
  if (!ids.length) return [];
  return sql.prepare<[string, string], { id: string }>(`
    SELECT DISTINCT r.id FROM json_each(?) i
    CROSS JOIN records r ON r.id=i.value
    CROSS JOIN distill_state s ON s.k='${distillExclusionPrefix}' || r.id
    WHERE r.device IN (SELECT value FROM json_each(?)) AND r.source='android.audio' AND r.corrects IS NULL LIMIT 200
  `).all(JSON.stringify(ids), JSON.stringify(owners)).map(row => row.id);
}
