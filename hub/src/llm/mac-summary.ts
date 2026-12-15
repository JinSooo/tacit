import { dlopen, ptr } from "bun:ffi";
import { statSync } from "node:fs";

const summaries = new Set(["day_polish", "day", "day_brief", "conversation_summary",
  "thread_digest", "thread_brief", "project", "project_brief"]);

export function writesSummary(task?: string) {
  return task !== undefined && summaries.has(task);
}

function loadNotify() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    notify_register_check: { args: ["ptr", "ptr"], returns: "u32" },
    notify_set_state: { args: ["i32", "u64"], returns: "u32" },
    notify_get_state: { args: ["i32", "ptr"], returns: "u32" },
    notify_post: { args: ["ptr"], returns: "u32" },
    notify_cancel: { args: ["i32"], returns: "u32" },
  });
}
let library: ReturnType<typeof loadNotify> | undefined;

// The Mac reads the current owner even if it launches mid-call or notifications coalesce.
// Scope by directory identity so separate libraries never light up each other's menu bar.
export function beginMacSummary(dataDir: string): (() => void) | undefined {
  try {
    const { dev, ino } = statSync(dataDir, { bigint: true });
    const name = Buffer.from(`user.uid.${process.getuid!()}.top.jinso.tacit.summary.${dev}.${ino}\0`);
    const n = (library ??= loadNotify()).symbols;
    const token = new Int32Array(1);
    if (n.notify_register_check(ptr(name), ptr(token)) !== 0) return;
    const publish = (pid: bigint) => {
      if (n.notify_set_state(token[0]!, pid) === 0) n.notify_post(ptr(name));
    };
    const owner = BigInt(process.pid);
    publish(owner);
    return () => {
      const current = new BigUint64Array(1);
      if (n.notify_get_state(token[0]!, ptr(current)) === 0 && current[0] === owner) publish(0n);
      n.notify_cancel(token[0]!);
    };
  } catch {
    // A missing notification service must never interrupt a model call.
    return;
  }
}
