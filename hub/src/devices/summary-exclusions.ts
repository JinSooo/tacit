import type { HubDB } from "../db.ts";
import { distillExclusionPrefix } from "../distill/segment-exclusion.ts";

type SQL = HubDB["db"];
const kind = "summary_exclusion";
const acknowledgments = "android_summary_exclusion_acks";

export const summaryExclusionSyncSchema = `
CREATE TABLE IF NOT EXISTS ${acknowledgments} (
  device TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY(device, record_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS device_summary_exclusion_pending
  ON device_changes(device, record_id) WHERE kind='${kind}';
CREATE TRIGGER IF NOT EXISTS android_summary_exclusion_device_deleted AFTER DELETE ON devices BEGIN
  DELETE FROM ${acknowledgments} WHERE device=old.id;
END;
CREATE TRIGGER IF NOT EXISTS android_summary_exclusion_record_deleted AFTER DELETE ON records BEGIN
  DELETE FROM ${acknowledgments} WHERE device=old.device AND record_id=old.id;
  DELETE FROM device_changes WHERE kind='${kind}' AND device=old.device AND record_id=old.id;
END;`;

// Reconcile against durable marks so old databases and imported marks use the same delivery path.
export function enqueueSummaryExclusions(hub: HubDB, device: string, now: number) {
  hub.db.prepare(`
    INSERT OR IGNORE INTO device_changes(device,kind,record_id,created_at)
    SELECT r.device,'${kind}',r.id,? FROM distill_state s
    CROSS JOIN records r ON r.id=substr(s.k,${distillExclusionPrefix.length + 1})
    WHERE s.k GLOB '${distillExclusionPrefix}*' AND r.device=? AND r.source='android.audio'
      AND NOT EXISTS (SELECT 1 FROM ${acknowledgments} a WHERE a.device=r.device AND a.record_id=r.id)
      AND NOT EXISTS (SELECT 1 FROM device_changes c WHERE c.kind='${kind}' AND c.device=r.device AND c.record_id=r.id)
    ORDER BY s.k LIMIT 201`).run(new Date(now).toISOString(), device);
}

export function acknowledgeDeviceChanges(sql: SQL, device: string, cursor: number, acceptExclusions: boolean) {
  sql.transaction(() => {
    if (acceptExclusions) sql.prepare(`
      INSERT OR IGNORE INTO ${acknowledgments}
      SELECT device,record_id FROM device_changes WHERE device=? AND seq<=? AND kind='${kind}'
    `).run(device, cursor);
    sql.prepare(`DELETE FROM device_changes WHERE device=? AND seq<=? AND (? OR kind<>'${kind}')`)
      .run(device, cursor, Number(acceptExclusions));
  }).immediate();
}

export function ownedSummaryExclusions(sql: SQL, device: string, ids: readonly string[]) {
  if (!ids.length) return [];
  return sql.prepare<[string, string], { id: string }>(`
    SELECT DISTINCT r.id FROM json_each(?) i
    CROSS JOIN records r ON r.id=i.value
    CROSS JOIN distill_state s ON s.k='${distillExclusionPrefix}' || r.id
    WHERE r.device=? AND r.source='android.audio' LIMIT 200
  `).all(JSON.stringify(ids), device).map(row => row.id);
}
