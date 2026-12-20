import { macNotification } from "../mac-notify.ts";

const summaries = new Set(["day_polish", "day", "day_brief", "conversation_summary",
  "thread_digest", "thread_brief", "project", "project_brief"]);

export function writesSummary(task?: string) {
  return task !== undefined && summaries.has(task);
}

// The Mac reads the current owner even if it launches mid-call or notifications coalesce.
export function beginMacSummary(dataDir: string): (() => void) | undefined {
  try {
    const summary = macNotification("summary", dataDir), owner = BigInt(process.pid);
    summary.post(owner);
    return () => {
      if (summary.get() === owner) summary.post(0n);
      summary.close();
    };
  } catch {
    // A missing notification service must never interrupt a model call.
    return;
  }
}

// The managed Windows supervisor inherits stderr from both children and clears their
// state on exit. Reference counting keeps overlapping callers in one process visible.
let windowsWriters = 0;
export function beginWindowsSummary(): (() => void) | undefined {
  const worker = process.argv[2];
  if (process.env.RA_WINDOWS_SUMMARY_PIPE !== "1" || (worker !== "serve" && worker !== "distill")) return;
  if (++windowsWriters === 1) process.stderr.write(`tacit-summary:${worker}:start\n`);
  return () => {
    if (--windowsWriters === 0) process.stderr.write(`tacit-summary:${worker}:end\n`);
  };
}
