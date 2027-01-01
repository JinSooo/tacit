import { test, expect } from "bun:test";
import sync from "../../../schema/fixtures/sync-settings.json";
import shared from "../../../schema/fixtures/phone-shared-management.json";
import sample from "../../../schema/fixtures/watch-desktop-pairing.json";
import names from "../../../schema/fixtures/device-names.json";
import { normalizeDeviceName } from "../../../packages/record/device-name";
import { deviceLabels } from "../deviceLabels";
import type { DeviceInfo } from "../settingsTypes";
import { displayedRole, offeredRoles, roleChange } from "./deviceAccess";
import { mailboxMode, relayAddress, showsRelayConnections } from "./mailbox";
import { isWatchID, readStep, type Reply } from "./watchStep";

test("rename and device labels use the same normalized name", () => {
  for (const { input, name } of names) {
    expect(normalizeDeviceName(input)).toBe(name);
    if (name)
      expect(deviceLabels([{ id: "win-sample01", name: input, platform: "windows" }], "zh")("win-sample01")).toBe(
        name.normalize(),
      );
  }
  expect(normalizeDeviceName("😀".repeat(101))).toBeUndefined();
});
const phone: DeviceInfo = {
  ...sample.watch,
  id: "android-cccc4444",
  platform: "android",
  role: "view",
  manage_shared: false,
};
test("shared management can be offered only to a compatible phone, keeping its view role", () => {
  expect(displayedRole(phone)).toBe("view");
  expect(offeredRoles(phone)).toEqual(["manageShared", "collect"]);
  expect(roleChange(phone, "manageShared")).toEqual(shared.grant);
  const granted = { ...phone, manage_shared: true };
  expect(displayedRole(granted)).toBe("manageShared");
  expect(offeredRoles(granted)).toEqual(["view", "collect"]);
  expect(roleChange(granted, "view")).toEqual(shared.revoke);
  expect(roleChange(granted, "collect")).toEqual({ role: "collect" });
  expect(offeredRoles({ ...phone, role: "collect" })).toEqual(["view", "manageShared"]);
  for (const p of [
    { ...phone, manage_shared: undefined },
    { ...phone, platform: "mac" },
    { ...phone, platform: "windows" },
    { ...phone, role: "agent" as const },
  ]) {
    expect(offeredRoles(p)).not.toContain("manageShared");
  }
  expect(offeredRoles({ ...sample.watch, role: "collect" })).toEqual([]);
});
for (const row of sync)
  test("sync provider selection for " + (row.url ?? "off") + ", pending " + !!row.sync_pending, () => {
    expect(mailboxMode(row)).toBe(row.choice);
  });
test("cross-network settings are available for a peer, ongoing mailbox, or diagnosis", () => {
  expect(showsRelayConnections(true, 0)).toBe(false);
  expect(showsRelayConnections(true, 1)).toBe(true);
  expect(showsRelayConnections(false, 0)).toBe(true);
  expect(showsRelayConnections(true, 0, undefined, true)).toBe(true);
});
test("explicit mailbox addresses exclude credentials, query and insecure networks", () => {
  for (const valid of ["https://sync.example.test/mail", "http://localhost:8990", "http://127.0.0.1:2211"]) {
    expect(relayAddress(" " + valid + " ")).toBe(valid);
  }
  for (const wrong of [
    "http://sync.example.test",
    "https://seed@example.test",
    "https://a.example/?b=1",
    "https://a.example/#fragment",
    "https://example.test/with space",
    "file:///temp",
  ]) {
    expect(relayAddress(wrong)).toBeUndefined();
  }
});
const now = Date.parse(sample.now),
  session = sample.waiting.session;
const read = (reply: Reply) => readStep(reply, session, undefined, now);
test("watch addresses are local, validated and deduplicated", () => {
  const addrs = [...sample.invalid_addresses, ...sample.valid_addresses, ...sample.waiting.addrs];
  expect(read({ ...sample.waiting, addrs })).toMatchObject({ state: "waiting", addrs: sample.valid_addresses });
  expect(read({ ...sample.waiting, addrs: sample.invalid_addresses })).toMatchObject({
    state: "stopped",
    reason: "noAddress",
  });
  expect(isWatchID(sample.watch.id)).toBe(true);
  expect(isWatchID(phone.id)).toBe(false);
});
test("only this watch and this live invitation can advance through approval", () => {
  const waiting = read(sample.waiting);
  if (waiting.state !== "waiting") throw Error("waiting expected");
  const verify = readStep(sample.verify, session, waiting, now);
  if (verify.state !== "verify") throw Error("verify expected");
  expect(verify.code).toBe("00734186");
  const approved = readStep(sample.approved, session, verify, now);
  if (approved.state !== "approved") throw Error("approved expected");
  expect(readStep(sample.paired, session, approved, now)).toEqual({ state: "paired" });
  for (const bad of [
    sample.replaced,
    sample.waiting,
    sample.verify,
    sample.idle,
    { ...sample.approved, code: "91234567" },
  ])
    expect(readStep(bad, session, approved, now).state).toBe("stopped");
  expect(readStep(sample.idle, session, verify, verify.expires)).toMatchObject({ reason: "expired" });
  expect(read({ ...sample.paired, device_id: phone.id })).toMatchObject({ state: "stopped", reason: "invalid" });
});
test("expired, malformed and idle watch responses cannot show the approval action", () => {
  for (const rejected of [
    ...sample.invalid_codes.map((code) => ({ ...sample.verify, code })),
    sample.idle,
    { ...sample.verify, state: "other" },
    { ...sample.waiting, expires_at: sample.now },
    { ...sample.waiting, addrs: [] },
    { ...sample.waiting, expires_at: "invalid" },
    { ...sample.verify, code: 12345678 },
  ]) {
    expect(read(rejected as Reply).state).toBe("stopped");
  }
});
