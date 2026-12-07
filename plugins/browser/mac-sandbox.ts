import { dlopen, type Pointer } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { historyCopyDirectory } from "./history-copy.ts";

export function denyHistoryWrites(): void {
  const sandbox = dlopen("/usr/lib/libsandbox.1.dylib", {
    sandbox_init: { args: ["cstring", "u64", "ptr"], returns: "i32" },
    sandbox_free_error: { args: ["ptr"], returns: "void" },
    dup: { args: ["i32"], returns: "i32" },
    dup2: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    // Only the private fallback copy can be created or modified. Browser
    // databases and their sidecars remain protected even if SQLite races.
    const temporary = JSON.stringify(historyCopyDirectory());
    const profile = Buffer.from(`(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${temporary}))\0`);
    const error = new BigUint64Array(1);
    const sink = openSync("/dev/null", "w");
    const stderr = sandbox.symbols.dup(2);
    try {
      // The legacy API can write failures straight to fd 2. The CLI
      // emits its own redacted diagnostic once stderr is restored.
      if (stderr < 0 || sandbox.symbols.dup2(sink, 2) < 0) throw new Error("Could not redirect stderr");
      if (sandbox.symbols.sandbox_init(profile, 0n, error) !== 0) {
        if (error[0]) sandbox.symbols.sandbox_free_error(Number(error[0]) as Pointer);
        throw new Error("Could not deny history database writes");
      }
    } finally {
      if (stderr >= 0) {
        sandbox.symbols.dup2(stderr, 2);
        closeSync(stderr);
      }
      closeSync(sink);
    }
  } finally {
    sandbox.close();
  }
}
