import { randomBytes } from "node:crypto";
import { seal, sealBytes, unseal, unsealBytes } from "../../hub/src/backup-envelope.ts";
import { decode, rate, type Codec, type Media, type Piece } from "./media.ts";
import { digest, interruptible, maxObject, randomID, type ReadProgress, type Store } from "./transport.ts";
import { canRead, transfer, watchWithdrawal } from "./transfers.ts";

// This prototype takes the latest decision from the recording device on every read.
// Never reconstruct authority from a remote listing, a backup point or the receipt.
export type Authority = {
  source: string; device: string; account: string; track: "mic" | "system" | "screen";
  version: string; cut: number; expires: number; consent: boolean;
  playable: readonly Interval[]; // source-device transcript evidence, independent from the receipt
  state: "ready" | "processing" | "deleted" | "private" | "revoked" | "pending-removal" | "unknown";
};
// A snapshot is usable for one uninterrupted authorization period. Even if
// an account or permission switches back, older permits stay cancelled.
export type Permit = Readonly<{ state: Readonly<Authority>; signal: AbortSignal }>;
export class Authorization {
  #controller = new AbortController();
  #current: Permit;
  constructor(state: Authority) { this.#current = this.snapshot(state); }
  get current() { return this.#current; }
  replace(state: Authority) {
    const previous = this.#controller;
    this.#controller = new AbortController();
    this.#current = this.snapshot(state);
    previous.abort();
  }
  private snapshot(state: Authority): Permit {
    const playable = Object.freeze(state.playable.map(p => Object.freeze({ ...p })));
    return Object.freeze({ state: Object.freeze({ ...state, playable }), signal: this.#controller.signal });
  }
}
export type Receipt = { name: string; box: string };
type Part = { first: number; end: number; at: number; until: number; leading: number };
type Group = { id: string; total: number; hash: string; parts: Part[] };
type Index = { codec: Codec; groups: Group[]; length: number };
export type Interval = { first: number; end: number }; // sample, not a wall-clock range
export const newKey = () => randomBytes(32).toString("hex");
const purpose = "experiment/recall/v1/";
const authority = (s: Authority) => JSON.stringify([s.device, s.account, s.source, s.version, s.track, s.cut, s.expires]);
const binding = (scope: string, name: string, codec: Codec, group: string, p: Part) =>
  JSON.stringify([scope, name, codec, group, p.first, p.end, p.at, p.until, p.leading]);
const expectLive = (permit: Permit, signal: AbortSignal) => {
  permit.signal.throwIfAborted();
  signal.throwIfAborted();
  const now = permit.state;
  if (!now.consent || now.state !== "ready" || !Number.isSafeInteger(now.expires) || now.expires <= Date.now())
    throw Error("not authorized");
  return now;
};

// Give each PUT or read-back its own limit. Progress on a long recording
// never extends the recording device's original authorization.
function requestIO<T>(signal: AbortSignal, operation: (live: AbortSignal) => Promise<T>) {
  const live = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  return interruptible(live, () => operation(live));
}

// The only writer is the synthetic fixture harness. No method here can release a local original.
export async function stage(store: Store, media: Media, key: string, permit: Permit) {
  const state = expectLive(permit, permit.signal);
  const scope = authority(state);
  const untilExpiry = Math.max(0, Math.min(2_147_483_647, state.expires - Date.now()));
  const signal = AbortSignal.any([permit.signal, AbortSignal.timeout(untilExpiry)]);
  if (!key || (state.track === "screen") !== (media.codec === "jpeg")) throw Error("wrong source");
  const request = digest(Buffer.from(JSON.stringify([scope, media.codec, media.groups.map(group =>
    group.map(p => [p.samples, p.leading, digest(p.encoded)]))])));
  const check = () => { expectLive(permit, signal); };
  return transfer(store, key, { state, signal }, request,
    put => writeAndVerify(store, put, media, key, scope, signal, check), check, async receipt => {
      const index = unseal(receipt.box, key, purpose + "index", scope + receipt.name) as Index;
      for (const { id, total, hash } of index.groups) {
        check();
        const { offset, body } = await requestIO(signal, live => store.read(id, { first: 0, end: total, total }, live));
        if (offset || body.length !== total || digest(body) !== hash) throw Error("object changed");
      }
    });
}

async function writeAndVerify(store: Store, put: Store["put"], media: Media, key: string, scope: string,
  signal: AbortSignal, check: () => void) {
  const name = randomID();
  const index: Index = { codec: media.codec, groups: [], length: 0 };
  let single = store.wholeOnly;
  async function writeGroup(group: Piece[], learn = false) {
    const id = randomID(), boxes: Buffer[] = [], parts: Part[] = [];
    let total = 0;
    for (const { encoded, samples, leading } of group) {
      if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(leading) || leading < 0 ||
          (media.codec === "flac" && samples > 5 * rate)) throw Error("wrong sample count");
      const part = { first: index.length, end: index.length + samples, at: total, until: total + 28 + encoded.length, leading };
      const aad = binding(scope, name, media.codec, id, part);
      boxes.push(sealBytes(encoded, key, purpose + "media", aad));
      parts.push(part);
      total = part.until;
      index.length = part.end;
    }
    if (total > maxObject) throw Error("large object");
    const bytes = Buffer.concat(boxes);
    check();
    await requestIO(signal, live => put(id, bytes, live));
    check();
    // On a fresh connection use the first real five-second block, with no
    // extra probe object. A one-byte range cannot stand in for verification.
    const read = (first: number) => requestIO(signal, live => store.read(id, { first, end: total, total }, live));
    let packet = await read(learn ? total - 1 : 0);
    check();
    if (learn) {
      single = packet.offset === 0;
      if (!single) {
        if (packet.offset !== total - 1 || !packet.body.equals(bytes.subarray(total - 1))) throw Error("bad probe");
        packet = await read(0);
      }
    }
    check();
    const { body, offset } = packet;
    if (offset || !body.equals(bytes)) throw Error("read-back mismatch");
    for (const [i, part] of parts.entries()) {
      check();
      const plain = unsealBytes(body.subarray(part.at, part.until), key, purpose + "media",
        binding(scope, name, media.codec, id, part));
      try {
        if (!plain.equals(group[i].encoded)) throw Error("encoded bytes changed");
        const test = await decode(media.codec, plain, part.end - part.first, part.leading, signal);
        test.fill(0);
      } finally { plain.fill(0); }
    }
    index.groups.push({ id, total, hash: digest(bytes), parts });
  }
  for (const group of media.groups) {
    if (!group.length || group.length > 6) throw Error("wrong group size");
    let rest = group;
    if (media.codec === "flac" && single === undefined) {
      await writeGroup([group[0]], true);
      rest = group.slice(1);
    }
    if (media.codec === "flac" && single) {
      for (const part of rest) await writeGroup([part]);
    } else if (rest.length) await writeGroup(rest);
  }
  if (!index.length) throw Error("empty media");
  check();
  return { name, box: seal(index, key, purpose + "index", scope + name) };
}

type Job = { group: Group; parts: Part[] };
export type Scheduling = "combined" | "start-early";
function plan(index: Index, request: Interval, policy: Scheduling): Job[] {
  const { first, end } = request;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) ||
      first < 0 || first >= end || end > index.length) throw Error("invalid selection");
  const jobs: Job[] = [];
  for (const group of index.groups) {
    const needed = group.parts.filter(p => p.end > first && p.first < end);
    // When there is at least 1.5 s to refill, the first FLAC part can start
    // playback by itself. Very short tails stay paired with the next part.
    if (policy === "start-early" && !jobs.length && needed.length > 1 && needed[0].end - first >= 1.5 * rate) {
      jobs.push({ group, parts: [needed.shift()!] });
    }
    for (let i = 0; i < needed.length; i += 2) {
      jobs.push({ group, parts: needed.slice(i, i + 2) });
    }
  }
  return jobs;
}

// Only the named sentence's sample window is exposed. In production the window
// must come from local, non-redacted transcript evidence, never from a remote object.
export type Grant = { receipt: Receipt; selection: Interval; permit: Permit };
export type Sink = (data: Buffer, signal: AbortSignal) => Promise<void> | void;
export type Metrics = { bytes: number; requests: number; firstReadyMS: number; completeMS: number; full: number };

export class Reader {
  private active?: AbortController;
  constructor(private store: Store, private key: string, private policy: Scheduling = "combined") {}
  stop() { this.active?.abort(); }
  async play(grant: Grant, sink: Sink, timeout = 8_000): Promise<Metrics> {
    this.stop();
    const run = new AbortController();
    const start = performance.now();
    const { permit } = grant;
    const receipt = { ...grant.receipt };
    const signal = AbortSignal.any([run.signal, permit.signal]);
    const selection = { ...grant.selection };
    const scope = authority(permit.state);
    const check = () => {
      const state = expectLive(permit, signal);
      if (!state.playable.some(p => Number.isSafeInteger(p.first) && Number.isSafeInteger(p.end) &&
        p.first <= selection.first && p.end >= selection.end)) throw Error("missing local time evidence");
      return state.expires;
    };
    const expires = check();
    if (!this.key) throw Error("missing key");
    if (!canRead(this.store, this.key, permit.state)) throw Error("withdrawn");
    if (!/^[a-f0-9]{48}$/.test(receipt.name) || !receipt.box || receipt.box.length > 4 * 1024 * 1024)
      throw Error("invalid receipt");
    const index = unseal(receipt.box, this.key, purpose + "index", scope + receipt.name) as Index;
    const jobs = plan(index, selection, this.policy);
    let bytes = 0, requests = 0, full = 0, firstReadyMS = -1;
    let budgetWhole = false;
    const width = index.codec === "float" ? 4 : 2;
    const read = async (at: number, progress?: ReadProgress) => {
      check();
      const { group, parts } = jobs[at];
      const span = { first: parts[0].at, end: parts.at(-1)!.until, total: group.total };
      const timeoutSignal = AbortSignal.timeout(timeout);
      const live = AbortSignal.any([signal, timeoutSignal]);
      const { body, offset, retried, ranged } = await interruptible(live, () => this.store.read(group.id, span, live, progress));
      requests += retried ? 2 : 1;
      live.throwIfAborted();
      check();
      bytes += body.length;
      if (offset === 0 && body.length === group.total) {
        if (digest(body) !== group.hash) throw Error("object changed");
        full++;
        // A 200 for the entire first object is indistinguishable by length
        // from a valid 206. Budget for a whole next group without permanently
        // disabling range reads on servers which use 200 for full spans.
        budgetWhole = !ranged || span.end - span.first < group.total;
        if (span.end - span.first < group.total) {
          // Consume only the authorized parts from this bounded response.
          // Prefetch can then use all remaining audio to cover the next group.
          while (jobs[at + 1]?.group === group) parts.push(...jobs.splice(at + 1, 1)[0].parts);
        }
      } else if (offset !== span.first || body.length !== span.end - span.first) throw Error("wrong range");
      const frames: Buffer[] = [];
      try {
        for (const p of parts) {
          check();
          const encoded = unsealBytes(body.subarray(p.at - offset, p.until - offset), this.key,
            purpose + "media", binding(scope, receipt.name, index.codec, group.id, p));
          try {
            const decoded = await decode(index.codec, encoded, p.end - p.first, p.leading, signal);
            try {
              check();
              const from = Math.max(selection.first - p.first, 0);
              const to = Math.min(selection.end, p.end) - p.first;
              frames.push(Buffer.from(index.codec === "jpeg" ? decoded : decoded.subarray(from * width, to * width)));
            } finally { decoded.fill(0); }
          } finally { encoded.fill(0); }
        }
        return Buffer.concat(frames);
      } finally { for (const frame of frames) frame.fill(0); }
    };
    // At most one authorized lookahead. Buffer across an imminent object boundary
    // before starting. Never emit a partial first syllable and then wait for the next request.
    let next: Promise<Buffer> | undefined;
    const unwatch = watchWithdrawal(this.store, this.key, permit.state, run);
    this.active = run;
    const untilExpiry = expires - Date.now();
    const expire = setTimeout(() => run.abort(), Math.max(0, Math.min(2_147_483_647, untilExpiry)));
    try {
      for (let i = 0; i < jobs.length; i++) {
        const audio = await (next ?? read(i));
        next = undefined;
        let joined: Buffer | undefined;
        try {
          check();
          const following = jobs[i + 1];
          if (i === 0 && following) {
            const availableMS = 1000 * audio.length / (width * rate);
            // A whole-object fallback may take longer than the playable tail.
            // Estimate the next transfer from actual elapsed time and size.
            const needed = budgetWhole || this.store.wholeOnly ? following.group.total
              : following.parts.at(-1)!.until - following.parts[0].at;
            const refillMS = (performance.now() - start) * Math.max(1, needed / bytes);
            if (availableMS < 1_000 || availableMS < refillMS + 250) {
              // Only the first, independently verified buffer can start early.
              // Byte counts from the second response help schedule it, never
              // authorize decoding or delivery of the partial response.
              const began = performance.now();
              let ready!: () => void;
              const enough = new Promise<void>(resolve => { ready = resolve; });
              next = read(i + 1, (received, expected) => {
                if (availableMS < 1_500 || received < expected / 4) return;
                const remaining = (performance.now() - began) * (expected - received) / received;
                if (remaining * 1.25 + 350 < availableMS) ready();
              });
              const tail = await Promise.race([next, enough]);
              if (tail) {
                next = undefined;
                i++;
                try { joined = Buffer.concat([audio, tail]); }
                finally { tail.fill(0); }
              }
            }
          }
          if (!next && jobs[i + 1]) {
            next = read(i + 1);
            void next.catch(() => {}); // consumed on the next iteration or zeroed on cancellation
          }
          check();
          if (firstReadyMS < 0) firstReadyMS = performance.now() - start;
          await interruptible(signal, () => sink(joined ?? audio, signal));
          check();
        } finally { audio.fill(0); joined?.fill(0); }
      }
      return { bytes, requests, firstReadyMS, completeMS: performance.now() - start, full };
    } finally {
      clearTimeout(expire);
      unwatch();
      if (next) void next.then(data => data.fill(0), () => {});
      run.abort();
      if (this.active === run) this.active = undefined;
    }
  }
}
