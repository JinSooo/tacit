import type { CloudTarget } from "./backup-cloud.ts";
import type { MediaObject } from "./backup-originals.ts";

export const defaultKeep = 3;
export const maxKeep = 100_000;
export function retentionCount(value: string | undefined) {
  if (value === undefined) return defaultKeep;
  if (!/^[1-9]\d{0,5}$/.test(value) || Number(value) > maxKeep) throw unsafeCleanup();
  return Number(value);
}
export const unsafeCleanup = () => Object.assign(new Error("backup_cleanup_unsafe"), { code: "backup_cleanup_unsafe" });
export const changedPlan = () => Object.assign(new Error("backup_plan_changed"), { code: "backup_plan_changed" });

// Reference amounts only. Neither a bucket nor a WebDAV subfolder represents an entire account.
export function storageReference(target?: Pick<CloudTarget, "provider" | "endpoint">) {
  const host = target && new URL(target.endpoint).hostname;
  let limit_bytes = null, monthly_upload_bytes = null;
  if (host && target.provider === "s3" && (/^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(host) ||
      /^s3\.[a-z0-9-]+\.backblazeb2\.com$/.test(host))) limit_bytes = 10_000_000_000;
  if (host && target.provider === "webdav") {
    if (/^[a-z0-9-]+\.(teracloud\.jp|infini-cloud\.net)$/.test(host)) limit_bytes = 20_000_000_000;
    if (host === "dav.jianguoyun.com") monthly_upload_bytes = 1_000_000_000;
  }
  return { limit_bytes, monthly_upload_bytes };
}

export type UploadMonth = { month: string; bytes: number };

// The counter travels only in the encrypted, local destination profile. It
// covers successful PUT requests from this computer, not the whole account.
export function monthlyUploads(previous?: UploadMonth, bytes = 0, now = new Date()): UploadMonth {
  const month = now.getFullYear() + "-" + (now.getMonth() + 1);
  return { month, bytes: (previous?.month === month ? previous.bytes : 0) + bytes };
}

export function spaceWarning(used: number, added: number, reference: ReturnType<typeof storageReference>, available?: number,
  uploaded = 0) {
  if (available !== undefined && added >= available) return "disk";
  if (reference.limit_bytes && used + added >= reference.limit_bytes * 0.9) return "storage";
  if (reference.monthly_upload_bytes && uploaded + added >= reference.monthly_upload_bytes * 0.9) return "upload";
  return null;
}

export type BlockRef = { size: number; media?: MediaObject };
export type IndexedPoint = { id: string; digest: string; size: number };

// Only accept references from authenticated manifests, newest first. Never enumerate a
// bucket for "unreferenced" objects: an upload may be unfinished or belong to another writer.
export class BackupInventory {
  readonly points: IndexedPoint[] = [];
  readonly retained = new Map<string, BlockRef>();
  readonly expired = new Map<string, number>();
  // If archiving stopped, ordinary snapshots no longer include the archive.
  // Protect its last complete point without retaining every intervening day.
  pinned?: IndexedPoint;
  used = 0;
  reclaimable = 0;

  constructor(readonly keep: number) {}

  addPoint(index: IndexedPoint, refs: Iterable<[string, BlockRef]>, archive = false) {
    if (archive && !this.pinned) this.pinned = index;
    const keep = this.points.length < this.keep || index === this.pinned;
    this.points.push(index);
    this.used += index.size;
    if (!keep) this.reclaimable += index.size;
    for (const [hash, block] of refs) {
      const prior = this.retained.get(hash);
      const size = prior?.size ?? this.expired.get(hash);
      if (size !== undefined) {
        if (size !== block.size || (prior && prior.media?.name !== block.media?.name)) throw unsafeCleanup();
        if (!prior && keep) {
          this.expired.delete(hash);
          this.reclaimable -= size;
          this.retained.set(hash, block);
        }
        continue;
      }
      this.used += block.size;
      if (keep) this.retained.set(hash, block);
      else {
        this.expired.set(hash, block.size);
        this.reclaimable += block.size;
      }
    }
    if (!Number.isSafeInteger(this.used)) throw unsafeCleanup();
  }

  references(hash: string) {
    return this.retained.has(hash) || this.expired.has(hash);
  }
}
