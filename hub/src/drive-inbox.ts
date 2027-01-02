import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmdirSync,
  statfsSync, writeSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { backupStageDirectory, openArchive, sameStagedFile } from "./backup-archive.ts";
import { recordingFile, recordingIndex } from "./linked-archive.ts";
import type { AudioProof } from "./linked-audio-proof.ts";
import { base64url, object, WireError } from "./devices/envelope.ts";
import { fullSync, isSafeWindowsChild, replaceFile, syncDirectory, unlinkFile } from "./file-operations.ts";
import { DriveObjects, chunkBytes, maxBytes, objectLimit, validHash, conflict, invalid, unavailable, same,
  type ObjectWrite } from "./drive-objects.ts";

// The writer can store an authenticated peer's encrypted archive but has no
// recovery keys. Object identifiers have a closed grammar, never a path.
type Peer = { role: string; platform: string; local_only: number; role_revision: number };
type Target = { path: string; scope: string; archive?: string; pausedArchive?: string; check(): void };
type Config = {
  work?: string;
  archiveKey?: string;
  acquire?(device: string): () => void;
  target(): Target | undefined;
  read(device: string): unknown;
  write(device: string, state: unknown): void;
};
type Identity = { dev: number; ino: number; birthtimeMs: number };
type Receipt = { last: string; bytes: number; sha256: string; upload: string; identity: Identity; mtime: number;
  recordings?: number; pending?: number };
type Staged = { upload: string; identity: Identity; local?: true; object?: string; publishing?: Receipt };
type Grant = {
  scope: string; revision: number; platform: string; slot: string;
  receipt?: Receipt; archiveFolder?: Identity; archiveCreating?: string; pending?: Staged; archivePending?: Staged;
};
type Snapshot = { slot: string; revision: string; through: number; session?: string };
type Transfer = {
  slot: string; upload: string; path: string; folder: string; destination: string; fd: number; stamp: Stats;
  snapshot?: Snapshot; phone?: PhoneFrames; bytes: number; hash: ReturnType<typeof createHash>; timer: ReturnType<typeof setTimeout>;
  release?: () => void; checking?: boolean; revoked?: boolean; object?: ObjectWrite;
};

const reserve = 256 * 1024 ** 2;
const timeout = 15 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const header = Buffer.from("TACIT-PHONE-FILE-1\n", "ascii");
const denied = () => new WireError(403, "请在主电脑上允许这台设备加入备份");
const full = () => new WireError(507, "主电脑上的备份空间不足");
const checked = <T>(fn: () => T): T => {
  try { return fn(); }
  catch (e) {
    if (e instanceof WireError) throw e;
    if (["ENOSPC", "EDQUOT"].includes((e as NodeJS.ErrnoException)?.code ?? "")) throw full();
    throw unavailable();
  }
};

function allowed(peer: Peer | undefined): peer is Peer {
  return !!peer && !peer.local_only && (peer.platform === "android" ? peer.role === "view" :
    ["mac", "windows"].includes(peer.platform) && ["admin", "view"].includes(peer.role));
}
function receipt(grant: Grant) {
  const { slot, receipt } = grant;
  return { slot, file: grant.platform === "android" ? "Phone-" + slot.slice(0, 8) + ".tacit-phone" : recordingFile(slot),
    ...(receipt ? { last: receipt.last, bytes: receipt.bytes, recordings: receipt.recordings, pending: receipt.pending } : {}) };
}
function selection(scope: string, device: string, peer: Peer, grant?: Grant) {
  return createHash("sha256").update(JSON.stringify([scope, device, peer.role_revision, grant?.slot])).digest("hex");
}
function archiveSession(grant?: Grant, activation?: string) {
  return grant && activation ?
    createHash("sha256").update(JSON.stringify([grant.slot, grant.scope, activation])).digest("hex") : undefined;
}
function folderFor(target: Target, create = false) {
  target.check();
  const path = join(target.path, "Devices");
  if (create && !lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(target.path);
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path ||
      (process.platform === "win32" && !isSafeWindowsChild(target.path, path))) throw unavailable();
  return path;
}
function objectFolder(target: Target, grant: Grant, creation?: { config: Config; device: string }) {
  const root = folderFor(target, !!creation);
  const prefix = grant.platform === "android" ? "Phone-" : "Computer-";
  const path = join(root, prefix + grant.slot.slice(0, 8) + ".archive");
  const valid = (name: string, info?: Stats) => info?.isDirectory() && grant.archiveFolder && owns(grant.archiveFolder, info) &&
    realpathSync(name) === name && (process.platform !== "win32" || isSafeWindowsChild(root, name));
  let dir = lstatSync(path, { throwIfNoEntry: false });
  if (!dir && !grant.archiveFolder) {
    if (!creation) return;
    // A crash before the local claim must not leave the public folder
    // looking like a stranger. Journal a private sibling before renaming it.
    const token = randomUUID(), temp = join(root, "." + token + ".part");
    mkdirSync(temp, { mode: 0o700 });
    const info = lstatSync(temp);
    grant.archiveFolder = identity(info);
    grant.archiveCreating = token;
    if (!valid(temp, info)) throw conflict();
    const { config, device } = creation;
    try {
      syncDirectory(root);
      config.write(device, grant);
    } catch (error) {
      // A failed sync may follow a successful write. Remove only an empty
      // sibling that is provably ours and whose claim did not take effect.
      try {
        const prior = object(config.read(device));
        if (prior?.slot === grant.slot && !prior.archiveFolder && valid(temp, lstatSync(temp))) rmdirSync(temp);
      } catch { /* Leave any uncertain folder alone. */ }
      throw error;
    }
  }
  if (!dir && grant.archiveCreating) {
    if (!uuid.test(grant.archiveCreating)) throw conflict();
    const temp = join(root, "." + grant.archiveCreating + ".part");
    if (!valid(temp, lstatSync(temp, { throwIfNoEntry: false }))) throw conflict();
    if (!creation) return;
    target.check();
    const pending = object(creation.config.read(creation.device));
    if (pending?.slot !== grant.slot || pending.archiveCreating !== grant.archiveCreating ||
        lstatSync(path, { throwIfNoEntry: false })) throw conflict();
    replaceFile(temp, path);
    syncDirectory(root);
    dir = lstatSync(path);
  }
  // The short suffix is for display only. A foreign folder must not be adopted.
  if (!valid(path, dir)) throw conflict();
  delete grant.archiveCreating;
  return path;
}
function destinationFor(target: Target, grant: Grant, archive: boolean) {
  const dir = archive ? objectFolder(target, grant) : folderFor(target);
  if (!dir) throw conflict();
  return dir;
}
function regular(folder: string, path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1 ||
      (process.platform === "win32" && !isSafeWindowsChild(folder, path))) throw conflict();
  return file;
}
function identity({ dev, ino, birthtimeMs }: Stats): Identity { return { dev, ino, birthtimeMs }; }
function owns(id: Identity, file: Stats) {
  return id.dev === file.dev && id.ino === file.ino && id.birthtimeMs === file.birthtimeMs;
}
function published(row: Receipt, file: Stats) {
  return owns(row.identity, file) && row.bytes === file.size && row.mtime === file.mtimeMs;
}
function read(fd: number, offset: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buffer, done, length - done, offset + done);
    if (!n) throw conflict();
    done += n;
  }
  return buffer;
}

// Only framing can be checked here. The phone verifies all authentication
// tags when opening the file; a receipt is not proof of recoverability.
class PhoneFrames {
  private cursor = 0;
  private total = 0;
  private end?: number;
  private namespace?: string;
  private previous?: string;
  private readonly names = new Set<string>();

  // Parse each small header from the chunk we already read back. Only a
  // header split across chunks needs a separate read. Finishing a large
  // phone backup must not seek synchronously through every clip again.
  accept(fd: number, start: number, stored: Buffer) {
    const limit = start + stored.length;
    const at = (pos: number, n: number) => pos < start ? read(fd, pos, n) : stored.subarray(pos - start, pos - start + n);
    if (!this.cursor) {
      if (limit < header.length) return;
      if (!at(0, header.length).equals(header)) throw conflict();
      this.cursor = header.length;
    }
    while (this.cursor < limit && this.end === undefined) {
      const n = at(this.cursor, 1)[0]!;
      if (!n) {
        if (this.previous !== "index") throw conflict();
        this.end = this.cursor + 33;
        break;
      }
      if (this.previous === "index" || this.names.size >= 100_001) throw conflict();
      if (this.cursor + 1 + n + 4 > limit) return;
      const frame = at(this.cursor + 1, n + 4);
      const name = frame.toString("latin1", 0, n);
      const part = /^(tacit-phone-v1-[a-f0-9]{32}-)(index|(?:text|pcm|point)-[a-f0-9]{64})$/.exec(name);
      if (!part || this.names.has(name) || this.namespace && this.namespace !== part[1]) throw conflict();
      const kind = part[2]!.split("-")[0]!;
      // Same order and limits as PhoneBackupDocument.kt on Android.
      const valid = this.previous === undefined ? kind === "text" :
        this.previous === "text" ? kind !== "index" :
        this.previous === "pcm" ? kind === "pcm" || kind === "point" : kind === "index";
      if (!valid) throw conflict();
      const max = kind === "index" ? 16384 : (kind === "point" ? 16 : 1) * 1024 ** 2 + 28;
      const length = frame.readUInt32BE(n);
      if (length < 29 || length > max || this.total + length > 64 * 1024 ** 3) throw conflict();
      this.namespace = part[1];
      this.names.add(name);
      this.previous = kind;
      this.total += length;
      this.cursor += 1 + n + 4 + length;
    }
    if (this.end !== undefined && limit > this.end) throw conflict();
  }

  finish(size: number) {
    if (this.end !== size) throw conflict();
  }
}

export class DriveInbox {
  private readonly active = new Map<string, Transfer>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly objects?: DriveObjects;

  constructor(private readonly config: Config) {
    if (config.work && config.archiveKey) this.objects = new DriveObjects(config.work, config.archiveKey);
  }

  private grant(target: Target, device: string, peer: Peer): Grant | undefined {
    const row = object(this.config.read(device));
    if (!row || row.scope !== target.scope || row.revision !== peer.role_revision || row.platform !== peer.platform ||
        typeof row.slot !== "string" || !uuid.test(row.slot)) return;
    return row as Grant;
  }

  // Reading device settings never wakes a disconnected drive.
  describe(device: string, peer: Peer | undefined, forPhone = false) {
    if (!allowed(peer)) return;
    try {
      const target = this.config.target();
      if (!target) return;
      const grant = this.grant(target, device, peer);
      const session = forPhone && peer.platform === "android" && this.objects &&
        archiveSession(grant, target.archive ?? target.pausedArchive);
      return { selection: selection(target.scope, device, peer, grant), ...(grant ? {
        join: { ...receipt(grant), ...(session ? { archive: true, archive_session: session } : {}) },
      } : {}) };
    } catch { return; }
  }

  configure(device: string, peer: Peer | undefined, input: Record<string, unknown> | null) {
    if (!allowed(peer)) throw denied();
    if (!input || Object.keys(input).length !== 2 || typeof input.enabled !== "boolean") throw invalid();
    return checked(() => {
      const target = this.config.target();
      if (!target) throw conflict();
      const current = this.grant(target, device, peer);
      if (selection(target.scope, device, peer, current) !== input.selection) throw conflict();
      if (!input.enabled) {
        this.config.write(device, null);
        if (current) this.objects?.cancel(current.slot);
        this.snapshots.delete(device);
        this.revoke(device);
        // Refusing access must not depend on a stale upload being removable.
        if (current?.pending?.local || current?.archivePending?.local) {
          try {
            const release = this.config.acquire?.(device);
            try { this.discardInterrupted(current); } finally { release?.(); }
          } catch {} // A live writer keeps ownership until it stops.
        }
        return { ok: true };
      }
      if (current) return { ok: true };
      const folder = folderFor(target, true);
      const grant: Grant = { scope: target.scope, revision: peer.role_revision, platform: peer.platform, slot: randomUUID() };
      if (regular(folder, join(folder, receipt(grant).file))) throw conflict();
      this.config.write(device, grant);
      return { ok: true };
    });
  }

  private revoke(device: string) {
    const tx = this.active.get(device);
    if (tx) tx.revoked = true;
    this.cancel(device);
  }

  private cancel(device: string) {
    const tx = this.active.get(device);
    if (!tx) return;
    this.active.delete(device);
    clearTimeout(tx.timer);
    try { if (tx.fd >= 0) closeSync(tx.fd); } catch {}
    try {
      if (realpathSync(tx.folder) !== tx.folder) return;
      const file = regular(tx.folder, tx.path);
      if (file && sameStagedFile(tx.stamp, file)) unlinkFile(tx.path);
    } catch {} // Never remove a replacement, a link, or a completed backup.
    finally { tx.release?.(); }
  }

  stop() {
    this.objects?.stop();
    this.snapshots.clear();
    for (const device of this.active.keys()) this.cancel(device);
  }

  invalidate(get: (device: string) => Peer | undefined) {
    for (const [id, snapshot] of this.snapshots) {
      if (this.describe(id, get(id))?.join?.slot !== snapshot.slot) this.snapshots.delete(id);
    }
    for (const [id, tx] of this.active) if (this.describe(id, get(id))?.join?.slot !== tx.slot) this.revoke(id);
  }

  // A process can exit between the rename and the local receipt update.
  // Reconcile only the exact file previously flushed for publication.
  private reconcile(device: string, target: Target, grant: Grant, key: "pending" | "archivePending") {
    const saved = grant[key]?.publishing;
    if (!saved) return;
    const name = grant[key]?.object;
    if (!!name !== (key === "archivePending")) throw conflict();
    if (name) objectLimit(name, grant.platform !== "android");
    const folder = destinationFor(target, grant, !!name);
    const current = regular(folder, join(folder, name ?? receipt(grant).file));
    if (current && published(saved, current)) {
      if (name) {
        if (!this.objects) throw conflict();
        this.objects.record(grant.slot, name, saved.sha256);
      } else grant.receipt = saved;
      delete grant[key];
      this.config.write(device, grant);
    }
  }

  // Only the sealed receipt from this installation can authorize cleanup.
  // Older receipts and uploads to other volumes use the destination folder.
  private discard(pending?: Staged, destination?: string) {
    if (!pending || !uuid.test(pending.upload)) return;
    const folder = pending.local ? this.config.work && realpathSync(this.config.work) : destination;
    if (!folder) return;
    const old = join(folder, "." + pending.upload + ".part"), file = regular(folder, old);
    if (file && owns(pending.identity, file)) unlinkFile(old);
  }

  // The caller holds the device's writer lock and has authenticated the
  // receipt. Never visit a disconnected drive or change publication state.
  discardInterrupted(state: unknown) {
    const grant = object(state) as Partial<Grant> | undefined;
    for (const pending of [grant?.pending, grant?.archivePending]) {
      if (pending?.local === true) this.discard(pending);
    }
  }

  private begin(device: string, target: Target, grant: Grant, snapshot?: Snapshot, item?: ObjectWrite) {
    if (this.active.has(device) && !!this.active.get(device)?.object !== !!item) throw conflict();
    this.cancel(device);
    const release = this.config.acquire?.(device);
    try {
      return this.startUpload(device, target, grant, snapshot, release, item);
    } catch (error) {
      if (this.active.has(device)) this.cancel(device);
      else release?.();
      throw error;
    }
  }

  private startUpload(device: string, target: Target, grant: Grant, snapshot?: Snapshot, release?: () => void, item?: ObjectWrite) {
    const key = item ? "archivePending" : "pending";
    const destination = item ? destinationFor(target, grant, true) : folderFor(target, true);
    this.discard(grant[key], destination);
    const previous = regular(destination, join(destination, item?.name ?? receipt(grant).file));
    if (item ? (item.previous ? !same(item.previous, previous) : !!previous) :
        (previous && (!grant.receipt || !published(grant.receipt, previous)))) throw conflict();
    const folder = backupStageDirectory(destination, this.config.work);
    const upload = randomUUID(), path = join(folder, "." + upload + ".part");
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    let stamp: Stats;
    try { stamp = fstatSync(fd); }
    catch (error) { closeSync(fd); throw error; }
    const timer = setTimeout(() => this.cancel(device), timeout);
    timer.unref();
    this.active.set(device, { slot: grant.slot, upload, path, folder, destination, fd, stamp, snapshot, release,
      bytes: 0, object: item, phone: !item && grant.platform === "android" ? new PhoneFrames() : undefined, hash: createHash("sha256"), timer });
    const pending = { upload, identity: identity(stamp), ...(item ? { object: item.name } : {}),
      ...(folder !== destination ? { local: true } : {}) };
    this.config.write(device, { ...grant, [key]: pending });
    return { upload, chunk_bytes: chunkBytes };
  }

  private append(tx: Transfer, request: Record<string, unknown>) {
    if (typeof request.data !== "string" || !request.data.length || request.data.length > Math.ceil(chunkBytes * 4 / 3)) throw invalid();
    const bytes = base64url(request.data);
    if (!bytes || bytes.length > chunkBytes) throw invalid();
    if (tx.object && tx.bytes + bytes.length > tx.object.bytes) throw conflict();
    if (tx.bytes + bytes.length > maxBytes) throw full();
    if (tx.bytes % (16 * 1024 * 1024) < chunkBytes) {
      const fs = statfsSync(tx.folder);
      if (fs.bavail * fs.bsize < reserve + 16 * 1024 ** 2) throw full();
    }
    let done = 0;
    while (done < bytes.length) {
      const n = writeSync(tx.fd, bytes, done, bytes.length - done, tx.bytes + done);
      if (!n) throw unavailable();
      done += n;
    }
    tx.stamp = fstatSync(tx.fd);
    const stored = read(tx.fd, tx.bytes, bytes.length);
    if (!stored.equals(bytes)) throw conflict();
    tx.phone?.accept(tx.fd, tx.bytes, stored);
    tx.hash.update(stored);
    tx.bytes += bytes.length;
    tx.timer.refresh();
    return { next: tx.bytes };
  }

  // File providers sometimes tag an open .part between chunks. Compare the
  // exact prefix already acknowledged to the sender, outside the SQL writer.
  // Use a separate handle: revoking access closes the original immediately.
  private async recheck(device: string, tx: Transfer, file: Stats) {
    const active = () => this.active.get(device) === tx;
    if (tx.revoked) throw denied();
    if (!active() || tx.checking) throw conflict();
    tx.checking = true;
    try {
      const input = await open(tx.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!active() || !same(file, await input.stat())) throw conflict();
        const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(Math.min(chunkBytes, tx.bytes));
        for (let offset = 0; offset < tx.bytes;) {
          if (!active()) throw conflict();
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, tx.bytes - offset), offset);
          if (!bytesRead) throw conflict();
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (!hash.digest().equals(tx.hash.copy().digest()) || !same(file, await input.stat())) throw conflict();
      } finally { await input.close(); }
      if (!active() || !same(file, fstatSync(tx.fd)) || !same(file, regular(tx.folder, tx.path))) throw conflict();
      tx.stamp = file;
    } catch (error) {
      if (tx.revoked) throw denied();
      if (active()) this.cancel(device);
      if (error instanceof WireError) throw error;
      throw unavailable();
    } finally { tx.checking = false; }
  }

  private objectRequest(device: string, target: Target, grant: Grant, session: string, request: Record<string, unknown>, snapshot?: Snapshot) {
    const objects = this.objects;
    if (!objects) throw denied();
    const { name, bytes, sha256, prior, head } = request;
    const computer = grant.platform !== "android";
    if (typeof name !== "string") throw invalid();
    const limit = objectLimit(name, computer);
    const reading = request.action === "archive-read";
    const index = !computer && name.endsWith("-index");
    const offset = request.offset === undefined ? 0 : request.offset;
    if (reading) {
      if (typeof head !== "boolean" || (computer && !head) || typeof offset !== "number" ||
          !Number.isSafeInteger(offset) || offset < 0 || offset % chunkBytes !== 0 || (head && offset)) throw invalid();
    } else if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 28 || bytes > limit || !validHash(sha256) ||
        (prior === undefined ? request.create !== true : !index || request.create !== undefined || !validHash(prior))) throw invalid();
    let folder = objectFolder(target, grant);
    if (!folder && !reading && prior === undefined) {
      folder = objectFolder(target, grant, { config: this.config, device });
    }
    const path = folder && join(folder, name);
    const current = folder && path ? regular(folder, path) : undefined;
    if (!current || !path) {
      // Reconstructing a lost index as a new archive would orphan every
      // earlier point. Missing immutable blocks can be uploaded again.
      if (prior !== undefined || (index && objects.has(grant.slot, name))) throw conflict();
      if (reading) return { found: false };
    } else {
      if ((!reading && prior === undefined) || current.size < 28 || current.size > limit ||
          (reading && Number(offset) >= current.size)) throw conflict();
      const result = objects.inspect(request, grant.slot, session, path, name, current,
        reading && !head ? Number(offset) : undefined);
      if (typeof result === "function") return result;
      if (reading) return { found: true, bytes: current.size, tag: result.tag,
        ...(head ? {} : { offset, data: result.data }) };
      if (result.tag !== prior) throw conflict();
    }
    return this.begin(device, target, grant, snapshot, { name, session, bytes: bytes as number, sha256: sha256 as string, previous: current });
  }

  transfer(device: string, peer: Peer, request: Record<string, unknown>, now: number, proof?: (through?: number) => AudioProof & { through: number }) {
    if (!allowed(peer)) throw denied();
    return checked(() => {
      const target = this.config.target();
      const grant = target && this.grant(target, device, peer);
      const session = this.objects && archiveSession(grant, target?.archive);
      const live = this.active.get(device);
      if (live && (live.slot !== grant?.slot || (live.object && live.object.session !== session))) this.revoke(device);
      // A provider can evict the archive folder after rename but before our
      // receipt was saved. Keep its journal until an authorized archive
      // operation can see it again. Daily backups must still be usable.
      const archive = typeof request.action === "string" && request.action.startsWith("archive-");
      const key = archive ? "archivePending" : "pending";
      if (!archive && grant && target) this.reconcile(device, target, grant, key);
      if (request.action === "status") {
        if (!grant || !target) return { available: false };
        target.check();
        const offer = session ?? (this.objects && archiveSession(grant, target.pausedArchive));
        return { available: true, ...receipt(grant), ...(offer ? { archive: true, archive_session: offer } : {}) };
      }
      if (!target || !grant || request.slot !== grant.slot) throw denied();
      const computer = grant.platform !== "android";
      if (request.action === "proof" && computer && proof) {
        target.check();
        const { revision, allowed, expired, through } = proof();
        this.snapshots.set(device, { slot: grant.slot, revision, through, session });
        return { revision, allowed, ...(expired?.length ? { expired } : {}) };
      }
      if (archive) {
        if (target.pausedArchive) throw unavailable();
        if (!session || (!computer && request.session !== session)) throw denied();
        if (request.action === "archive-read" || request.action === "archive-begin") {
          const snapshot = this.snapshots.get(device);
          if (computer && (!proof || snapshot?.slot !== grant.slot || snapshot.session !== session ||
              snapshot.revision !== request.revision || proof(snapshot.through).revision !== snapshot.revision)) throw conflict();
          this.reconcile(device, target, grant, key);
          return this.objectRequest(device, target, grant, session, request, snapshot);
        }
      }
      if (request.action === "begin") {
        const snapshot = this.snapshots.get(device);
        if (computer && (!proof || snapshot?.slot !== grant.slot || snapshot.revision !== request.revision ||
            proof(snapshot.through).revision !== snapshot.revision)) throw conflict();
        this.snapshots.delete(device);
        return this.begin(device, target, grant, snapshot);
      }
      if (request.action === "finish" && grant.receipt?.upload === request.upload &&
          grant.receipt && grant.receipt.bytes === request.bytes && grant.receipt.sha256 === request.sha256) {
        const folder = folderFor(target), file = regular(folder, join(folder, receipt(grant).file));
        if (!file || !published(grant.receipt, file)) throw conflict();
        return { ...receipt(grant), sha256: grant.receipt.sha256 };
      }
      const tx = this.active.get(device);
      const pending = grant[key];
      if (!tx || tx.slot !== grant.slot || request.upload !== tx.upload || pending?.upload !== tx.upload ||
          !!tx.object !== archive || tx.object?.name !== pending.object) throw conflict();
      const action = archive ? (request.action as string).slice("archive-".length) : request.action;
      if (action === "abort") { this.cancel(device); return { ok: true }; }
      if (tx.checking) throw conflict();
      try {
        if (action !== "chunk" && action !== "finish") throw invalid();
        if (action === "chunk" ? request.offset !== tx.bytes : request.bytes !== tx.bytes) throw conflict();
        if (destinationFor(target, grant, archive) !== tx.destination) throw conflict();
        const current = regular(tx.folder, tx.path);
        if (!current || tx.stamp.size !== tx.bytes || !sameStagedFile(tx.stamp, current) ||
            !same(current, fstatSync(tx.fd))) throw conflict();
        if (tx.stamp.ctimeMs !== current.ctimeMs) return () => this.recheck(device, tx, current);
        if (action === "chunk") return this.append(tx, request);
        if (tx.object && (request.sha256 !== tx.object.sha256 || tx.bytes !== tx.object.bytes)) throw conflict();
        if (tx.hash.digest("hex") !== request.sha256) throw conflict();
        if (computer) {
          if (!proof || !tx.snapshot || tx.snapshot.revision !== request.revision ||
              proof(tx.snapshot.through).revision !== tx.snapshot.revision ||
              (!archive && (!Number.isSafeInteger(request.recordings) || Number(request.recordings) <= 0 ||
              !Number.isSafeInteger(request.pending) || Number(request.pending) < 0))) throw conflict();
          const recording = openArchive(tx.path);
          try { if (!recordingIndex(recording)) throw conflict(); }
          finally { recording.close(); }
        } else if (!archive) {
          if (!tx.phone) throw conflict();
          tx.phone.finish(tx.bytes);
        }
        fullSync(tx.fd);
        const dest = join(tx.destination, tx.object?.name ?? receipt(grant).file);
        if (!same(tx.stamp, fstatSync(tx.fd))) throw conflict();
        closeSync(tx.fd);
        tx.fd = -1;
        const closed = regular(tx.folder, tx.path);
        if (!closed || !owns(identity(tx.stamp), closed) || closed.size !== tx.bytes ||
            (process.platform !== "win32" && !same(tx.stamp, closed))) throw conflict();
        tx.stamp = closed;
        const ready: Receipt = { upload: tx.upload, bytes: tx.bytes, sha256: request.sha256 as string,
          last: new Date(now).toISOString(), identity: identity(closed), mtime: closed.mtimeMs,
          ...(computer && !archive ? { recordings: Number(request.recordings), pending: Number(request.pending) } : {}) };
        pending.publishing = ready;
        this.config.write(device, grant);
        // Syncing and persisting a pending receipt can outlast a local settings
        // change in another process. Never publish under an old authorization.
        const finalTarget = this.config.target();
        const finalGrant = finalTarget && this.grant(finalTarget, device, peer);
        if (!finalTarget || finalGrant?.slot !== grant.slot || finalGrant[key]?.upload !== tx.upload ||
            this.active.get(device) !== tx || (tx.object && archiveSession(finalGrant, finalTarget?.archive) !== tx.object.session)) throw denied();
        if (destinationFor(finalTarget, finalGrant, archive) !== tx.destination || !same(tx.stamp, regular(tx.folder, tx.path))) throw conflict();
        const before = regular(tx.destination, dest);
        if (tx.object ? (tx.object.previous ? !same(tx.object.previous, before) : !!before) :
            (before && (!grant.receipt || !published(grant.receipt, before)))) throw conflict();
        replaceFile(tx.path, dest);
        clearTimeout(tx.timer);
        this.active.delete(device);
        try {
          syncDirectory(tx.destination);
          if (tx.folder !== tx.destination) syncDirectory(tx.folder);
          if (tx.object) this.objects!.record(grant.slot, tx.object.name, ready.sha256);
          else grant.receipt = ready;
          delete grant[key];
          this.config.write(device, grant);
        } finally { tx.release?.(); }
        if (tx.object) return { bytes: ready.bytes, tag: ready.sha256 };
        return { ...receipt(grant), sha256: ready.sha256 };
      } catch (error) {
        if (this.active.get(device) === tx) this.cancel(device);
        throw error;
      }
    });
  }
}
