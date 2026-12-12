import { receiptWritten } from "./history-durability.ts";
// Most writes go straight to History's encrypted database under a non-waiting transaction.
// A separate encrypted SQLite file is opened only to absorb contention or replay a previous process's backlog.
import { existsSync } from "node:fs";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { insertEvents, newTrace, retentionMs, type JournalEvent } from "./operation-events.ts";
import type { HubDB } from "./db.ts";

type SQL = HubDB["db"];
type Gap = { id: string; from_ms: number; to_ms: number; dropped: number };
const queues = new WeakMap<HubDB, OperationOutbox>();
const capacity = 1024;
const batchSize = 64;

function addGap(db: SQL, gap: Gap) {
  db.prepare(`INSERT INTO operation_gaps(id,from_ms,to_ms,dropped) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET to_ms=MAX(to_ms,excluded.to_ms),dropped=MAX(dropped,excluded.dropped)`)
    .run(gap.id, gap.from_ms, gap.to_ms, gap.dropped);
}

class OperationOutbox {
  private spool?: SQL;
  private timer?: ReturnType<typeof setTimeout>;
  private loss?: Gap;
  constructor(private hub: HubDB, private path: string, private open: () => SQL) {}

  private storage() {
    if (!this.spool) {
      const db = this.open();
      try {
        db.pragma("busy_timeout=0");
        db.pragma("secure_delete=ON");
        db.exec(`CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY, batch TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS loss(slot INTEGER PRIMARY KEY, id TEXT NOT NULL, from_ms INTEGER, to_ms INTEGER, dropped INTEGER);`);
        this.spool = db;
      } catch (error) { db.close(); throw error; }
    }
    return this.spool;
  }

  private retry() {
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, 1000);
      this.timer.unref();
    }
  }

  write(events: JournalEvent[]) {
    try {
      if (tryWriteWithoutWaiting(this.hub, () => insertEvents(this.hub.db, events))) return;
      const db = this.storage();
      db.transaction(() => {
        const { n } = db.prepare<[], { n: number }>("SELECT count(*) AS n FROM pending").get()!;
        if (n < capacity) db.prepare("INSERT INTO pending(batch) VALUES(?)").run(JSON.stringify(events));
        else db.prepare(`INSERT INTO loss(slot,id,from_ms,to_ms,dropped) VALUES(1,?,?,?,?)
          ON CONFLICT(slot) DO UPDATE SET to_ms=MAX(to_ms,excluded.to_ms),dropped=dropped+excluded.dropped`)
          .run(newTrace(), events[0]!.event_ms, events.at(-1)!.event_ms, events.length);
      }).immediate();
    } catch {
      const now = Date.now();
      if (!this.loss) {
        this.loss = { id: newTrace(), from_ms: now, to_ms: now, dropped: 0 };
        console.error(JSON.stringify({ location: "operation.journal", category: "storage" }));
      }
      this.loss.to_ms = now;
      this.loss.dropped += events.length;
    }
    this.retry();
  }

  flush() {
    if (!this.hub.db.open) return;
    if (this.hub.db.inTransaction) { this.retry(); return; }
    try {
      if (this.loss) {
        if (!tryWriteWithoutWaiting(this.hub, () => addGap(this.hub.db, this.loss!))) { this.retry(); return; }
        this.loss = undefined;
      }
      const db = this.storage();
      // Hold the outbox lock until acknowledgement. The main database lock is always non-blocking.
      const more = db.transaction(() => {
        const rows = db.prepare<[number], {seq: number; batch: string}>("SELECT * FROM pending ORDER BY seq LIMIT ?").all(batchSize);
        const gap = db.prepare<[], Gap>("SELECT id,from_ms,to_ms,dropped FROM loss").get();
        if (!rows.length && !gap) return false;
        const written = tryWriteWithoutWaiting(this.hub, () => {
          for (const row of rows) insertEvents(this.hub.db, JSON.parse(row.batch) as JournalEvent[]);
          if (gap && gap.to_ms > Date.now() - retentionMs) addGap(this.hub.db, gap);
        });
        if (!written) return true;
        receiptWritten(this.hub.db);
        if (rows.length) db.prepare("DELETE FROM pending WHERE seq<=?").run(rows.at(-1)!.seq);
        if (gap) db.prepare("DELETE FROM loss WHERE slot=1").run();
        return rows.length === batchSize;
      }).immediate();
      if (more) this.retry();
    } catch { this.retry(); }
  }

  pending() {
    if (this.loss) return true;
    if (!this.spool && (this.path === ":memory:" || !existsSync(this.path))) return false;
    try { return !!this.storage().prepare("SELECT 1 FROM pending UNION ALL SELECT 1 FROM loss LIMIT 1").get(); }
    catch { return true; }
  }

  close() {
    if (this.spool || this.loss) this.flush();
    clearTimeout(this.timer);
    this.spool?.close();
  }
}

export function registerOperationOutbox(hub: HubDB, path: string, open: () => SQL) {
  const outbox = new OperationOutbox(hub, path, open);
  queues.set(hub, outbox);
  if (path !== ":memory:" && existsSync(path)) outbox.flush();
}
export const hasPendingEvents = (hub: HubDB) => queues.get(hub)?.pending() ?? false;
export const writeEvents = (hub: HubDB, events: JournalEvent[]) => queues.get(hub)?.write(events);
export function closeOperationOutbox(hub: HubDB) { queues.get(hub)?.close(); queues.delete(hub); }
