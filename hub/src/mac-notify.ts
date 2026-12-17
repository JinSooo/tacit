import { dlopen, ptr } from "bun:ffi";
import { statSync } from "node:fs";

function load() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    notify_register_check: { args: ["ptr", "ptr"], returns: "u32" },
    notify_set_state: { args: ["i32", "u64"], returns: "u32" },
    notify_get_state: { args: ["i32", "ptr"], returns: "u32" },
    notify_post: { args: ["ptr"], returns: "u32" },
    notify_cancel: { args: ["i32"], returns: "u32" },
  });
}
let library: ReturnType<typeof load> | undefined;

/**
 * One 64-bit value shared with the Mac app through the system's notification service. The other end is
 * LocalNotification in the app. The name carries the data directory's identity, so separate libraries never reach
 * each other's app, and the system lets only this user post it. Throws where the service is unavailable.
 */
export function macNotification(topic: string, dataDir: string) {
  const { dev, ino } = statSync(dataDir, { bigint: true });
  const name = Buffer.from(`user.uid.${process.getuid!()}.top.jinso.tacit.${topic}.${dev}.${ino}\0`);
  const n = (library ??= load()).symbols, token = new Int32Array(1);
  if (n.notify_register_check(ptr(name), ptr(token)) !== 0) throw new Error("The notification service is unavailable");
  return {
    get() {
      const value = new BigUint64Array(1);
      return n.notify_get_state(token[0]!, ptr(value)) === 0 ? value[0]! : null;
    },
    /** False when the system did not take it. */
    post: (value: bigint) => n.notify_set_state(token[0]!, value) === 0 && n.notify_post(ptr(name)) === 0,
    close() { n.notify_cancel(token[0]!); },
  };
}
