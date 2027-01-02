import { createHmac, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "./backup-envelope.ts";
import { object } from "./devices/envelope.ts";
import { fullSync, isSafeWindowsChild, removeFile, replaceFile, syncDirectory } from "./file-operations.ts";
import { validRecordingSecret, validSlot } from "./linked-archive.ts";
import type { FileReceipt } from "./linked-upload.ts";

export type Id = { generation: number; device_id: string; hub_id: string };
export type Issue = "busy" | "waiting" | "changed" | "empty" | "failed";
export type Progress = {
  last?: string; recordings?: number; pending?: number; issue?: Issue;
  archive_enabled?: boolean; archive_last?: string; archive_count?: number; archive_issue?: Issue;
};
export type Profile = Id & Progress & {
  slot: string; key: string; enabled: boolean; archive_session?: string;
  archive_audit?: { at: number; after?: string };
};
const name = "linked-audio-backup.json", inactive = "linked-audio-key.json", purpose = "linked-audio-backup/v1";
const archivePurpose = "linked-audio-archive-receipt/v1";
const failed = () => new Error("backup_failed");

function read(directory: string, path: string, key: string, use: string, aad: string) {
  if (process.platform === "win32" && !isSafeWindowsChild(directory, path)) throw failed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384) throw failed();
    return object(unseal(JSON.parse(readFileSync(fd, "utf8")), key, use, aad));
  } finally { closeSync(fd); }
}

function save(directory: string, file: string, key: string, use: string, aad: string, row: object, disable = false) {
  const path = join(directory, file), temp = path + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(seal(row, key, use, aad))); fullSync(fd); }
    finally { closeSync(fd); }
    replaceFile(temp, path);
    // An interrupted stop must never revive an enabled plan. Publish the
    // disabled state first, then keep its key away from the scheduler.
    if (disable) replaceFile(path, join(directory, inactive));
    syncDirectory(directory);
  } finally { removeFile(temp, { force: true }); }
}

export function readProfile(directory: string, key: () => string, identity: Id, activeOnly: boolean): Profile | undefined {
  let path = join(directory, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    path = join(directory, inactive);
    if (activeOnly || !lstatSync(path, { throwIfNoEntry: false })) return;
  }
  const row = read(directory, path, key(), purpose, name);
  if (!row || !validSlot(row.slot) || !validRecordingSecret(row.key) || typeof row.enabled !== "boolean" ||
      (row.archive_enabled !== undefined && typeof row.archive_enabled !== "boolean")) throw failed();
  if (row.hub_id !== identity.hub_id || row.device_id !== identity.device_id || row.generation !== identity.generation) return;
  if (row.enabled && path !== join(directory, name)) throw failed();
  return row as Profile;
}

export function saveProfile(directory: string, key: string, row: Profile) {
  save(directory, name, key, purpose, name, row, !row.enabled);
}

// One small encrypted record per file, independent of the mutable daily plan.
// Object names on the drive cannot be matched to local filenames without the
// device key. Never store a recording ID, title, plaintext or recovery key here.
export function archiveReceipts(directory: string, key: string) {
  const folder = join(directory, "linked-audio-receipts");
  if (!lstatSync(folder, { throwIfNoEntry: false })) {
    mkdirSync(folder, { mode: 0o700 });
    syncDirectory(directory);
  }
  const check = () => {
    if (!lstatSync(folder).isDirectory() ||
        (process.platform === "win32" && !isSafeWindowsChild(directory, folder))) throw failed();
  };
  // A lost finish can outlive local retention. Locate unresolved receipts
  // without opening every confirmed file or keeping a second plaintext index.
  check();
  const files = readdirSync(folder);
  const pending = new Set(files.filter(file => file.endsWith(".pending")));
  const confirmedFiles = new Set(files.filter(file => file.endsWith(".json")));
  const warnings = new Set(files.filter(file => file.endsWith(".warning")));
  const file = (name: string) => createHmac("sha256", key).update(archivePurpose + "/" + name).digest("hex");
  return {
    hasPending: pending.size > 0,
    // An alert belongs to one receipt. Never accumulate an unbounded list
    // inside the small profile, or clear another file's outstanding alert.
    hasWarnings: warnings.size > 0,
    warned(name: string) { return warnings.has(file(name) + ".warning"); },
    warning(names: string[]) {
      if (warnings.size) return names.filter(name => warnings.has(file(name) + ".warning")).sort()[0];
    },
    warn(name: string) {
      const marker = file(name) + ".warning";
      if (warnings.has(marker)) return;
      check();
      save(folder, marker, key, archivePurpose + "/warning", name, { verified: false });
      warnings.add(marker);
    },
    resolve(name: string) {
      if (!warnings.size) return;
      const marker = file(name) + ".warning";
      if (!warnings.has(marker)) return;
      check();
      removeFile(join(folder, marker), { force: true });
      syncDirectory(folder);
      warnings.delete(marker);
    },
    // Consider only currently authorized names. An expired local session
    // still has a receipt, but a withdrawn one is absent from the new proof.
    next(names: string[], after = "") {
      const known = names.filter(name => {
        const id = file(name);
        return confirmedFiles.has(id + ".json") || (pending.has(id + ".pending") && warnings.has(id + ".warning"));
      }).sort();
      return known.find(name => name > after) ?? known[0];
    },
    read(name: string, expired: boolean) {
      const id = file(name), unresolved = pending.has(id + ".pending");
      if (expired && !unresolved) return;
      check();
      const confirmed = !unresolved || !!lstatSync(join(folder, id + ".json"), { throwIfNoEntry: false });
      const path = join(folder, id + (confirmed ? ".json" : ".pending"));
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      const row = read(folder, path, key, archivePurpose, name);
      if (!row || row.confirmed !== confirmed || typeof row.tag !== "string" ||
          !/^[a-f0-9]{64}$/.test(row.tag) || !Number.isSafeInteger(row.bytes) || Number(row.bytes) <= 0) throw failed();
      if (confirmed && unresolved) {
        // Interruption after publishing the confirmed receipt but before
        // removing the pending one. Never downgrade a known delivery.
        removeFile(join(folder, id + ".pending"), { force: true });
        syncDirectory(folder);
      }
      return row as FileReceipt & { confirmed: boolean };
    },
    save(name: string, { tag, bytes }: FileReceipt, confirmed: boolean) {
      check();
      const id = file(name);
      save(folder, id + (confirmed ? ".json" : ".pending"), key, archivePurpose, name, { tag, bytes, confirmed });
      if (confirmed) {
        removeFile(join(folder, id + ".pending"), { force: true });
        syncDirectory(folder);
      }
    },
  };
}
