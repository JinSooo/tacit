import { setDefaultTimeout } from "bun:test";

// Leave time for the live reader tests to open and close their temporary Hub.
setDefaultTimeout(60_000);
