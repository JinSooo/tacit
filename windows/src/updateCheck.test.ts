import { expect, test } from "bun:test";
import { updateCheck } from "./updateCheck";

// Regression: an update source that cannot be reached made the settings page hide "Check for updates".
test("a failed check counts as unreachable, not as an error", async () => {
  expect(await updateCheck(async () => { throw "update_check_failed"; })).toEqual({ status: "unreachable" });
});

test("an unconfigured updater and a reachable source keep their own states", async () => {
  expect(await updateCheck(async () => ({ configured: false, currentVersion: "0.1.0", available: false, version: null })))
    .toEqual({ status: "not_configured" });
  expect(await updateCheck(async () => ({ configured: true, currentVersion: "0.1.0", available: true, version: "0.1.1" })))
    .toEqual({ status: "available", version: "0.1.1" });
});
