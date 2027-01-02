// A CloudStorage instance belongs to one desktop operation. All its workers
// share the same wait budget, including verification and the final rechecks.
const waitBudget = 8_000;
const retries = 2;
const timeout = 60_000;
const spacing = 50;

function retryAfter(value: string | null) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  // Date.parse alone accepts decimal numbers and other non-HTTP dates.
  const date = new Date(value);
  return value.length === 29 && date.toUTCString() === value ? Math.max(0, date.getTime() - Date.now()) : 0;
}

export class WebDavTransient extends Error {
  readonly code: "backup_cloud_rate_limited" | "backup_cloud_network";
  readonly delay: number;

  constructor(status = 0, after: string | null = null) {
    const code = status === 429 ? "backup_cloud_rate_limited" : "backup_cloud_network";
    super(code);
    this.code = code;
    this.delay = retryAfter(after);
  }
}

export class WebDavRetry {
  private remaining = waitBudget;
  private cooldown?: { until: number; probes: number; error: WebDavTransient };
  private batch: { failed?: WebDavTransient } = {};
  private tail?: Promise<void>;

  async run<T>(read: boolean, send: (signal: AbortSignal) => Promise<T>, recheck?: () => Promise<void>): Promise<T> {
    // One timeout covers the original request, backoff and all retries.
    const batch = this.batch, deadline = performance.now() + timeout;
    const signal = AbortSignal.timeout(timeout);
    for (let attempt = 0; ; attempt++) {
      // Normal transfers stay parallel. Only the first waiter probes the
      // service after a failure. Drain the affected batch one at a time.
      let release: (() => void) | undefined, ticket: Promise<void> | undefined;
      const previous = this.tail;
      if (this.cooldown || previous) {
        ticket = this.tail = new Promise<void>(resolve => { release = resolve; });
        await previous;
      }
      try {
        if (batch.failed) throw batch.failed;
        if (previous && !this.cooldown && this.remaining >= spacing) {
          this.remaining -= spacing;
          await Bun.sleep(spacing);
        }
        while (this.cooldown) {
          const now = performance.now(), wait = Math.ceil(this.cooldown.until - now);
          if (wait <= 0) break;
          if (wait > this.remaining || now + wait >= deadline) throw this.cooldown.error;
          this.remaining -= wait;
          await Bun.sleep(wait); // Another in-flight response can extend the pause.
        }
        if (batch.failed) throw batch.failed;
        if (signal.aborted) throw new WebDavTransient();
        const active = this.cooldown;
        try {
          const result = await send(signal);
          if (this.cooldown === active) this.cooldown = undefined;
          return result;
        } catch (error) {
          if (!(error instanceof WebDavTransient)) throw error;
          // Simultaneous initial failures form one wave. Only a failed probe
          // advances the shared retry count, even if it came from another worker.
          const probes = active ? Math.min(retries, active.probes + 1) : this.cooldown?.probes ?? 0;
          const failure = this.cooldown?.error.code === "backup_cloud_rate_limited" ? this.cooldown.error : error;
          const delay = Math.max(error.delay, (250 + Math.random() * 100) * 2 ** Math.max(attempt, probes));
          const until = Math.max(this.cooldown?.until ?? 0, performance.now() + delay);
          this.cooldown = { until, probes, error: failure };
          // Slow the other workers even if this write's outcome is unknown.
          if (!read && error.code !== "backup_cloud_rate_limited") throw error;
          if (attempt >= retries || probes >= retries || signal.aborted) {
            // Fail all current waiters. An independent final deletion-ledger
            // recheck can still probe after the cooldown, within the same budget.
            batch.failed = failure;
            if (batch === this.batch) this.batch = {};
            throw failure;
          }
        }
      } finally {
        if (ticket && this.tail === ticket) this.tail = undefined;
        release?.();
      }
      // Revalidate a refused DELETE or weakly tagged ledger PUT outside our
      // queue slot. These reads go through the same cooldown.
      await recheck?.();
    }
  }
}
