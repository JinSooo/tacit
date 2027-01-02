import { seal, unseal } from "./backup-envelope.ts";
import { openHistoryReadOnly } from "./db.ts";

export type LibraryStatus = {
  target: "off" | "folder" | "drive" | "cloud";
  last?: string;
  problem?: true;
};
type Receipt = { store: string; coverage?: string; last?: { created_at: string }; drive?: true; cloud?: string; error?: string };
export type LibraryReport = { status: LibraryStatus; counts?: Map<string, number> };
const maxDevices = 256;
const purpose = "device-coverage-v1";

// Keep the per-device distribution encrypted on the writer only. It describes
// a published snapshot, never the live record counts or a future backup.
export function snapshotCoverage(file: string, key: string, store: string, at: string) {
  let db: ReturnType<typeof openHistoryReadOnly> | undefined;
  try {
    db = openHistoryReadOnly(file, key);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('devices') WHERE name='local_only'").get()) return;
    const rows = db.prepare<[number], { id: string; count: number }>(`
      SELECT d.id, (SELECT count(*) FROM records r WHERE r.device=d.id) AS count
        FROM devices d WHERE d.platform IN ('mac','windows','android','watch') AND d.local_only=0
        ORDER BY d.id LIMIT ?
    `).all(maxDevices + 1);
    if (!rows.length || rows.length > maxDevices || rows.some(row => row.id.length > 64)) return;
    return seal(rows, key, purpose, store + "/" + at);
  } catch {
    // Failure to prepare this optional receipt must not prevent a verified
    // snapshot from being published. Never reuse a previous distribution.
    return;
  } finally { db?.close(); }
}

// This view is safe to consult during sync. No mount access, network request,
// or full backup verification; the destination can be offline or have changed.
export function libraryReports(read: () => Receipt | null, key: () => string) {
  let cached: { coverage: string; aad: string; counts: Map<string, number> } | undefined;
  return (): LibraryReport | undefined => {
    try {
      const snapshot = read();
      if (!snapshot) {
        cached = undefined;
        return { status: { target: "off" } };
      }
      const { last, coverage, store } = snapshot;
      const at = last && last.created_at;
      if (last && (typeof at !== "string" || !validTime(at))) return;
      const status: LibraryStatus = {
        target: snapshot.cloud ? "cloud" : snapshot.drive ? "drive" : "folder",
        ...(at ? { last: at } : {}), ...(snapshot.error ? { problem: true as const } : {}),
      };
      if (!at || !coverage) return { status };
      const aad = store + "/" + at;
      if (!cached || cached.coverage !== coverage || cached.aad !== aad) {
        const rows = unseal(coverage, key(), purpose, aad);
        if (!Array.isArray(rows) || rows.length > maxDevices ||
            rows.some(row => typeof row?.id !== "string" || !Number.isSafeInteger(row.count) || row.count < 0)) return;
        cached = { coverage, aad, counts: new Map(rows.map(row => [row.id, row.count])) };
      }
      return { status, counts: cached.counts };
    } catch { return undefined; }
  };
}

export function ownLibraryStatus(input: unknown): (LibraryStatus & { records?: number }) | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { target, last, records, problem } = input as Record<string, unknown>;
  if (target !== "off" && target !== "folder" && target !== "drive" && target !== "cloud") return;
  if (last !== undefined && (typeof last !== "string" || !validTime(last))) return;
  if (problem !== undefined && problem !== true || target === "off" && (last || problem)) return;
  if (records !== undefined && (!last || typeof records !== "number" || !Number.isSafeInteger(records) || records < 0)) return;
  return { target, ...(last ? { last } : {}), ...(problem ? { problem } : {}), ...(records !== undefined ? { records } : {}) };
}

function validTime(value: string) {
  return value.length === 24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export type PhoneBackupReport = {
  mode: "off" | "text" | "audio" | "unknown";
  last?: string;
  problem?: true;
  has_audio?: boolean;
  observed: string;
};

// Reports travel only within an authenticated direct sync. Never echo an
// arbitrary profile, a path, a key, a name or a provider error to a peer.
export function acceptPhoneReport(input: unknown, now: number): PhoneBackupReport | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { version, mode, last, problem, has_audio } = input as Record<string, unknown>;
  if (version !== 1 || typeof mode !== "string" || !["off", "audio", "text", "unknown"].includes(mode)) return;
  if (problem !== undefined && problem !== true) return;
  if (last !== undefined && (typeof last !== "string" || !validTime(last) || Date.parse(last) > now + 5 * 60_000)) return;
  if (mode === "audio" && last ? typeof has_audio !== "boolean" : has_audio !== undefined) return;
  if ((mode === "unknown" || mode === "off") && (last || problem)) return;
  return {
    mode: mode as PhoneBackupReport["mode"], ...(last ? { last } : {}), ...(problem ? { problem } : {}),
    ...(typeof has_audio === "boolean" ? { has_audio } : {}), observed: new Date(now).toISOString(),
  };
}
