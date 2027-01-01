import { randomBytes, type Hmac } from "node:crypto";
import { ulid } from "../../../packages/record/index.ts";
import type { HubDB } from "../db.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { InputError } from "../input-error.ts";
import { changedBatch } from "../history-durability.ts";
import { auditImport, finishRecognition, mediaDetails, original, retryImport, saveImport, validateTarget } from "./library.ts";
import { removeRetiredMedia } from "./schema.ts";
import { CHUNK, matchesContainer, mediaInput, type MediaActor, type MediaInput } from "./types.ts";
import type { MediaVault } from "./vault.ts";
import { cleanRecognition, installedMediaWorker, type MediaWorker } from "./worker.ts";

const sessions = new WeakMap<HubDB, MediaService>();
const EXPIRES = 10 * 60_000;
const RECEIPT_TTL = 86_400_000;
const MAX_ACTIVE = 32;
const receiptOwner = (actor:MediaActor) => actor.device ?? "local:" + actor.tool;
type Upload = {
  id:string; blob:string; input:MediaInput; actor?:MediaActor; offset:number; hash?:Hmac;
  timer:ReturnType<typeof setTimeout>; busy:boolean; expires:number; waitingForSlot?:boolean;
};
const response = (body: object, status = 200) => Response.json(body,{status, headers:{"Cache-Control":"no-store"}});
const missing = () => response({error:"not_found"},404);
function failure(error: unknown) {
  if (error instanceof InputError) return response({error:error.message}, error.message === "rate_limited" ? 429 : 400);
  if (isDatabaseBusy(error)) return response({error:"busy"},503);
  return response({error:"storage_failed"},500);
}

export function startMedia(hub: HubDB, device:string, dataDir:string, worker?: MediaWorker) {
  if (!hub.mediaVault || hub.frozen) return;
  const current = sessions.get(hub);
  if (current) return current;
  const service = new MediaService(hub,hub.mediaVault,device,worker ?? installedMediaWorker(dataDir));
  sessions.set(hub, service);
  return service;
}

export function stopMedia(hub: HubDB) {
  sessions.get(hub)?.stop();
  sessions.delete(hub);
}

export function importStatus(hub:HubDB, id:string, actor:MediaActor) {
  return sessions.get(hub)?.status(id,actor);
}

export function agentImport(hub: HubDB, tool: string, raw: unknown, device?: string) {
  const service = sessions.get(hub);
  if (!service || !/^[a-zA-Z0-9_.-]{1,32}$/.test(tool)) return { status:403,body:{error:"import_unavailable"} };
  try { return { status:200,body:service.begin(raw,{tool,device}) }; }
  catch (error) {
    return { status:error instanceof InputError ? error.message === "import_busy" ? 429 : 400 : 503,
      body:{ error:error instanceof InputError ? error.message : "storage_failed" } };
  }
}

export class MediaService {
  private uploads = new Map<string, Upload>();
  // Only encrypted, completely received originals enter this FIFO. Each still
  // occupies one transfer slot until the transaction commits or is cancelled.
  private waiting = new Map<string,string>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAt = 0;
  // A native player which cannot supply HTTP headers gets only a short-lived
  // capability for this item. Neither the admin token nor a path enters its URL.
  private players = new Map<string, { id:string; expires:number }>();
  private stopped = false;
  private running?: AbortController;
  private wake?: ReturnType<typeof setTimeout>;

  constructor(private hub: HubDB, private vault: MediaVault, private device: string, private worker?:MediaWorker) {
    // Only the local listener owns uploads. A restarted process has no corresponding
    // live bearer or source handle. Never turn an unfinished transfer into a record.
    const db = hub.db;
    try {
      db.prepare("UPDATE media_receipts SET error='interrupted' WHERE saved_id IS NULL AND error IS NULL").run();
      db.prepare("DELETE FROM media_receipts WHERE started<?").run(Date.now() - RECEIPT_TTL);
      for (const {blob} of db.prepare<[], {blob:string}>("SELECT blob FROM pending_media").all()) this.discard(blob);
      removeRetiredMedia(db,vault);
    } catch { /* Leave the durable cleanup rows for the next startup. */ }
    if (db.prepare("SELECT 1 FROM imported_media WHERE state='processing' LIMIT 1").get()) this.schedule();
  }

  begin(raw:unknown,actor?:MediaActor) {
    if (this.stopped || !actor && !this.hasSlot(false)) throw new InputError("import_busy");
    const input = mediaInput(raw,!!actor);
    validateTarget(this.hub,input,!!actor);
    const upload = randomBytes(32).toString("hex"), blob = ulid(), id = ulid();
    const now = Date.now();
    if (actor) {
      // The client holds the file until its turn. Bound both ticket count and
      // notes retained in memory independently of the transfer slots.
      let notes = input.body.length;
      for (const ticket of this.uploads.values()) notes += ticket.input.body.length;
      if (this.uploads.size >= 1024 || notes > 8 * 1024 * 1024) throw new InputError("import_busy");
      this.hub.db.prepare("DELETE FROM media_receipts WHERE started<?").run(now - RECEIPT_TTL);
      this.hub.db.prepare("INSERT INTO media_receipts(id,actor,kind,started) VALUES(?,?,?,?)")
        .run(id,receiptOwner(actor),input.kind,now);
    }
    // The secret lives only in memory. The staging manifest contains opaque identifiers only.
    const timer = setTimeout(() => this.expire(upload),actor ? RECEIPT_TTL : EXPIRES);
    timer.unref();
    this.uploads.set(upload,{id,blob,input,actor,offset:0,timer,busy:false,expires:now + RECEIPT_TTL});
    return {upload,id,kind:input.kind,state:"saving",chunk_size:CHUNK};
  }

  status(id:string,actor:MediaActor) {
    const row = this.hub.db.prepare<[string,string,number],{kind:string;saved_id:string|null;error:string|null}>(
      "SELECT kind,saved_id,error FROM media_receipts WHERE id=? AND actor=? AND started>=?"
    ).get(id,receiptOwner(actor),Date.now() - RECEIPT_TTL);
    if (!row) return;
    if (row.saved_id) {
      const hidden = this.hub.db.prepare<[string],{state:string}>(`SELECT m.state FROM imported_media m
        JOIN records r ON m.id=r.id WHERE r.id=? AND r.sensitivity='private'`).get(row.saved_id);
      if (hidden) return { media:{id,state:hidden.state}, delivered:true };
      return { saved_id:row.saved_id };
    }
    for (const [key,pending] of this.uploads) {
      if (pending.id === id) return { media:{id,kind:row.kind,state:"saving",available:false,
        ...this.waitStatus(key,pending),
        saved_bytes:pending.offset,size:pending.input.size} };
    }
    return { media:{id,kind:row.kind,state:"rejected",available:false,error:row.error ?? "interrupted"} };
  }

  private hasSlot(agent:boolean) {
    let active = 0, agents = 0;
    for (const item of this.uploads.values()) {
      if (!item.actor) active++;
      else if (item.busy || item.hash) { agents++; active++; }
    }
    // Keep a local picker usable even if all agent writes are throttled.
    return active < MAX_ACTIVE && (!agent || agents < MAX_ACTIVE - 1);
  }

  private waitStatus(key:string,ticket:Upload) {
    if (this.waiting.has(key)) return {reason:"rate_limited",retry_after_s:Math.max(1,Math.ceil((this.retryAt-Date.now())/1000))};
    if (ticket.waitingForSlot) return {reason:"import_busy",retry_after_s:this.slotRetry()};
  }

  private slotRetry() {
    // If every agent slot is waiting for write quota, avoid resending the
    // first block every few seconds for the entire window.
    return this.waiting.size >= MAX_ACTIVE - 1 ? Math.max(1,Math.ceil((this.retryAt-Date.now())/1000)) : 2;
  }

  private forget(key:string,ticket:Upload) {
    clearTimeout(ticket.timer);
    this.uploads.delete(key);
    if (this.waiting.delete(key) && !this.waiting.size) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private discard(blob:string) {
    const db = this.hub.db;
    if (!db.open || !db.prepare("SELECT 1 FROM pending_media WHERE blob=?").get(blob)) return;
    this.vault.remove(blob);
    db.prepare("DELETE FROM pending_media WHERE blob=?").run(blob);
  }

  private expire(key:string, reason="interrupted") {
    const ticket = this.uploads.get(key);
    if (!ticket) return;
    this.forget(key,ticket);
    try {
      if (ticket.actor && this.hub.db.open) {
        this.hub.db.prepare("UPDATE media_receipts SET error=? WHERE id=? AND saved_id IS NULL").run(reason,ticket.id);
        auditImport(this.hub,ticket.actor,"rejected");
      }
      this.discard(ticket.blob);
    } catch { /* Pending ciphertext remains quarantined and is retried on startup. */ }
  }

  play(key:string,request:Request) {
    const lease = this.players.get(key);
    if (!lease || lease.expires < Date.now() || this.stopped ||
        request.headers.has("Origin") || !["GET","HEAD"].includes(request.method)) return missing();
    const asset = original(this.hub,lease.id);
    if (!asset) return missing();
    lease.expires = Date.now() + 5 * 60_000;
    return this.vault.response(asset,request);
  }

  async upload(key:string,offset:string|null,request:Request) {
    const ticket = this.uploads.get(key);
    if (!ticket || this.stopped) return missing();
    if (request.method === "DELETE") {
      this.expire(key);
      return response({cancelled:true});
    }
    if (ticket.busy || this.waiting.has(key) || offset !== String(ticket.offset)) return response({error:"wrong_offset"},409);
    const {input,blob,actor} = ticket;
    const expected = Math.min(input.size - ticket.offset,CHUNK);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/octet-stream" ||
        request.headers.get("content-length") !== String(expected)) return response({error:"wrong_size"},400);
    if (actor && !ticket.offset && !this.hasSlot(true)) {
      ticket.waitingForSlot = true;
      return response({error:"import_busy",retry_after_s:this.slotRetry()},429);
    }
    ticket.waitingForSlot = false;
    ticket.busy = true;
    try {
      const bytes = Buffer.from(await request.arrayBuffer());
      if (this.uploads.get(key) !== ticket || this.stopped) return missing();
      if (bytes.length !== expected) throw new InputError("wrong_size");
      if (!ticket.offset) {
        if (!matchesContainer(input.mime,bytes)) throw new InputError("unsupported_format");
        if (actor) {
          clearTimeout(ticket.timer);
          ticket.timer = setTimeout(() => this.expire(key),EXPIRES);
          ticket.timer.unref();
        }
        changedBatch(this.hub.db, () => this.hub.db.prepare("INSERT INTO pending_media(blob) VALUES(?)").run(blob));
      }
      this.vault.write({blob,size:input.size,mime:input.mime},ticket.offset,bytes);
      ticket.hash ??= this.vault.identity("content:" + input.sensitivity);
      ticket.hash.update(bytes);
      ticket.offset += bytes.length;
      if (ticket.offset < input.size) {
        ticket.timer.refresh();
        return response({offset:ticket.offset});
      }
      return this.commit(key,ticket,ticket.hash.digest("hex"));
    } catch (error) {
      this.expire(key,error instanceof InputError ? error.message : "storage_failed");
      return failure(error);
    } finally { ticket.busy = false; }
  }

  private commit(key:string,ticket:Upload,digest:string) {
    const {id,input,blob,actor} = ticket;
    if (actor?.device && !this.hub.db.prepare(`SELECT 1 FROM devices WHERE id=? AND local_only=1 AND role IN ('agent','admin')`)
      .get(actor.device)) throw new InputError("import_unavailable");
    const saved = saveImport(this.hub,this.vault,this.device,input,actor,id,blob,digest);
    if ("retry_after_s" in saved) {
      // No plaintext or file handle is needed while quota is exhausted.
      // The upload inactivity timer must not race a full ten-minute wait.
      if (!this.waiting.has(key)) {
        clearTimeout(ticket.timer);
        ticket.timer = setTimeout(() => this.expire(key),Math.max(1,ticket.expires-Date.now()));
        ticket.timer.unref();
        this.waiting.set(key,digest);
      }
      if (!this.retryTimer) {
        this.retryAt = Date.now() + saved.retry_after_s * 1000;
        this.retryTimer = setTimeout(() => this.retryWrites(),saved.retry_after_s * 1000);
        this.retryTimer.unref();
      }
      return response({id,kind:input.kind,state:"saving",...this.waitStatus(key,ticket)},202);
    }
    this.forget(key,ticket);
    if (saved.duplicate) {
      try {
        this.discard(blob);
        removeRetiredMedia(this.hub.db,this.vault);
      } catch { /* Already committed. Pending and retired copies are retried on startup. */ }
    }
    if (saved.state === "processing") this.schedule();
    // A private receipt is per delivery. Never reveal whether this private
    // file was already in the library, even to the tool providing the bytes.
    return response(actor && input.sensitivity === "private"
      ? {id, kind:input.kind, state:saved.state, delivered:true} : saved);
  }

  private retryWrites() {
    this.retryTimer = undefined;
    for (const [key,digest] of this.waiting) {
      const ticket = this.uploads.get(key)!;
      if (Date.now() >= ticket.expires) { this.expire(key); continue; }
      try {
        // Recheck device permission, target visibility, tombstones, duplicates
        // and the shared edit budget for each entry, including after a delay.
        this.commit(key,ticket,digest);
        if (this.retryTimer) break;
      } catch (error) {
        this.expire(key,error instanceof InputError ? error.message : "storage_failed");
      }
    }
  }

  async local(request:Request,url:URL) {
    try {
      const { method } = request;
      if (method === "POST" && url.pathname === "/v1/media/import") {
        if (Number(request.headers.get("Content-Length")) > 1024 * 1024) throw new InputError("invalid_metadata");
        return response(this.begin(await request.json().catch(() => null)));
      }
      const match = /^\/v1\/media\/([0-9A-HJKMNP-TV-Z]{26})(?:\/(original|retry|play))?$/.exec(url.pathname);
      if (!match) return missing();
      const [,id,action] = match;
      if (!action && method === "GET") return response({items:mediaDetails(this.hub,id!)});
      const file = original(this.hub,id!);
      if (!file) return missing();
      if (action === "original" && (method === "GET" || method === "HEAD")) return this.vault.response(file,request);
      if (action === "play" && method === "POST" && url.hostname === "127.0.0.1") {
        for (const [key,player] of this.players) if (player.expires < Date.now()) this.players.delete(key);
        if (this.players.size >= 32) return response({error:"busy"},429);
        const key = randomBytes(32).toString("hex");
        this.players.set(key,{id:id!,expires:Date.now() + 5 * 60_000});
        return response({url:url.origin + "/v1/media/preview/" + key});
      }
      if (action === "play" && method === "DELETE") {
        for (const [key,player] of this.players) if (player.id === id) this.players.delete(key);
        return response({closed:true});
      }
      if (action === "retry" && method === "POST") {
        retryImport(this.hub,id!);
        this.schedule();
        return response({id,state:"processing"});
      }
      if (!action && method === "DELETE") return response({deleted:this.hub.delete(id!)});
      return missing();
    } catch (error) { return failure(error); }
  }

  private schedule(delay = 0) {
    if (this.stopped || this.running || this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      void this.process().catch(() => this.schedule(5000));
    },delay);
    this.wake.unref();
  }

  private async process() {
    if (this.stopped || !this.hub.db.open) return;
    const next = this.hub.db.prepare<[],{id:string}>("SELECT id FROM imported_media WHERE state='processing' ORDER BY rowid LIMIT 1").get();
    const file = next && original(this.hub,next.id);
    if (!file) return;
    const cancel = this.running = new AbortController();
    try {
      let value;
      try {
        if (this.worker && this.vault.available(file)) {
          const result = await this.worker(file, request => this.vault.response(file,request),cancel.signal);
          value = cleanRecognition(result,file.kind);
        }
      } catch { /* Keep the saved file and any earlier text. A user can retry this item. */ }
      if (!this.stopped && this.hub.db.open) finishRecognition(this.hub,file,value);
    } finally { this.running = undefined; }
    this.schedule();
  }

  stop() {
    this.stopped = true;
    this.players.clear();
    this.running?.abort();
    clearTimeout(this.wake);
    for (const key of this.uploads.keys()) this.expire(key);
  }
}
