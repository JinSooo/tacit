// The journal is local to the disposable recording device. It holds identifiers
// and receipts, never a second copy of the media. Every operation reopens it.
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "../../hub/src/backup-envelope.ts";
import { fullSync, replaceFile, syncDirectory } from "../../hub/src/file-operations.ts";
import { digest, interruptible, type Store } from "./transport.ts";
import type { Authority, Permit, Receipt } from "./recall.ts";

type Ledger = {
  pending: string[];
  published: { ids: string[]; request: string; receipt: Receipt }[];
  // Includes failed attempts even after their last object was cleaned up.
  versions: string[];
  withdrawn: string[];
  withdrawing: boolean;
};

const purpose = "experiment/recall/transfers/v1";
const busy = new Set<string>(); // The harness has one writer process per device.
const writing = new Set<string>(); // A timed-out PUT can outlive its caller.
const readers = new Map<string, Set<AbortController>>();

function journal(store: Store, key: string, state: Authority) {
  const owner = JSON.stringify([state.account, state.device, state.source, state.track]);
  const file = join(store.local, digest(Buffer.from(owner)) + ".enc");
  const load = (): Ledger => {
    let data: string;
    try { data = readFileSync(file, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return { pending: [], published: [], versions: [], withdrawn: [], withdrawing: false };
    }
    return unseal(data, key, purpose, owner) as Ledger;
  };
  const save = (record: Ledger) => {
    const next = file + ".next";
    const fd = openSync(next, "w", 0o600);
    try { writeFileSync(fd, seal(record, key, purpose, owner)); fullSync(fd); }
    finally { closeSync(fd); }
    replaceFile(next, file);
    syncDirectory(store.local);
  };
  return { file, load, save };
}

export function canRead(store: Store, key: string, state: Authority) {
  const saved = journal(store, key, state).load();
  return !saved.withdrawing && !saved.withdrawn.includes(state.version);
}

// A local withdrawal can be issued by a separately reopened session. Its
// signal must reach pending requests and sinks even before the next read.
export function watchWithdrawal(store: Store, key: string, state: Authority, run: AbortController) {
  const { file } = journal(store, key, state);
  const active = readers.get(file) ?? new Set<AbortController>();
  readers.set(file, active);
  active.add(run);
  return () => {
    active.delete(run);
    if (!active.size) readers.delete(file);
  };
}

async function reconcile(store: Store, log: ReturnType<typeof journal>, revoked: AbortSignal) {
  if (writing.has(log.file)) return false;
  const pending = log.load().pending;
  if (!pending.length) return true;
  // A slow first deletion must be able to advance the journal. Later
  // requests share the remaining batch budget; no pass waits indefinitely.
  const batch = AbortSignal.any([revoked, AbortSignal.timeout(5_000)]);
  for (const [index, name] of pending.entries()) {
    const signal = index === 0 ? AbortSignal.any([revoked, AbortSignal.timeout(30_000)]) : batch;
    if (!await interruptible(signal, () => store.discard(name, signal))) return false;
    signal.throwIfAborted();
    // Checkpoint only confirmed absence. Reopen after every await so a
    // concurrent withdrawal cannot lose its newly queued IDs or tombstones.
    const latest = log.load();
    latest.pending = latest.pending.filter(id => id !== name);
    log.save(latest);
  }
  return !log.load().pending.length;
}

export async function transfer(store: Store, key: string, permit: Permit, request: string,
  write: (put: Store["put"]) => Promise<Receipt>, check: () => void, verify: (prior: Receipt) => Promise<void>) {
  const log = journal(store, key, permit.state);
  if (busy.has(log.file)) throw Error("transfer in progress");
  busy.add(log.file);
  try {
    check();
    if (!canRead(store, key, permit.state)) throw Error("withdrawn");
    if (!await reconcile(store, log, permit.signal)) throw Error("cleanup unconfirmed");
    check();
    let saved = log.load();
    if (saved.withdrawing || saved.withdrawn.includes(permit.state.version)) throw Error("withdrawn");
    const existing = saved.published.find(it => it.request === request);
    if (existing) {
      // Acknowledgement may have been lost after the durable commit. Never
      // claim a missing or changed remote copy is still present.
      await verify(existing.receipt);
      check();
      if (!canRead(store, key, permit.state)) throw Error("withdrawn");
      return existing.receipt;
    }
    try {
      const receipt = await write(async (id, bytes, signal) => {
        check();
        // An independently reopened withdrawal can invalidate this writer.
        saved = log.load();
        if (saved.withdrawing) throw Error("withdrawn");
        if (!saved.versions.includes(permit.state.version)) saved.versions.push(permit.state.version);
        saved.pending.push(id);
        log.save(saved); // before the first byte can leave the recording device
        check();
        writing.add(log.file);
        try { await store.put(id, bytes, signal); }
        finally { writing.delete(log.file); }
      });
      check();
      saved = log.load();
      if (saved.withdrawing) throw Error("withdrawn");
      saved.published.push({ request, receipt, ids: saved.pending });
      saved.pending = [];
      log.save(saved);
      return receipt;
    } catch (error) {
      // Never use a switched account's credentials. Failure or an ambiguous
      // response leaves a durable cleanup obligation, blocking the next PUT.
      if (!permit.signal.aborted) await reconcile(store, log, permit.signal).catch(() => false);
      throw error;
    }
  } finally { busy.delete(log.file); }
}

// Persist the denial even when offline. A writer whose response is still in
// flight must settle before absence can be confirmed. A retry can always reopen.
export async function withdraw(store: Store, key: string, permit: Permit) {
  permit.signal.throwIfAborted();
  const { state } = permit;
  if (state.state !== "pending-removal" && state.state !== "deleted") throw Error("no withdrawal requested");
  const log = journal(store, key, state);
  const record = log.load();
  // Acknowledgement of a completed removal can be replayed after another
  // version at the same cut has started playing. Leave that generation alone.
  if (record.withdrawn.includes(state.version)) return true;
  record.withdrawing = true;
  if (!record.versions.includes(state.version)) record.versions.push(state.version);
  record.pending.push(...record.published.flatMap(item => item.ids));
  record.published = [];
  log.save(record);
  for (const reader of readers.get(log.file) ?? []) reader.abort();
  if (busy.has(log.file)) return false;
  busy.add(log.file);
  try {
    if (!await reconcile(store, log, permit.signal).catch(() => false)) return false;
    permit.signal.throwIfAborted();
    const latest = log.load();
    if (latest.pending.length) return false;
    latest.withdrawn.push(...latest.versions);
    log.save({ ...latest, versions: [], withdrawing: false });
    return true;
  } finally { busy.delete(log.file); }
}
