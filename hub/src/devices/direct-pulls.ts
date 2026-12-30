import type { HubDB } from "../db.ts";
import { flushPendingReceipts, receiptTransaction } from "../history-durability.ts";
import { WireError } from "./envelope.ts";
import type { ThreadVisibility } from "./projection.ts";

type Read<T> = (batched: boolean, inputs?: ThreadVisibility) => T;
type Pull = { read: Read<() => void>; reject: (cause: unknown) => void };

/**
 * Even an empty direct pull commits a nonce and a last-seen timestamp. Share
 * the physical commit for concurrent pulls, never the result or the access
 * decision. Each read runs synchronously in its own savepoint. Schedule
 * each group on the timer queue without waiting to fill a batch.
 */
export class DirectPulls {
  private readonly waiting: Pull[] = [];
  private cancel?: () => void;
  private slowCommit = false;

  constructor(private readonly sql: HubDB["db"]) {}

  run<T>(read: Read<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.waiting.push({
        read: (batched, inputs) => {
          const value = receiptTransaction(this.sql, () => read(batched, inputs));
          return () => resolve(value);
        },
        reject,
      });
      if (this.waiting.length === 1) this.schedule();
    });
  }

  // Use the timer queue from the first group. Chaining immediates on Bun
  // can put one busy socket ahead of pending timers and other clients.
  private schedule() {
    const next = setTimeout(() => this.flush(), 0);
    this.cancel = () => clearTimeout(next);
  }

  stop() {
    this.cancel?.();
    this.cancel = undefined;
    for (const request of this.waiting.splice(0)) request.reject(new WireError(503, "后台服务正在关闭"));
  }

  private flush() {
    this.cancel = undefined;
    // If the preceding commit alone took a whole short slice, let more
    // already-queued reads share the next one. Never extend the read budget.
    const shortSlice = 32;
    const depth = this.waiting.length;
    const limit = this.slowCommit || depth > 36 ? 24 : depth > 12 ? 12 : 6;
    const budget = depth > 36 ? 272 : depth > 12 ? 64 : shortSlice;
    const group = this.waiting.splice(0, limit);
    this.slowCommit = false;
    let readsDone = 0;
    try {
      // Another writer may have committed while these requests were waiting.
      // Retry its directory sync before consuming any of this group's nonces.
      flushPendingReceipts(this.sql);
      const replies = receiptTransaction(this.sql, () => {
        const finish: (() => void)[] = [];
        // Only direct pulls run in this synchronous transaction. They update
        // nonces, cursors and diagnostics, never the inputs to threadVisibilitySQL.
        // A commit, rollback or yield must discard even a fully public result.
        const batched = group.length > 1;
        const inputs: ThreadVisibility | undefined = batched ? new Map() : undefined;
        let started = performance.now();
        const until = started + budget;
        for (const item of group) {
          try { finish.push(item.read(batched, inputs)); }
          catch (error) {
            // A device can disappear while queued. Storage failures must
            // abort the whole commit, including previously prepared replies.
            if (!(error instanceof WireError) || !this.sql.inTransaction) throw error;
            finish.push(() => item.reject(error));
          }
          // One large page should still yield immediately, even in a deep queue.
          readsDone = performance.now();
          if (readsDone >= until || readsDone - started >= 64) {
            this.waiting.unshift(...group.splice(finish.length));
            break;
          }
          started = readsDone;
        }
        return finish;
      });
      this.slowCommit = performance.now() - readsDone >= shortSlice;
      for (const reply of replies) reply();
    } catch (error) {
      for (const item of group) item.reject(error);
    }
    if (this.waiting.length) this.schedule();
  }
}
