import { backupError } from "./backup.ts";
import { openHistoryReadOnly } from "./db.ts";

/** Read the verified snapshot before desktop recovery replaces its paired devices. */
export function recoveryRecordCounts(file: string, key: string, total: number) {
  const db = openHistoryReadOnly(file, key);
  try {
    // Backups predating device registration can still be restored.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='devices'").get()) return;
    db.pragma("temp_store=MEMORY");
    const counts = { mac: 0, windows: 0, android: 0, watch: 0, agent: 0, other: 0 };
    // Group via records_device first so each device needs just one lookup.
    const rows = db.prepare<[], { platform: string | null; n: number }>(`
      SELECT d.platform, r.n FROM (SELECT device, COUNT(*) n FROM records GROUP BY device) r
      LEFT JOIN devices d ON d.id = r.device
    `);
    for (const { platform, n } of rows.iterate()) {
      const bucket = typeof platform === "string" && Object.hasOwn(counts, platform) ? platform as keyof typeof counts : "other";
      counts[bucket] += n;
    }
    if (Object.values(counts).reduce((sum, n) => sum + n, 0) !== total) throw backupError("backup_database_invalid");
    return counts;
  } finally { db.close(); }
}
