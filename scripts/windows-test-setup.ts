import { setDefaultTimeout } from "bun:test";

// The live reader test wraps three sequential tests in a fresh Bun process.
setDefaultTimeout(process.env.RA_WINDOWS_LIVE_RECORD_TEST === "1" ? 20_000 : 60_000);
