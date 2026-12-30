import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { ulid, type RecordV1 } from "../../../packages/record/index.ts";
import { redactString } from "../../../packages/record/redaction.ts";
import type { AudioStore, Voiceprint } from "../audio.ts";
import type { HubDB } from "../db.ts";
import { receiptTransaction, receiptWritten } from "../history-durability.ts";
import { base64url, object, WireError } from "./envelope.ts";
import type { WatchWorker } from "./watch-worker.ts";

const rate = 16_000;
const maxFrames = 30 * 60 * rate;
const partFrames = 16 * rate;
const memoID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const invalid = () => new WireError(400, "手表录音信息无效");

// No audio, transcript, authorization, or reversible filenames in a receipt.
// The original stays on the watch. Keeping its receipt through a record
// deletion prevents a delayed retry from resurrecting the deleted words.
export const watchReceiptSchema = `
  CREATE TABLE IF NOT EXISTS watch_receipts(
    ticket TEXT PRIMARY KEY, description TEXT NOT NULL, first_id TEXT,
    start_ms INTEGER, end_ms INTEGER,
    state TEXT NOT NULL CHECK (state IN ('pending','ready','removed','needs_consent','empty','manual_empty'))
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS watch_pending ON watch_receipts(start_ms) WHERE state='pending';
`;

type Memo = { id: string; scene: string; start: number; frames: number; manual: boolean; ticket: string; description: string };
type Receipt = { state: "pending" | "ready" | "removed" | "needs_consent" | "empty" | "manual_empty"; description: string; first_id: string | null };
type Outcome = "ready" | "needs_consent" | "empty" | "retry" | "removed";
type Result = { state: Outcome | "processing" | "busy" | "send" | "expired"; next?: number };
type Session = {
  device: string; memo: Memo; frames: number; chunks: Buffer[]; expires: number;
  outcome?: Outcome; running?: AbortController;
};

function metadata(device: string, body: Record<string, unknown>, now: number): Memo {
  const { id, scene = id, start_ms: start, frames, manual } = body;
  if (typeof id !== "string" || !memoID.test(id) || typeof manual !== "boolean" ||
      typeof scene !== "string" || !memoID.test(scene) ||
      typeof frames !== "number" || !Number.isInteger(frames) || frames < 1 || frames > maxFrames ||
      typeof start !== "number" || !Number.isSafeInteger(start) || start <= 0 || start > now + 600_000) throw invalid();
  return { id, scene, start, frames, manual, ticket: hash("watch.audio/" + device + "/" + id),
    description: hash(id + "/" + start + "/" + frames + (scene === id ? "" : "/" + scene)) };
}

// The same lossless delta/byte-lane format as the iPhone's local clips.
// Bound expansion by the authenticated offset, never the compressed header.
function decodePart(body: Record<string, unknown>, bytes: number): Buffer {
  const encoded = body.packed ?? body.pcm;
  if (typeof encoded !== "string" || encoded.length > Math.ceil(bytes * 4 / 3) ||
      (body.pcm !== undefined) === (body.packed !== undefined)) throw invalid();
  if (body.pcm !== undefined) {
    const raw = base64url(encoded, bytes);
    if (!raw) throw invalid();
    return raw;
  }
  const data = base64url(encoded);
  if (!data || data.length < 5 || data.length >= bytes || data.readUInt32LE() !== bytes) throw invalid();
  let lanes: Buffer;
  try { lanes = inflateRawSync(data.subarray(4), { maxOutputLength: bytes }); }
  catch { throw invalid(); }
  if (lanes.length !== bytes) throw invalid();
  const frames = bytes / 2;
  const pcm = Buffer.allocUnsafe(bytes);
  let value = 0;
  for (let i = 0; i < frames; i++) {
    value = (value + lanes[i] + (lanes[frames + i] << 8)) & 0xffff;
    pcm.writeUInt16LE(value, i * 2);
  }
  return pcm;
}

function resultFor(value: unknown, memo: Memo, device: string, owner: Voiceprint | null) {
  const result = object(value);
  const matched = result?.matched_frames;
  if (result?.v !== 1 || typeof matched !== "number" || !Number.isInteger(matched) || matched < 0 ||
      matched > memo.frames || !Array.isArray(result.lines) || result.lines.length > 3600) throw invalid();
  if (!memo.manual && (!owner || matched < 20 * rate)) {
    if (result.state !== "needs_consent" || result.lines.length) throw invalid();
    return "needs_consent";
  }
  if (result.state === "empty" && !result.lines.length) return "empty";
  if (result.state !== "ready" || !result.lines.length) throw invalid();
  let last = 0;
  const records: RecordV1[] = [];
  for (const item of result.lines) {
    const line = object(item);
    if (!line || typeof line.start !== "number" || typeof line.end !== "number" ||
        !Number.isInteger(line.start) || !Number.isInteger(line.end) || line.start < last ||
        line.start >= line.end || line.end > memo.frames ||
        typeof line.speaker !== "string" || !/^(?:我|对方(?: [1-9][0-9]{0,2})?)$/.test(line.speaker) ||
        typeof line.text !== "string" || !line.text.trim() || line.text.length > 16_384) throw invalid();
    const start = memo.start + Math.floor(line.start / 16);
    const end = memo.start + Math.ceil(line.end / 16);
    const date = new Date(start);
    const clock = date.toTimeString().slice(0, 8);
    const clean = redactString(line.text.trim().replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " "));
    if (!clean.text.trim()) throw invalid();
    const body = "[" + clock + "] " + line.speaker + "：" + clean.text;
    const offset = -date.getTimezoneOffset();
    const local = (t: number) => new Date(t + offset * 60_000).toISOString().slice(0, -1) +
      (offset < 0 ? "-" : "+") + String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0") +
      ":" + String(Math.abs(offset) % 60).padStart(2, "0");
    records.push({
      id: ulid(start), schema: 1, device, source: "watch.audio", kind: "span",
      source_ref: hash(memo.ticket + "/" + line.start),
      t_start: local(start), t_end: local(end), capture: { method: "asr" },
      title: "对话记录", body, sensitivity: clean.count || body.includes("[已脱敏:") ? "redacted" : "normal",
      context: { extra: { conversation_scene_id: memo.scene } },
    });
    last = line.end;
  }
  return records;
}

/** The local-only speech receiver. A suspended watch resumes at the confirmed
 * offset. Idle staging is bounded, volatile, and never a reason to erase
 * the watch's encrypted original. Losing this process simply restarts a file. */
export class WatchInbox {
  private readonly sessions = new Map<string, Session>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly db: HubDB, private readonly audio: AudioStore, private readonly now: () => number,
    private readonly worker?: WatchWorker) {
    if (!db.frozen) this.pruneUnfinished();
  }

  // Only active work and the 24-hour "delete recent" window need timestamps.
  // An abandoned transfer can start from the watch again. Never remove the
  // durable receipts for published, declined or explicitly deleted content.
  private pruneUnfinished() {
    const cutoff = this.now() - 86_400_000;
    this.db.db.prepare("DELETE FROM watch_receipts WHERE state='pending' AND start_ms<? AND end_ms<=?")
      .run(cutoff, cutoff);
  }

  private receipt(memo: Memo) {
    const row = this.db.db.prepare<[string], Receipt>("SELECT description,first_id,state FROM watch_receipts WHERE ticket=?")
      .get(memo.ticket);
    if (row && row.description !== memo.description) throw new WireError(409, "手表录音已变化");
    if (row?.state === "ready" && !this.db.db.prepare("SELECT 1 FROM records WHERE id=?").get(row.first_id)) return "removed";
    return row?.state;
  }

  private allowed(device: string) {
    return this.db.db.prepare("SELECT 1 FROM devices WHERE id=? AND platform='watch' AND role='collect'").get(device);
  }

  private restriction(memo: Memo): "expired" | "removed" | undefined {
    const days = this.audio.settings().retention_days;
    const cutoff = this.db.db.prepare<[], { value: string }>("SELECT json_extract(v,'$') value FROM audio_settings WHERE k='purge_before'").get()?.value;
    if (cutoff && memo.start <= Date.parse(cutoff)) return "removed";
    if (days > 0 && this.now() - memo.start > days * 86_400_000) return "expired";
  }

  private clear(session: Session) {
    for (const chunk of session.chunks) chunk.fill(0);
    session.chunks = [];
  }

  private release(session: Session) {
    session.running?.abort();
    this.clear(session);
    this.sessions.delete(session.device);
    if (!this.sessions.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  sweep() {
    for (const session of this.sessions.values()) {
      if (this.now() >= session.expires || !this.allowed(session.device) || this.restriction(session.memo) ||
          this.receipt(session.memo) === "removed") this.release(session);
    }
  }

  stop() {
    for (const session of this.sessions.values()) this.release(session);
  }

  policy(device: string) {
    if (!this.allowed(device)) throw new WireError(403, "手表已断开");
    return { ...this.audio.settings(), purge_before: this.audio.explicitCleanup(device).purge_before,
      available: this.worker !== undefined };
  }

  handle(device: string, body: Record<string, unknown>): Result {
    if (!this.allowed(device)) throw new WireError(403, "手表已断开");
    const now = this.now();
    const memo = metadata(device, body, now);
    if (body.offset === undefined && (body.packed !== undefined || body.pcm !== undefined)) throw invalid();
    const state = this.receipt(memo);
    if (state === "removed" || state === "ready") return { state };
    if (state === "manual_empty") return { state: "empty" };
    if (!memo.manual && (state === "needs_consent" || state === "empty")) return { state };
    let session = this.sessions.get(device);
    const restricted = this.restriction(memo);
    if (restricted) {
      if (session?.memo.ticket === memo.ticket) this.release(session);
      return { state: restricted };
    }
    if (session && now >= session.expires) { this.release(session); session = undefined; }
    if (session && (session.memo.ticket !== memo.ticket || session.memo.manual !== memo.manual)) {
      if (session.running) return { state: "busy" };
      this.release(session);
      session = undefined;
    }
    if (session?.outcome) {
      const outcome = session.outcome;
      if (outcome === "retry") this.release(session);
      return { state: outcome };
    }
    if (session?.running) return { state: "processing" };
    if (!this.worker) return { state: "retry" };
    const seed = this.audio.initialVoiceprint();
    const owner = seed && seed.threshold > 0 ? seed : null;
    if (!memo.manual && (!owner || memo.frames < 20 * rate)) {
      if (session) this.release(session);
      return { state: "needs_consent" };
    }
    if (!session) {
      // Limit staging to two recordings total, one per device. Start only
      // with an authenticated metadata request, never an orphaned tail.
      if (body.offset !== undefined) return { state: "send", next: 0 };
      if (this.sessions.size >= 2) {
        const done = [...this.sessions.values()].find(s => s.outcome);
        if (done) this.release(done); else return { state: "busy" };
      }
      if (!this.sessions.size) this.pruneUnfinished();
      if (state !== "pending" || !this.sessions.size) {
        this.db.db.prepare("INSERT INTO watch_receipts(ticket,description,start_ms,end_ms,state) VALUES(?,?,?,?,'pending')" +
          " ON CONFLICT(ticket) DO UPDATE SET start_ms=excluded.start_ms,end_ms=excluded.end_ms,state='pending'")
          .run(memo.ticket, memo.description, memo.start, memo.start + Math.ceil(memo.frames / 16));
      }
      session = { device, memo, frames: 0, chunks: [], expires: now + 600_000 };
      this.sessions.set(device, session);
      this.timer ??= setInterval(() => { try { this.sweep(); } catch { this.stop(); } }, 30_000);
      this.timer.unref();
    }
    if (body.offset !== undefined) {
      const offset = body.offset;
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset >= memo.frames ||
          offset % partFrames !== 0) throw invalid();
      const bytes = 2 * Math.min(partFrames, memo.frames - offset);
      const chunk = decodePart(body, bytes);
      if (offset === session.frames) {
        session.chunks.push(chunk);
        session.frames += bytes / 2;
        session.expires = now + 600_000;
      } else if (offset < session.frames && !session.chunks[offset / partFrames]?.equals(chunk)) {
        throw new WireError(409, "手表录音已变化");
      }
    }
    if (session.frames !== memo.frames) return { state: "send", next: session.frames };
    if ([...this.sessions.values()].some(other => other.running)) return { state: "busy" };
    session.running = new AbortController();
    session.expires = now + 16 * 60_000;
    void this.process(session, owner, session.running.signal);
    return { state: "processing" };
  }

  private async process(session: Session, owner: Voiceprint | null, signal: AbortSignal) {
    const { memo, device, chunks } = session;
    try {
      const result = await this.worker!({ frames: memo.frames, manual: memo.manual, owner, chunks }, signal);
      if (signal.aborted) return;
      const records = resultFor(result, memo, device, owner);
      session.outcome = receiptTransaction(this.db.db, () => {
        if (!this.allowed(device) || this.receipt(memo) !== "pending") return "removed";
        // A user can lengthen retention again. Re-evaluate policy on the next
        // request instead of caching a permanent "removed" result.
        if (this.restriction(memo)) return undefined;
        if (!memo.manual && JSON.stringify(this.audio.initialVoiceprint()) !== JSON.stringify(owner)) return "retry";
        if (typeof records === "string") {
          // Never resend a long recording just to recover a lost decision.
          // A later explicit authorization starts a separate processing pass.
          this.db.db.prepare("UPDATE watch_receipts SET state=?,start_ms=NULL,end_ms=NULL WHERE ticket=?")
            .run(records === "empty" && memo.manual ? "manual_empty" : records, memo.ticket);
          receiptWritten(this.db.db);
          return records;
        }
        const added = this.db.ingest(records, device, "watch");
        if (added.accepted !== records.length || added.rejected.length) throw invalid();
        this.db.db.prepare("UPDATE watch_receipts SET state='ready', first_id=?,start_ms=NULL,end_ms=NULL WHERE ticket=?")
          .run(records[0].id, memo.ticket);
        receiptWritten(this.db.db);
        return "ready";
      });
      if (!session.outcome) this.release(session);
    } catch {
      if (!signal.aborted) session.outcome = "retry";
    } finally {
      this.clear(session);
      session.running = undefined;
      session.expires = this.now() + 600_000;
    }
  }
}
