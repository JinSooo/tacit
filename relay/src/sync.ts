// Every grant and every copy is sealed to exactly one mailbox. The relay never
// needs a device key, record id, title or other searchable text.
import { RelayError, type Sql, type Limits, type Scope } from "./shared.ts";

export const syncSchema = `
CREATE TABLE IF NOT EXISTS sync_epochs (
  space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_expiry ON sync_epochs(expires);
CREATE TABLE IF NOT EXISTS sync_grants (
  space TEXT NOT NULL, box TEXT NOT NULL, token_id TEXT NOT NULL, outward TEXT, grant_body TEXT NOT NULL,
  PRIMARY KEY(space,box), UNIQUE(space,token_id)
);
CREATE TABLE IF NOT EXISTS sync_slots (
  space TEXT NOT NULL, sender TEXT NOT NULL, slot TEXT NOT NULL, rev INTEGER NOT NULL, deleted INTEGER NOT NULL,
  up_id TEXT, PRIMARY KEY(space,sender,slot), UNIQUE(space,sender,up_id)
);
CREATE TABLE IF NOT EXISTS sync_copies (
  space TEXT NOT NULL, recipient TEXT NOT NULL, sender TEXT NOT NULL, slot TEXT NOT NULL,
  size INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(space,recipient,sender,slot)
);
CREATE INDEX IF NOT EXISTS sync_slot_copies ON sync_copies(space,sender,slot);
`;

type Row = Record<string, unknown>;
type Epoch = { epoch: number; generation: string; expires: number };
type Grant = { box: string; outward: string | null; grant_body: string };
const invalid = () => new RelayError(400, "同步请求格式无效");
const conflict = () => new RelayError(409, "同步授权或版本已变更");
const forbidden = () => new RelayError(403, "没有同步授权");
const full = () => new RelayError(507, "空间已满");
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Row;
}
function id(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(value)) throw invalid();
  return value;
}
function positive(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
}
function list(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw invalid();
  return value.map(object);
}
function envelope(value: unknown, up = false) {
  const { v, enc, ct, device } = object(value);
  if (v !== 1 || typeof enc !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(enc) ||
      typeof ct !== "string" || !/^[A-Za-z0-9_-]{22,}$/.test(ct)) throw invalid();
  if (!up) return JSON.stringify({ v, enc, ct });
  if (typeof device !== "string" || !/^android-[a-z2-7]{8}$/.test(device)) throw invalid();
  return JSON.stringify({ v, device, enc, ct });
}

export class SyncStore {
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(private readonly sql: Sql, private readonly limits: Limits, private readonly now: () => number,
              private readonly signal?: (generation?: string) => void) {}

  // Keep the high-water mark after expiry or revocation. A delayed grant PUT
  // must never restore an obsolete list, even across a process restart.
  clear(space: string, drop = false) {
    for (const table of ["sync_grants", "sync_slots", "sync_copies"]) this.sql.run(`DELETE FROM ${table} WHERE space=?`, space);
    if (drop) this.sql.run("DELETE FROM sync_epochs WHERE space=?", space);
    else this.sql.run("UPDATE sync_epochs SET expires=0 WHERE space=?", space);
    this.wake(space);
  }

  revoked(space: string, box: string | null, token: string | null) {
    if (this.sql.all("SELECT 1 FROM sync_grants WHERE space=? AND (box=? OR outward=? OR token_id=?)", space, box, box, token).length) {
      this.clear(space);
    }
  }

  sweep() {
    for (const { space } of this.sql.all<{ space: string }>("SELECT space FROM sync_epochs WHERE expires>0 AND expires<=?", this.now())) {
      this.clear(space);
    }
  }

  private epoch(space: string) {
    return this.sql.all<Epoch>("SELECT epoch,generation,expires FROM sync_epochs WHERE space=?", space)[0];
  }

  private authorize(space: string, scope: Scope) {
    if (scope.kind !== "box") throw forbidden();
    const e = this.epoch(space);
    if (!e || e.expires <= this.now()) throw forbidden();
    const grant = this.sql.all<Grant>("SELECT box,outward,grant_body FROM sync_grants WHERE space=? AND token_id=?", space, scope.tokenID)[0];
    if (!grant || !scope.read.has(grant.box) || (grant.outward && !scope.write.has(grant.outward))) throw forbidden();
    return { ...e, ...grant };
  }

  replace(space: string, scope: Scope, data: Row) {
    if (scope.kind !== "space") throw forbidden();
    const epoch = positive(data.epoch), generation = id(data.generation), expires = positive(data.expires);
    const members = list(data.members);
    if (expires <= this.now() || expires > this.now() + 7 * 86_400_000 + 60_000) throw invalid();
    this.sql.tx(() => {
      const old = this.epoch(space);
      if (old && epoch <= old.epoch) {
        if (epoch === old.epoch && generation === old.generation && old.expires === expires) return;
        throw conflict();
      }
      if (old?.generation === generation) throw conflict();
      this.clear(space);
      this.sql.run("INSERT OR REPLACE INTO sync_epochs VALUES (?,?,?,?)", space, epoch, generation, expires);
      const boxes = new Set<string>();
      for (const member of members) {
        const box = id(member.box);
        if (boxes.has(box) || typeof member.token_id !== "string" || typeof member.send !== "boolean") throw invalid();
        boxes.add(box);
        // Only permanent, single-device keys can participate. An invitation
        // or a second token with the same read list cannot pick up this grant.
        const row = this.sql.all<{ can_write: string }>(`SELECT can_write FROM tokens
          WHERE space=? AND id=? AND kind='box' AND expires_at IS NULL AND can_read=?`,
          space, member.token_id, JSON.stringify([box]))[0];
        if (!row) throw forbidden();
        const write = JSON.parse(row.can_write);
        if (write.length !== 1 || write[0] === box ||
            this.sql.all("SELECT id FROM boxes WHERE space=? AND id IN (?,?)", space, box, write[0]).length !== 2) throw forbidden();
        this.sql.run("INSERT INTO sync_grants VALUES (?,?,?,?,?)", space, box, member.token_id,
          member.send ? write[0] : null, envelope(member.grant));
      }
    });
  }

  private wake(space: string, generation?: string) {
    for (const done of this.listeners.get(space) ?? []) done();
    this.signal?.(generation);
  }

  // Check the grant and the gap between the last GET and subscribing without
  // yielding. The adapter must attach the socket in the same turn.
  watch(space: string, scope: Scope, known: string | null) {
    const { box, outward, generation } = this.authorize(space, scope);
    if (outward) throw forbidden();
    const pending = id(known) !== generation || this.sql.all(
      "SELECT 1 FROM sync_copies WHERE space=? AND recipient=? LIMIT 1", space, box).length > 0;
    return { generation, pending };
  }

  async receive(space: string, scope: Scope, request: Request) {
    const params = new URL(request.url).searchParams;
    const wait = Number(params.get("wait"));
    if (!Number.isInteger(wait) || wait < 0 || wait > 20) throw invalid();
    const { expires, ...first } = this.page(space, scope);
    if (this.signal && request.headers.get("X-Tacit-Sync-Watch") === "1" && !first.messages.length) {
      return { ...first, watch: true };
    }
    if (!wait || first.messages.length || params.get("generation") !== first.generation || request.signal.aborted) return first;
    const listeners = this.listeners.get(space) ?? new Set<() => void>();
    if (listeners.size >= 128) throw new RelayError(429, "等待中的连接过多");
    this.listeners.set(space, listeners);
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", done);
        listeners.delete(done);
        if (!listeners.size) this.listeners.delete(space);
        resolve();
      };
      const timer = setTimeout(done, Math.min(wait * 1000, expires - this.now()));
      listeners.add(done);
      request.signal.addEventListener("abort", done, { once: true });
    });
    const { expires: _deadline, ...latest } = this.page(space, scope);
    return latest;
  }

  private page(space: string, scope: Scope) {
    const { box, epoch, generation, grant_body, expires } = this.authorize(space, scope);
    const pending = this.sql.all<{ sender: string; slot: string; size: number; rev: number; deleted: number }>(
      `SELECT c.sender,c.slot,c.size,s.rev,s.deleted FROM sync_copies c
       JOIN sync_slots s USING(space,sender,slot) WHERE c.space=? AND c.recipient=?
       ORDER BY s.deleted DESC,c.rowid LIMIT 64`, space, box);
    const messages = [];
    let size = 0;
    for (const { sender, slot, rev, deleted, size: bytes } of pending) {
      if (size && size + bytes > this.limits.message_bytes) break;
      const { body } = this.sql.all<{ body: string }>(
        "SELECT body FROM sync_copies WHERE space=? AND recipient=? AND sender=? AND slot=?", space, box, sender, slot)[0];
      messages.push({ from: sender, slot, rev, deleted: !!deleted, envelope: JSON.parse(body) });
      size += bytes;
    }
    return { epoch, generation, expires, grant: JSON.parse(grant_body), messages };
  }

  acknowledge(space: string, scope: Scope, data: Row) {
    const me = this.authorize(space, scope);
    if (me.outward) throw forbidden();
    if (me.generation !== data.generation) throw conflict();
    this.sql.tx(() => {
      for (const item of list(data.items)) {
        this.sql.run(`DELETE FROM sync_copies WHERE space=? AND recipient=? AND sender=? AND slot=?
          AND EXISTS (SELECT 1 FROM sync_slots s WHERE s.space=sync_copies.space AND s.slot=sync_copies.slot
            AND s.sender=sync_copies.sender AND s.rev=?)`, space, me.box, id(item.from), id(item.slot), positive(item.rev));
      }
    });
  }

  publish(space: string, scope: Scope, data: Row, deleting: boolean,
          append: (up: string, nonce: string, body: Uint8Array) => boolean, notify: (up: string) => void) {
    const { box, generation, outward } = this.authorize(space, scope);
    if (!outward) throw forbidden();
    if (generation !== data.generation) throw conflict();
    const slot = id(data.slot), rev = positive(data.rev);
    if (data.deleted !== deleting || (data.up !== undefined) !== (!deleting && rev === 1)) throw invalid();
    const recipients = new Set(this.sql.all<{ box: string }>(
      "SELECT box FROM sync_grants WHERE space=? AND outward IS NULL", space).map(r => r.box));
    if (!recipients.size) throw forbidden();
    const copies = list(data.copies).map(copy => {
      const to = id(copy.to), body = envelope(copy.envelope);
      if (!recipients.delete(to)) throw forbidden();
      if (deleting && body.length > 1024) throw invalid();
      return { to, body };
    });
    if (recipients.size) throw invalid();
    const up = data.up === undefined ? null : object(data.up);
    const nonce = up ? id(up.id) : null;
    const changed = this.sql.tx(() => {
      const previous = this.sql.all<{ rev: number; deleted: number; up_id: string | null }>(
        "SELECT rev,deleted,up_id FROM sync_slots WHERE space=? AND sender=? AND slot=?", space, box, slot)[0];
      if (previous) {
        if (rev === previous.rev && !!previous.deleted === deleting && (!nonce || nonce === previous.up_id)) return false;
        if (rev <= previous.rev || previous.deleted) throw conflict();
      } else {
        if (!up && !deleting) throw conflict();
        // Bound the space reserved for out-of-quota withdrawals as well
        // as the number of small, already acknowledged slot watermarks.
        const slots = this.sql.all<{ n: number }>("SELECT count(*) n FROM sync_slots WHERE space=?", space)[0].n;
        if (slots >= 10000 || (slots + 1) * copies.length > 20000) throw full();
        if (nonce && this.sql.all("SELECT 1 FROM sync_slots WHERE space=? AND sender=? AND up_id=?", space, box, nonce).length) throw conflict();
      }
      this.sql.run("INSERT OR REPLACE INTO sync_slots VALUES (?,?,?,?,?,?)", space, box, slot, rev, Number(deleting), previous?.up_id ?? nonce);
      this.sql.run("DELETE FROM sync_copies WHERE space=? AND sender=? AND slot=?", space, box, slot);
      // A withdrawal overtaking the initial PUT only needs a watermark.
      if (deleting && !previous) return true;
      for (const { to, body } of copies) {
        this.sql.run("INSERT INTO sync_copies VALUES (?,?,?,?,?,?)", space, to, box, slot, body.length, body);
      }
      if (up && nonce) {
        // One transaction covers delivery to the hub and ALL recipients.
        if (!append(outward, nonce, new TextEncoder().encode(envelope(up.envelope, true)))) throw conflict();
      } else if (!deleting && this.used(space) > this.limits.space_bytes) throw full();
      return true;
    });
    if (changed) {
      this.wake(space, generation);
      if (up) notify(outward);
    }
  }

  used(space: string) {
    return this.sql.all<{ n: number }>(`SELECT
      COALESCE((SELECT SUM(size) FROM messages WHERE space=?),0) +
      COALESCE((SELECT SUM(size) FROM sync_copies WHERE space=?),0) AS n`, space, space)[0].n;
  }
}
