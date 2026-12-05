import { dlopen } from "bun:ffi";

export function denyHistoryWrites(): void {
  const sandbox = dlopen("/usr/lib/libsandbox.1.dylib", {
    sandbox_init: { args: ["cstring", "u64", "ptr"], returns: "i32" },
  });
  try {
    // Keep the collector's existing read and TCC permissions. Deny filesystem
    // writes even if SQLite tries to open/create a sidecar during a race.
    const profile = Buffer.from("(version 1)(allow default)(deny file-write*)\0");
    if (sandbox.symbols.sandbox_init(profile, 0n, null) !== 0) throw new Error("Could not deny history database writes");
  } finally {
    sandbox.close();
  }
}
