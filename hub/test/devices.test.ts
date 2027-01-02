import { expect, spyOn, test } from "bun:test";
import * as files from "../src/file-operations.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import driveTransfer from "../../schema/fixtures/drive-transfer.json";
import { HubDB, openExistingHistory } from "../src/db.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { conversationDetail, conversationsIn, localSummaryInput, saveSummary, selfSummarizingDevices, storedSummary } from "../src/conversations.ts";
import { setConversationRelisten } from "../src/conversation-relisten.ts";
import { DistillStore, type Fact } from "../src/distill/store.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { projectDecisions } from "../src/distill/project-decisions.ts";
import type { DraftItem, ReviewItem } from "../src/distill/day-review.ts";
import { assignStep, conversationStep, dayStep, distillRound, sliceStep, type LLM } from "../src/distill/run.ts";
import { conversationReview } from "../src/distill/conversation-review.ts";
import { excludedDistillRoot, markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { projectionInvalidationSince, projectionWithdrawal, touchProjectionDay } from "../src/devices/projection-store.ts";
import { identityFromRaw, openRequest, readEnvelope, suite, utf8 } from "../src/devices/envelope.ts";
import type { SettingsDeps } from "../src/settings.ts";
import { saveConfig } from "../src/llm/config.ts";
import { OperationLog } from "../src/operation-log.ts";
import { startServer } from "../src/server.ts";
import { toLocalIso, ulid, validateRecord } from "../../packages/record/index.ts";
import { ANDROID_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import deviceNames from "../../schema/fixtures/device-names.json";
import phoneHistory from "../../schema/fixtures/phone-shared-text.json";
import desktop from "../../schema/fixtures/desktop-sync.json";
import replay from "../../schema/fixtures/desktop-history-replay.json";
import shared from "../../schema/fixtures/phone-shared-management.json";
import phoneVersion from "../../schema/fixtures/phone-sync-version.json";
import vectors from "../../schema/fixtures/device-envelope.json";
import localAudio from "../../schema/fixtures/device-local-audio.json";
import recentDiagnostics from "../../schema/fixtures/diagnostic-recent-events.json";
import localConversations from "../../schema/fixtures/device-local-conversation.json";
import { operationAccess, type DeviceRole, type PairingRole } from "../src/devices/permissions.ts";
import { Projection, type ProjectionPage } from "../src/devices/projection.ts";
import { DirectPulls } from "../src/devices/direct-pulls.ts";
import { removeDevice, updateDeviceRole } from "../src/devices/store.ts";
import { backupReports as readBackupReports, driveInbox } from "../src/incremental-backup.ts";
import { libraryReports, snapshotCoverage, acceptPhoneReport } from "../src/backup-coverage.ts";
import backupReports from "../../schema/fixtures/backup-coverage.json";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { auditSecurity, pruneSecurityAudit } from "../src/security-audit.ts";
import { decodePairing, DeviceClient, type ResponseEnvelope } from "../src/devices/client.ts";
import { deviceFixture } from "./generate-device-fixture.ts";
import { DriveInbox } from "../src/drive-inbox.ts";
import { checkLinkedRecordings } from "./linked-recording-check.ts";
import { fixture, reviewEvidence, seedVoiceprint, setup, removeDeviceRoleSchema, removeProjectionSchema, weChatMessage } from "./helpers.ts";

import { readHub } from "../src/agent-cli/client.ts";
import { gitOrigin } from "../src/agent-cli/context-cache.ts";
import { deviceAccount, ensureAgentIdentity, fileAgentSecrets } from "../src/agent-cli/identity.ts";

const minute = 60_000;

async function runningHub(beforeModelKeySet?: () => Promise<void>, ports?: { local: number; lan: number }, extraSettings?: Partial<SettingsDeps>) {
  const modelKeys = new Map<string, string>();
  const ctx = setup();
  const probe = Bun.serve({ hostname: "0.0.0.0", port: ports?.lan ?? 0, fetch: () => new Response() });
  const lanPort = probe.port!;
  await probe.stop(true);
  writeFileSync(join(ctx.dir, "hub.json"), JSON.stringify({ lan_port: lanPort }));
  let now = Date.now(), key: string | null = null, writes = 0;
  const options = {
    db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: ports?.local ?? 0, localStatusPort: 0, settings: { dataDir: ctx.dir, env: {}, keychain: {
      async has(provider: string) { return modelKeys.has(provider); },
      async set(provider: string, key: string) { await beforeModelKeySet?.(); modelKeys.set(provider, key); },
      async remove(provider: string) { return modelKeys.delete(provider); },
    }, probePort: async () => {}, llm: { readKey: (provider: string) => modelKeys.get(provider) ?? "" }, ...extraSettings },
    deviceDeps: {
      backupReport: readBackupReports(ctx.dir, ctx.config.dbKey),
      driveInbox: driveInbox(ctx.dir, ctx.config.dbKey),
      now: () => now, addresses: () => ["192.0.2.2"], name: "测试中枢",
      keys: { read: () => key, write: (value: string) => { key = value; writes++; } },
    },
  };
  let server = startServer(options);
  const lan = `http://127.0.0.1:${lanPort}`;
  const admin = (path: string, method = "GET", body?: object) =>
    fetch(new URL(path, server.url), { method, headers: { Authorization: `Bearer ${ctx.config.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const settings = (suffix = "", method = "GET", body?: object) => admin("/v1/settings/devices" + suffix, method, body);
  async function invite(role?: PairingRole) {
    const res = await settings("/pairing", "POST", role && { role });
    expect(res.status).toBe(200);
    const { uri, expires_at } = await res.json() as { uri: string; expires_at: string };
    const pairing = decodePairing(uri);
    expect(pairing.expires_at).toBe(expires_at);
    return pairing;
  }
  async function pair(role?: PairingRole, platform = role === undefined ? "android" : "mac") {
    const invitation = await invite(role), client = await DeviceClient.fromInvite(invitation, lan);
    expect((await client.pair(invitation, platform)).status).toBe(200);
    return client;
  }
  return {
    ...ctx, lan, lanPort, admin, settings, invite, pair,
    get origin() { return server.url.origin; },
    time: () => now,
    advance(ms: number) { now += ms; },
    get writes() { return writes; },
    loseKey() { key = null; },
    async restart() { await server.stop(true); server = startServer(options); },
    async dispose() { await server.stop(true); ctx.cleanup(); },
  };
}

test("direct phone backup reports are limited to the sender, permission revision and current session", async () => {
  const hub = await runningHub(undefined, undefined, { mode: "mac" });
  try {
    const first = await hub.pair("view", "android"), second = await hub.pair("view", "android");
    const collector = await hub.pair("collect", "android");
    const main = await hub.pair("admin", "mac");
    const at = new Date(hub.time() - minute).toISOString();
    const phone_backup = { version: 1, mode: "audio", last: at, has_audio: true, path: "private-path", unknown: "not-shared" };
    const status = async () => (await (await hub.settings()).json()) as any;
    const active = async () => (await status()).devices.find((d: any) => d.id === first.device);
    expect((await active()).phone_backup).toBeUndefined();
    expect((await first.send("relay", {})).body.backup_status).toBe(1);
    expect((await collector.send("relay", {})).body.backup_status).toBeUndefined();
    const sent = await first.send("sync", { cursor: 0, phone_backup });
    expect(sent.status).toBe(200);
    expect(sent.body.library_backup).toEqual({ target: "off" });
    expect((await second.send("sync", { cursor: 0 })).body.library_backup).toBeUndefined();
    expect((await collector.send("sync", { cursor: 0, phone_backup })).body.library_backup).toBeUndefined();
    expect((await main.send("sync", { cursor: 0, phone_backup })).body.library_backup).toBeUndefined();
    const observation = (await active()).phone_backup;
    expect(observation).toEqual({ mode: "audio", last: at, has_audio: true, observed: new Date(hub.time()).toISOString() });
    const visible = await status();
    expect(visible.devices.find((d: any) => d.id === second.device).phone_backup).toBeUndefined();
    expect(visible.devices.find((d: any) => d.id === main.device).phone_backup).toBeUndefined();
    expect(visible.devices.find((d: any) => d.id === collector.device).phone_backup).toBeUndefined();
    expect(JSON.stringify(visible)).not.toContain("private-path");
    expect(JSON.stringify(visible)).not.toContain("not-shared");
    // A damaged optional extension never interrupts record sync or keeps stale success.
    expect((await first.send("sync", { cursor: 0, phone_backup: { ...phone_backup, mode: {} } })).status).toBe(200);
    expect((await active()).phone_backup).toBeUndefined();
    await first.send("sync", { cursor: 0, phone_backup });
    updateDeviceRole(hub.db.db, first.device, "collect");
    expect((await active()).phone_backup).toBeUndefined();
    updateDeviceRole(hub.db.db, first.device, "view");
    await first.send("sync", { cursor: 0, phone_backup });
    await hub.restart();
    expect((await active()).phone_backup).toBeUndefined();
  } finally { await hub.dispose(); }
});

test("an encrypted backup receipt follows the saved records, not subsequent sync or another backup destination", async () => {
  const hub = await runningHub();
  try {
    const a = await hub.pair("view", "android"), b = await hub.pair("admin", "windows");
    const at = new Date(hub.time() - minute).toISOString();
    const append = () => hub.db.ingest([fixture({ device: a.device!, source: "manual.note" })]);
    expect(append().accepted).toBe(1);
    const coverage = snapshotCoverage(hub.file, hub.config.dbKey, "fixture", at);
    expect(coverage).toBeDefined();
    expect(coverage).not.toContain(a.device!);
    const state = { store: "fixture", coverage, drive: true as const, last: { created_at: at } };
    const reports = libraryReports(() => state, () => hub.config.dbKey);
    expect(append().accepted).toBe(1);
    expect(reports()?.counts?.get(a.device!)).toBe(1);
    expect(reports()?.counts?.get(b.device!)).toBe(0);
    expect(reports()?.status).toEqual({ target: "drive", last: at });
    state.store = "unrelated";
    expect(reports()).toBeUndefined();
    state.coverage = undefined;
    expect(reports()?.counts).toBeUndefined();
  } finally { await hub.dispose(); }
});

test("a direct viewer sees only its saved count and a damaged receipt cannot interrupt sync", async () => {
  const hub = await runningHub(undefined, undefined, { mode: "mac" });
  try {
    const phone = await hub.pair("view", "android"), other = await hub.pair("view", "android");
    const computer = await hub.pair("admin", "windows"), viewer = await hub.pair("view", "mac");
    const at = new Date(hub.time() - minute).toISOString();
    const store = crypto.randomUUID();
    const add = (device: string) => hub.db.ingest([fixture({ device, source: "manual.note" })]);
    expect(add(phone.device!).accepted).toBe(1);
    const coverage = snapshotCoverage(hub.file, hub.config.dbKey, store, at);
    const path = join(hub.dir, "incremental-backup.json");
    const save = (value: unknown) => writeFileSync(path, JSON.stringify(value));
    const snapshot = { store, coverage, path: join(hub.dir, "private-destination"), drive: true, last: { created_at: at } };
    save(snapshot);
    expect(add(phone.device!).accepted).toBe(1);
    const request = { cursor: 0, phone_backup: { mode: "off", version: 1 } };
    const state = { target: "drive", last: at };
    expect((await viewer.send("devices.list", {})).status).toBe(403);
    const own = await viewer.send("backup.transfer", { action: "status", id: phone.device });
    expect(own.body).toEqual({ available: false, library_backup: { ...state, records: 0 } });
    expect((await phone.send("sync", request)).body.library_backup).toEqual({ ...state, records: 1 });
    expect((await other.send("sync", request)).body.library_backup).toEqual({ ...state, records: 0 });
    const report = await computer.send("devices.list", {});
    expect(report.status).toBe(200);
    expect(report.body.library_backup).toEqual(state);
    expect(JSON.stringify(report.body)).not.toContain("private-destination");
    expect(report.body.devices).toContainEqual(expect.objectContaining({ id: phone.device, records: 2, backup_records: 1 }));
    save({ ...snapshot, store: crypto.randomUUID() });
    const changed = await phone.send("sync", request);
    expect(changed.status).toBe(200);
    expect(changed.body.library_backup).toBeUndefined();
    save({ ...snapshot, coverage: undefined, error: "backup_destination_unavailable" });
    expect((await phone.send("sync", request)).body.library_backup).toEqual({ ...state, problem: true });
    save({ broken: true });
    expect((await phone.send("sync", request)).body.library_backup).toBeUndefined();
  } finally { await hub.dispose(); }
});

function driveFixture(dir: string, key: string, destination: string) {
  const store = crypto.randomUUID();
  const path = join(realpathSync(destination), "Tacit Backups");
  for (const name of ["blocks", "points"]) mkdirSync(join(path, name), { recursive: true });
  const key_check = createHmac("sha256", key).update("tacit-incremental/store/" + store).digest("hex");
  writeFileSync(join(path, "store.json"), JSON.stringify({ id: store, format: "tacit-incremental", version: 1, key_check }));
  const select = () => writeFileSync(join(dir, "incremental-backup.json"), JSON.stringify({
    path, store, drive: true, driveSession: crypto.randomUUID(), last: { created_at: new Date().toISOString() },
  }));
  select();
  return { path, select };
}

// Opaque fixture with valid framing only. The host never sees the phone key.
function framedPhoneFile(kinds = ["text", "pcm", "point", "index"]) {
  const prefix = "tacit-phone-v1-" + randomBytes(16).toString("hex") + "-";
  const parts = [Buffer.from("TACIT-PHONE-FILE-1\n")];
  for (const kind of kinds) {
    const name = prefix + (kind === "index" ? kind : kind + "-" + randomBytes(32).toString("hex"));
    const payload = randomBytes(kind === "pcm" ? 530_000 : 100);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    parts.push(Buffer.from([name.length]), Buffer.from(name), length, payload);
  }
  return Buffer.concat([...parts, Buffer.from([0]), randomBytes(32)]);
}

test("a drive client can tag an in-flight phone backup between authenticated chunks and before finish", async () => {
  const hub = await runningHub(undefined, undefined, { mode: "mac" });
  const destination = mkdtempSync(join(tmpdir(), "drive-tag-"));
  try {
    const phone = await hub.pair("view", "android");
    const { path } = driveFixture(hub.dir, hub.config.dbKey, destination);
    const settings = async () => {
      const page = await (await hub.settings()).json() as any;
      return page.devices.find((row: any) => row.id === phone.device).drive_backup;
    };
    expect((await hub.settings("/" + phone.device + "/backup", "PUT", {
      enabled: true, selection: (await settings()).selection,
    })).status).toBe(200);
    const { slot, file } = (await settings()).join;
    const transfer = (fields: object) => phone.send("backup.transfer", { slot, ...fields });
    const bytes = framedPhoneFile();
    const { upload, chunk_bytes } = (await transfer({ action: "begin" })).body;
    const size = driveTransfer.begin.chunk_bytes;
    expect(chunk_bytes).toBe(size);
    const dir = join(path, "Devices"), pending = join(hub.dir, "." + upload + ".part");
    for (let offset = 0; offset < bytes.length; offset += size) {
      const data = bytes.subarray(offset, offset + size).toString("base64url");
      expect((await transfer({ action: "chunk", upload, offset, data })).status).toBe(200);
      expect(readdirSync(dir)).toEqual([]);
      chmodSync(pending, 0o400);
      chmodSync(pending, 0o600);
    }
    const finish = { action: "finish", upload, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    expect((await transfer(finish)).status).toBe(200);
    expect((await transfer(finish)).status).toBe(200);
    expect(readdirSync(dir)).toEqual([file]);
    expect(readFileSync(join(dir, file))).toEqual(bytes);
  } finally { await hub.dispose(); rmSync(destination, { recursive: true, force: true }); }
}, 30_000);

test.skipIf(process.platform === "win32")("revoking a drive grant during readback cannot discard a subsequent upload", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-revoke-")));
  const work = join(root, "work"), path = join(root, "drive");
  mkdirSync(work);
  mkdirSync(path);
  const peer = { role: "view", platform: "android", local_only: 0, role_revision: 1 };
  const device = "phone-test";
  let persisted: unknown;
  const inbox = new DriveInbox({
    work, target: () => ({ path, scope: "test", check() {} }),
    read: () => structuredClone(persisted),
    write: (_, value) => { persisted = structuredClone(value); },
  });
  const grant = (enabled: boolean) => inbox.configure(device, peer, {
    enabled, selection: inbox.describe(device, peer)!.selection,
  });
  const call = (request: object) => inbox.transfer(device, peer, { ...request }, Date.now());
  const begin = () => {
    const slot = inbox.describe(device, peer)!.join!.slot;
    const { upload } = call({ action: "begin", slot }) as { upload: string };
    const prefix = Buffer.from("TACIT-PHONE-FILE-1\n");
    call({ action: "chunk", slot, upload, offset: 0, data: prefix.toString("base64url") });
    return { slot, upload, file: join(work, "." + upload + ".part"), prefix };
  };
  try {
    grant(true);
    const { slot, upload, file, prefix } = begin();
    chmodSync(file, 0o400);
    chmodSync(file, 0o600);
    const next = { action: "chunk", slot, upload, offset: prefix.length, data: "AQ" };
    const recheck = call(next);
    if (typeof recheck !== "function") throw Error("expected a deferred read");
    const pending = recheck();
    expect(() => call(next)).toThrow();
    grant(false);
    grant(true);
    const fresh = begin();
    await expect(pending).rejects.toMatchObject({ status: 403 });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(fresh.file)).toEqual(prefix);
    expect(readdirSync(join(path, "Devices"))).toEqual([]);
    call({ action: "abort", slot: fresh.slot, upload: fresh.upload });
    expect(readdirSync(work)).toEqual([]);
  } finally { inbox.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("drive inbox reclaims only abandoned local uploads after an unclean restart, even with the drive offline", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-interrupted-")));
  const work = join(root, "main"), destination = join(root, "sync");
  mkdirSync(work);
  mkdirSync(destination);
  const key = randomBytes(32).toString("hex");
  const { path } = driveFixture(work, key, destination);
  // Exit without stop(). Start a second receiver while the original process
  // is still writing, then reopen offline after the writer has gone away.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { driveInbox } from "./incremental-backup.ts";
    const input = Bun.stdin.stream().getReader();
    const { work, key } = JSON.parse(new TextDecoder().decode((await input.read()).value));
    const inbox = driveInbox(work, key);
    const peer = { role: "view", platform: "android", local_only: 0, role_revision: 1 };
    for (const device of ["one", "two"]) {
      inbox.configure(device, peer, { enabled: true, selection: inbox.describe(device, peer).selection });
      const slot = inbox.describe(device, peer).join.slot;
      const { upload } = inbox.transfer(device, peer, { action: "begin", slot }, Date.now());
      const data = Buffer.from("TACIT-PHONE-FILE-1\\n").toString("base64url");
      inbox.transfer(device, peer, { action: "chunk", slot, upload, offset: 0, data }, Date.now());
    }
    process.stdout.write("ready");
    await input.read();
    process.exit(0);
  `], { cwd: join(import.meta.dir, "../src"), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    child.stdin.write(JSON.stringify({ work, key }));
    await child.stdin.flush();
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toBe("ready");
    const parts = () => readdirSync(work).filter(s => s.endsWith(".part")).sort();
    const files = parts();
    expect(files).toHaveLength(2);
    const second = driveInbox(work, key);
    const peer = { role: "view", platform: "android", local_only: 0, role_revision: 1 };
    const slot = second.describe("one", peer)!.join!.slot;
    try {
      expect(() => second.transfer("one", peer, { action: "begin", slot }, Date.now())).toThrow();
    } finally { second.stop(); }
    expect(parts()).toEqual(files);
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(readdirSync(join(path, "Devices"))).toEqual([]);
    renameSync(destination, destination + "-offline");
    const old = join(work, files[1]!);
    renameSync(old, old + ".saved");
    writeFileSync(old, "new contents");
    const other = "." + crypto.randomUUID() + ".part";
    writeFileSync(join(work, other), "no receipt");
    driveInbox(work, randomBytes(32).toString("hex")).stop();
    expect(parts()).toHaveLength(3);
    driveInbox(work, key).stop();
    expect(parts()).toEqual([files[1]!, other].sort());
    expect(readFileSync(old, "utf8")).toBe("new contents");
    expect(readFileSync(old + ".saved", "utf8")).toBe("TACIT-PHONE-FILE-1\n");
    expect(readFileSync(join(work, other), "utf8")).toBe("no receipt");
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("interrupted receipts reconcile after restart and never overwrite same-size replacements", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "drive-publication-")));
  const peer = { role: "view", platform: "android", local_only: 0, role_revision: 1 };
  const device = "android-abcdefgh";
  let persisted: unknown, stopAfterPublish = true;
  const config = {
    target: () => ({ path, scope: "current", check: () => {} }),
    read: () => structuredClone(persisted),
    write: (_id: string, value: unknown) => {
      if (stopAfterPublish && (value as { receipt?: unknown })?.receipt) throw Error("interrupted after rename");
      persisted = structuredClone(value);
    },
  };
  let inbox = new DriveInbox(config);
  const call = (request: object) => inbox.transfer(device, peer, { ...request }, Date.now());
  try {
    inbox.configure(device, peer, { enabled: true, selection: inbox.describe(device, peer)!.selection });
    const { slot, file } = inbox.describe(device, peer)!.join!;
    const begin = () => call({ action: "begin", slot }) as { upload: string; chunk_bytes: number };
    const packet = (bytes: Buffer, splits: number[] = []) => {
      const { upload, chunk_bytes } = begin();
      for (let offset = 0; offset < bytes.length;) {
        const end = Math.min(bytes.length, offset + (splits.shift() ?? chunk_bytes));
        call({ action: "chunk", slot, upload, offset, data: bytes.subarray(offset, end).toString("base64url") });
        offset = end;
      }
      return { action: "finish", slot, upload, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    const first = framedPhoneFile(), destination = join(path, "Devices", file);
    // Split the magic, first name and body size across separate chunks.
    const finish = packet(first, [2, 17, 3, 78, 38, 1]);
    expect(() => call(finish)).toThrow();
    expect(readFileSync(destination).equals(first)).toBe(true);
    stopAfterPublish = false;
    inbox.stop();
    inbox = new DriveInbox(config);
    expect(call(finish)).toMatchObject({ sha256: finish.sha256, file });
    const second = framedPhoneFile();
    const done = packet(second);
    call(done);
    expect(readFileSync(destination).equals(second)).toBe(true);
    if (process.platform === "win32") {
      // A drive client may read without sharing delete access. Exercise the real
      // replacement on Windows and keep the good copy if the file stays busy.
      const reader = Bun.spawn([join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        "-NoProfile", "-NonInteractive", "-Command",
        '$f=[IO.File]::Open($env:TACIT_TEMP_BUNDLE,"Open","Read","Read");try{[Console]::WriteLine("ready");[void][Console]::ReadLine()}finally{$f.Dispose()}'],
        { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, TACIT_TEMP_BUNDLE: destination } });
      try {
        const { value } = await reader.stdout.getReader().read();
        expect(new TextDecoder().decode(value).trim()).toBe("ready");
        const locked = packet(framedPhoneFile());
        expect(() => call(locked)).toThrow();
        expect(readFileSync(destination).equals(second)).toBe(true);
      } finally {
        reader.stdin.end();
        await reader.exited;
      }
      call(packet(second));
      expect(readFileSync(destination).equals(second)).toBe(true);
    }
    const replacement = randomBytes(second.length), next = packet(framedPhoneFile());
    renameSync(destination, destination + ".saved");
    writeFileSync(destination, replacement);
    expect(() => call(next)).toThrow();
    expect(() => call(done)).toThrow();
    expect(() => begin()).toThrow();
    expect(readFileSync(destination).equals(replacement)).toBe(true);
    expect(readFileSync(destination + ".saved").equals(second)).toBe(true);
  } finally { inbox.stop(); rmSync(path, { recursive: true, force: true }); }
});

for (const platform of ["mac", "windows"]) test(platform + " recorder joins directly, then restores audio offline without the primary library", async () => {
  const hub = await runningHub(undefined, undefined, { mode: "mac" });
  const destination = mkdtempSync(join(tmpdir(), "drive-peer-"));
  try {
    const client = await hub.pair("admin", platform);
    const { path } = driveFixture(hub.dir, hub.config.dbKey, destination);
    const settings = async () => {
      const page = await (await hub.settings()).json() as any;
      return page.devices.find((row: any) => row.id === client.device).drive_backup;
    };
    const { selection } = await settings();
    expect((await client.send("backup.transfer", { action: "proof" })).status).toBe(403);
    expect((await hub.settings("/" + client.device + "/backup", "PUT", { selection, enabled: true })).status).toBe(200);
    await checkLinkedRecordings(destination, path, hub.db, client, (await settings()).join.slot, platform === "windows");
  } finally { await hub.dispose(); rmSync(destination, { recursive: true, force: true }); }
}, 30_000);

test("a paired phone needs a local grant and only a complete, checked file replaces its own drive backup", async () => {
  const hub = await runningHub(undefined, undefined, { mode: "mac" });
  const destination = mkdtempSync(join(tmpdir(), "drive-join-"));
  try {
    const phone = await hub.pair("view", "android"), other = await hub.pair("view", "android");
    const admin = await hub.pair("admin", "windows");
    const fixture = driveFixture(hub.dir, hub.config.dbKey, destination);
    const settings = async (peer = phone) => {
      const page = await (await hub.settings()).json() as any;
      return page.devices.find((row: any) => row.id === peer.device).drive_backup;
    };
    const approve = (selection: string, enabled: boolean, peer = phone) =>
      hub.settings("/" + peer.device + "/backup", "PUT", { selection, enabled });
    const transfer = (data: object) => phone.send("backup.transfer", data);
    const query = { action: "status" };
    const before = await settings();
    expect(before.selection).toMatch(/^[a-f0-9]{64}$/);
    expect(before.join).toBeUndefined();
    expect((await transfer(query)).body).toEqual({ available: false });
    const sync = async () => (await phone.send("sync", { cursor: 0, phone_backup: { version: 1, mode: "off" } })).body.library_backup;
    expect(await sync()).not.toHaveProperty("join");
    expect((await approve(before.selection, true)).status).toBe(200);
    const approved = await settings();
    const { slot, file } = approved.join;
    expect(approved.selection).not.toBe(before.selection);
    expect(file).toBe("Phone-" + slot.slice(0, 8) + ".tacit-phone");
    expect((await transfer(query)).body).toEqual({ available: true, slot, file });
    expect(await sync()).toMatchObject({ join: { slot, file } });
    expect((await other.send("backup.transfer", { action: "begin", slot })).status).toBe(403);
    expect(JSON.stringify((await admin.send("devices.list", {})).body)).not.toContain(slot);
    const target = join(fixture.path, "Devices", file);
    const content = framedPhoneFile();
    const packet = async (payload: Buffer, peer = phone, targetSlot = slot) => {
      const started = await peer.send("backup.transfer", { action: "begin", slot: targetSlot });
      expect(started.status).toBe(200);
      const { upload, chunk_bytes } = started.body;
      const size = driveTransfer.begin.chunk_bytes;
      expect(chunk_bytes).toBe(size);
      for (let offset = 0; offset < payload.length; offset += size) {
        const data = payload.subarray(offset, offset + size);
        const part = await peer.send("backup.transfer", { action: "chunk", upload, slot: targetSlot, offset,
          data: data.toString("base64url") });
        expect(part).toMatchObject({ status: 200, body: { next: offset + data.length } });
      }
      return { action: "finish", slot: targetSlot, upload, bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") };
    };
    const finish = await packet(content);
    expect(existsSync(target)).toBe(false);
    const receipt = await transfer(finish);
    expect(receipt).toMatchObject({ status: 200, body: { slot, file, bytes: content.length, sha256: finish.sha256 } });
    expect((await transfer(finish)).body).toEqual(receipt.body);
    expect(readFileSync(target).equals(content)).toBe(true);
    // Wrong hash, wrong file format and a dropped connection all preserve the old file.
    expect((await transfer({ ...await packet(framedPhoneFile()), sha256: "0".repeat(64) })).status).toBe(409);
    for (const invalid of [Buffer.alloc(95), framedPhoneFile(["point", "text", "index"]),
      framedPhoneFile(["text", "point", "text", "index"]), framedPhoneFile(["text", "index"])]) {
      const { upload } = (await transfer({ action: "begin", slot })).body;
      expect((await transfer({ action: "chunk", slot, upload, offset: 0, data: invalid.toString("base64url") })).status).toBe(409);
      expect(readFileSync(target).equals(content)).toBe(true);
    }
    expect((await transfer(await packet(content.subarray(0, -1)))).status).toBe(409);
    const cancelled = await packet(framedPhoneFile());
    expect((await transfer({ action: "abort", slot, upload: cancelled.upload })).status).toBe(200);
    expect((await transfer(cancelled)).status).toBe(409);
    expect(readFileSync(target).equals(content)).toBe(true);
    await hub.restart();
    expect((await settings()).join).toEqual({ slot, file, bytes: content.length, last: receipt.body.last });
    // Both devices have an upload in flight. Revoking one must preserve its
    // prior file without cancelling the other device or sharing its receipt.
    expect((await approve((await settings(other)).selection, true, other)).status).toBe(200);
    const second = (await settings(other)).join;
    expect(second.file).not.toBe(file);
    const secondBytes = framedPhoneFile();
    const [revoked, continued] = await Promise.all([packet(framedPhoneFile()), packet(secondBytes, other, second.slot)]);
    expect((await approve(approved.selection, false)).status).toBe(200);
    expect((await transfer(revoked)).status).toBe(403);
    expect(readFileSync(target).equals(content)).toBe(true);
    expect((await other.send("backup.transfer", continued)).body).toMatchObject({ file: second.file, slot: second.slot });
    expect((await transfer(query)).body).toEqual({ available: false });
    expect(readFileSync(join(fixture.path, "Devices", second.file)).equals(secondBytes)).toBe(true);
    expect(readdirSync(join(fixture.path, "Devices")).sort()).toEqual([file, second.file].sort());
    const next = await settings();
    expect((await approve(next.selection, true)).status).toBe(200);
    const updated = await settings();
    expect(updated.join.slot).not.toBe(slot);
    expect((await transfer({ action: "begin", slot })).status).toBe(403);
    fixture.select();
    expect((await approve(updated.selection, true)).status).toBe(409);
    expect((await transfer(query)).body).toEqual({ available: false });
    const current = await settings();
    expect((await approve(current.selection, true)).status).toBe(200);
    updateDeviceRole(hub.db.db, phone.device, "collect");
    expect((await transfer(query)).status).toBe(403);
    updateDeviceRole(hub.db.db, phone.device, "view");
    expect((await transfer(query)).body).toEqual({ available: false });
    for (const name of readdirSync(hub.dir).filter(n => n.startsWith("backup-device-"))) {
      const read = readFileSync(join(hub.dir, name), "utf8");
      expect(read).not.toContain(phone.device!);
      expect(read).not.toContain(slot);
    }
  } finally { await hub.dispose(); rmSync(destination, { recursive: true, force: true }); }
}, 30_000);

test("phone recovery states use only the agreed wire fields", () => {
  const now = Date.parse("2027-01-02T00:00:00.000Z");
  for (const example of backupReports) {
    const { version, ...body } = example.wire;
    const expected: Record<string, unknown> = { ...body, observed: new Date(now).toISOString() };
    expect(expected).toEqual(acceptPhoneReport(example.wire, now)!);
  }
  for (const bad of [null, [], {}, { version: 1, mode: "off", problem: true },
    { version: 1, mode: "audio", last: "bad", has_audio: true },
    { version: 1, mode: "audio", last: "2027-01-03T00:00:00.000Z", has_audio: true },
    { version: 1, mode: "text", has_audio: true }]) expect(acceptPhoneReport(bad, now)).toBeUndefined();
});

test("a queued pull cannot deliver a page after its viewer loses access", async () => {
  const hub = await runningHub();
  const enqueue = DirectPulls.prototype.run;
  const pending = spyOn(DirectPulls.prototype, "run");
  try {
    const first = await hub.pair("view"), second = await hub.pair("view"), retained = await hub.pair("view");
    // Revoke access exactly between queueing and dispatch, without a timer race.
    const whileQueued = (change: () => void) => pending.mockImplementationOnce(function<T>(this: DirectPulls, read: (batched: boolean) => T) {
      const reply = (enqueue<T>).call(this, read);
      change();
      return reply;
    });
    whileQueued(() => updateDeviceRole(hub.db.db, first.device, "collect", { now: hub.time() }));
    expect(await first.send("projection.pull", { cursor: 0 })).toMatchObject({
      status: 200, body: { kind: "projection.reset", reset: true, more: false, changes: [], cursor: 0 },
    });
    whileQueued(() => removeDevice(hub.db.db, second.device, { now: hub.time() }));
    await expect(second.send("projection.pull", { cursor: 0 })).rejects.toMatchObject({ status: 401 });
    const pages = await Promise.all(Array.from({ length: 12 }, () => retained.send<ProjectionPage>("projection.pull", { cursor: 0 })));
    expect(pages.every(p => p.status === 200 && Array.isArray(p.body.changes))).toBe(true);
  } finally { pending.mockRestore(); await hub.dispose(); }
});

test("a change to shared management during a direct pull never tells the phone to erase its view cache", async () => {
  const hub = await runningHub();
  const enqueue = DirectPulls.prototype.run;
  const pending = spyOn(DirectPulls.prototype, "run");
  try {
    const phone = await hub.pair("view", "android");
    const manage = (manageShared: boolean) => updateDeviceRole(hub.db.db, phone.device, "view", { now: hub.time(), manageShared });
    for (const granted of [true, false]) {
      pending.mockImplementationOnce(function<T>(this: DirectPulls, read: (batched: boolean) => T) {
        const reply = (enqueue<T>).call(this, read);
        manage(granted);
        return reply;
      });
      const page = await phone.send("projection.pull", { cursor: 0 });
      expect(page.status).toBe(200);
      expect(typeof page.body.shared_revision === "number").toBe(granted);
    }
    // A page whose grant changed after the read must be retried, never delivered stale.
    pending.mockImplementationOnce(async function<T>(this: DirectPulls, read: (batched: boolean) => T) {
      const result = await (enqueue<T>).call(this, read);
      manage(true);
      return result;
    });
    expect((await phone.send("projection.pull", { cursor: 0 })).status).toBe(409);
    expect((await phone.send("projection.pull", { cursor: 0 })).status).toBe(200);
    pending.mockImplementationOnce(function<T>(this: DirectPulls, read: (batched: boolean) => T) {
      const reply = (enqueue<T>).call(this, read);
      this.stop();
      return reply;
    });
    await expect(phone.send("projection.pull", { cursor: 0 })).rejects.toMatchObject({ status: 503 });
  } finally { pending.mockRestore(); await hub.dispose(); }
});

for (const op of ["history.shared", "records.get"]) test(`手机读取 ${op} 时更改共享管理权只需重试，撤回的内容不随重试返回`, async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    const kept = fixture({ source: "manual.note", body: "保留花种清单" });
    const removed = fixture({ source: "manual.note", body: "撤下旧版图纸" });
    expect(hub.db.ingest([kept, removed]).accepted).toBe(2);
    const { epoch, cursor } = (await phone.send<ProjectionPage>("projection.pull", { cursor: 0, shared_history: 1 })).body;
    const body = op === "history.shared" ? { kind: "records", epoch, since: 0 } :
      { ids: [kept.id, removed.id], include_corrections: true };
    const read = () => phone.send(op, body);
    const manage = (manageShared: boolean) => updateDeviceRole(hub.db.db, phone.device, "view", { now: hub.time(), manageShared });
    // Change the grant after the actual page transaction, before the encrypted reply is released.
    const duringRead = async (change: () => void) => {
      const history = Projection.prototype.sharedHistory, original = Projection.prototype.read;
      const pending = op === "history.shared"
        ? spyOn(Projection.prototype, "sharedHistory").mockImplementationOnce(function(this: Projection, ...args) {
          const page = history.apply(this, args);
          queueMicrotask(change);
          return page;
        })
        : spyOn(Projection.prototype, "read").mockImplementationOnce(function(this: Projection, ...args) {
          const page = original.apply(this, args);
          queueMicrotask(change);
          return page;
        });
      try { return await read(); } finally { pending.mockRestore(); }
    };
    const before = await read();
    expect(before.status).toBe(200);
    expect(before.body.records).toHaveLength(2);
    const retry = { status: 409, body: { error: "设备权限已更新，请重试" } };
    expect(await duringRead(() => manage(true))).toEqual(retry);
    expect(await read()).toEqual(before);
    expect(await duringRead(() => { manage(false); hub.db.delete(removed.id); })).toEqual(retry);
    const next = await phone.send<ProjectionPage>("projection.pull", { epoch, cursor });
    expect(next.body.reset).toBe(false);
    expect(next.body.changes.filter(row => row.kind === "record_gone").map(row => row.id)).toEqual([removed.id]);
    const fresh = await read();
    expect(fresh.status).toBe(200);
    expect(fresh.body.records).toEqual([expect.objectContaining(op === "history.shared"
      ? { id: kept.id, version_id: kept.id } : { id: kept.id, body: kept.body, cacheable: true })]);
    expect(await duringRead(() => updateDeviceRole(hub.db.db, phone.device, "collect", { now: hub.time() })))
      .toEqual({ status: 403, body: { error: "当前设备权限不足" } });
    manage(false);
    await expect(duringRead(() => removeDevice(hub.db.db, phone.device, { now: hub.time() }))).rejects.toMatchObject({ status: 401 });
  } finally { await hub.dispose(); }
});

test("a failed page commit leaves no cursor or nonce and records a failed operation", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view"), sql = hub.db.db;
    const nonce = randomBytes(16).toString("base64url");
    const pull = () => viewer.send("projection.pull", { cursor: 0 }, { nonce });
    sql.exec(`CREATE TEMP TABLE allowed(n INTEGER PRIMARY KEY);
      CREATE TEMP TABLE attempts(n INTEGER REFERENCES allowed(n) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER reject_pull AFTER UPDATE OF projection_window_from ON devices
      BEGIN INSERT INTO attempts VALUES(1); END`);
    expect((await pull()).status).toBe(500);
    expect(sql.prepare("SELECT projection_window_from FROM devices WHERE id=?").pluck().get(viewer.device)).toBeNull();
    expect(sql.prepare(`SELECT r.status, e.outcome FROM operation_runs r JOIN operation_events e USING(trace_id,span_id)
      WHERE r.operation='projection.pull' AND r.device=? AND e.phase='result'`).all(viewer.device))
      .toEqual([{ status: "failed", outcome: "failed" }]);
    sql.exec("DROP TRIGGER reject_pull");
    expect((await pull()).status).toBe(200);
    expect((await pull()).status).toBe(400);
  } finally { await hub.dispose(); }
});

test("a forced journal rollback must not leave a projection window outside the pull transaction", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view"), sql = hub.db.db;
    sql.exec(`CREATE TEMP TRIGGER cancel_log BEFORE INSERT ON operation_events
      WHEN new.operation='projection.pull' AND new.phase='intent' BEGIN SELECT RAISE(ROLLBACK,'interrupted'); END`);
    expect((await viewer.send("projection.pull", { cursor: 0 })).status).toBe(500);
    expect(sql.prepare("SELECT projection_window_from FROM devices WHERE id=?").pluck().get(viewer.device)).toBeNull();
    sql.exec("DROP TRIGGER cancel_log");
    expect((await viewer.send("projection.pull", { cursor: 0 })).status).toBe(200);
  } finally { await hub.dispose(); }
});

test("incompatible phones cannot consume an invitation or change records, and an upgrade resumes the same pairing", async () => {
  const hub = await runningHub();
  try {
    const invite = await hub.invite(), client = await DeviceClient.fromInvite(invite, hub.lan);
    const raw = async (op: string, body: object) => {
      const nonce = randomBytes(16).toString("base64url");
      const response = await client.post(await client.envelope({ op, body, nonce, ts: new Date().toISOString() }));
      return client.open<{ device_id?: string; error?: string }>(await response.json() as ResponseEnvelope, nonce);
    };
    const pair = await client.pairingBody(invite);
    expect(await raw("pair", pair)).toEqual(phoneVersion.oldPhone);
    const accepted = await raw(phoneVersion.pair, pair);
    expect(accepted.status).toBe(200);
    client.device = accepted.body.device_id!;
    const record = fixture({ device: client.device, source: "manual.note" });
    const records = { records: [record] };
    expect(await raw("ingest", records)).toEqual(phoneVersion.oldPhone);
    expect(hub.db.stored(record.id)).toBeNull();
    const state = async () => (await (await hub.settings()).json() as {devices: object[]}).devices;
    expect(await state()).toContainEqual(expect.objectContaining({ id: client.device, update_required: true }));
    expect((await raw(phoneVersion.sync, { cursor: 0 })).status).toBe(200);
    expect(await state()).not.toContainEqual(expect.objectContaining({ update_required: true }));
    expect((await raw(phoneVersion.ingest, records)).status).toBe(200);
    expect(hub.db.stored(record.id)?.id).toBe(record.id);
  } finally { await hub.dispose(); }
});

test("来源提示按已配对的 Mac 身份返回，本机 HTTP 可单独查自己的来源", async () => {
  const hub = await runningHub();
  try {
    const first = await hub.pair("admin"), second = await hub.pair("view");
    const now = hub.time();
    const foreground = (device: string) => fixture({ device, kind: "span", context: { app: "com.google.antigravity" },
      t_start: new Date(now - 80 * minute).toISOString(), t_end: new Date(now - 30 * minute).toISOString() });
    const session = fixture({ device: second.device!, source: "antigravity.session", source_ref: "sample-second",
      t_start: new Date(now - 55 * minute).toISOString() });
    expect(hub.db.ingest([foreground(first.device!), foreground(second.device!), session]).accepted).toBe(3);
    const warning = { source_health: { issues: [{ kind: "quiet_source", foreground_minutes: 50 }] } };
    const clear = { source_health: { issues: [] } };
    expect((await first.send("status.get", {})).body).toMatchObject(warning);
    expect((await second.send("status.get", {})).body).toMatchObject(clear);
    expect(await (await hub.admin("/v1/status?source_device=" + second.device)).json()).toMatchObject(clear);
    expect(await (await hub.admin("/v1/status")).json()).toMatchObject(warning);
  } finally { await hub.dispose(); }
});

test("settings.copy reads only the conversation model and ready Mac transcription for paired viewers and admins", async () => {
  const summaryKey = "synthetic-copy-summary-key", voiceKey = "synthetic-copy-transcription-key";
  const accounts: string[] = [];
  const hub = await runningHub(undefined, undefined, { mode: "mac", readTranscriptionKey: async account => {
    accounts.push(account);
    return Buffer.from(voiceKey).toString("hex");
  } });
  try {
    const summary = { provider: "openai-compatible", base_url: "https://model-copy.example/v1", model: "synthetic-minute", reasoning_effort: "low" };
    const other = { provider: "openai-compatible", model: "synthetic-other-tier" };
    await saveConfig(hub.dir, { minute: summary, hour: other, day: other });
    expect((await hub.admin("/v1/settings/keys/openai-compatible", "PUT", { key: summaryKey })).status).toBe(409);
    expect((await hub.admin("/v1/settings/models", "PUT", {
      tiers: { minute: summary, hour: other, day: other }, credentials: { minute: summaryKey },
    })).status).toBe(200);
    const file = join(hub.dir, "transcription-settings.json");
    writeFileSync(file, JSON.stringify({ mode: "cloud", preset: "dashscope", workspaceID: "synthetic-workspace", baseURL: "", model: "" }));
    const view = await hub.pair("view", "android"), admin = await hub.pair("admin"), collect = await hub.pair("collect");
    const local = await localClients(hub);
    const keys = await suite.kem.generateKeyPair();
    const agent_pk = Buffer.from(await suite.kem.serializePublicKey(keys.publicKey)).toString("base64url");
    const enrollment = await admin.send<{ device_id: string }>("agent.enroll", { agent_pk });
    expect(enrollment.status).toBe(200);
    const enrolledAgent = new DeviceClient(admin.hub, keys, hub.lan);
    enrolledAgent.device = enrollment.body.device_id;
    for (const client of [view, admin]) {
      expect(await client.send("settings.copy", {})).toEqual({ status: 200, body: {
        summary: { base_url: summary.base_url, model: summary.model, reasoning_effort: "low", key: summaryKey },
        transcription: { preset: "dashscope", workspace_id: "synthetic-workspace", base_url: "", model: "", key: voiceKey },
      } });
    }
    expect(accounts).toEqual(["transcription:dashscope", "transcription:dashscope"]);
    expect((await collect.send("settings.copy", {})).status).toBe(403);
    expect((await local.agent.send("settings.copy", {})).status).toBe(403);
    expect((await enrolledAgent.send("settings.copy", {})).status).toBe(403);
    expect((await local.admin.send("settings.copy", {})).status).toBe(403);
    expect((await fetch(hub.origin + "/v1/settings/copy")).status).toBe(401);
    expect((await hub.admin("/v1/settings/copy")).status).toBe(403);
    expect(accounts).toHaveLength(2);
    const events = hub.db.db.prepare("SELECT * FROM operation_events WHERE operation='settings.copy'").all();
    expect(events.filter(row => (row as { outcome: string }).outcome === "succeeded")).toHaveLength(2);
    for (const forbidden of [summaryKey, voiceKey, summary.base_url, summary.model, "dashscope", "synthetic-workspace", "reasoning_effort"]) {
      expect(JSON.stringify(events)).not.toContain(forbidden);
    }
    const audits = hub.db.db.prepare("SELECT * FROM security_audit WHERE action='settings.copy'").all() as { detail_code: string; ok: number }[];
    expect(audits.map(row => [row.detail_code, row.ok])).toEqual([["summary,transcription", 1], ["summary,transcription", 1]]);
    for (const forbidden of [summaryKey, voiceKey, summary.base_url, "synthetic-workspace"]) expect(JSON.stringify(audits)).not.toContain(forbidden);
    for (const provider of ["claude-cli", "codex-cli", "anthropic"]) {
      await saveConfig(hub.dir, { minute: { provider, model: "synthetic-other" }, hour: other, day: other });
      expect((await view.send("settings.copy", {})).body).toMatchObject({ summary: null });
    }
    for (const [mode, workspaceID] of [["local", "synthetic-workspace"], ["cloud", ""], ["cloud", "bad/workspace"]]) {
      writeFileSync(file, JSON.stringify({ mode, preset: "dashscope", workspaceID, baseURL: "", model: "" }));
      expect((await view.send("settings.copy", {})).body).toEqual({ summary: null, transcription: null });
    }
    expect(accounts).toHaveLength(5);
  } finally { await hub.dispose(); }
});

test("settings.copy never reads Mac transcription on a standalone server", async () => {
  let calls = 0;
  const hub = await runningHub(undefined, undefined, { mode: "server",
    readTranscriptionKey: async () => { calls++; return Buffer.from("synthetic-key").toString("hex"); } });
  try {
    const tier = { provider: "openai-compatible", model: "synthetic-server-model" };
    await saveConfig(hub.dir, { minute: tier, hour: tier, day: tier }, { mode: "server" });
    expect((await hub.admin("/v1/settings/keys/openai-compatible", "PUT", { key: "synthetic-server-key" })).status).toBe(200);
    writeFileSync(join(hub.dir, "transcription-settings.json"), JSON.stringify({
      mode: "cloud", preset: "siliconflow", workspaceID: "", baseURL: "", model: "",
    }));
    const view = await hub.pair("view", "android");
    expect(await view.send("settings.copy", {})).toEqual({ status: 200, body: {
      summary: { base_url: "https://api.openai.com/v1", model: tier.model, reasoning_effort: null, key: "synthetic-server-key" },
      transcription: null,
    } });
    expect(calls).toBe(0);
  } finally { await hub.dispose(); }
});

test("只有管理设备能查看和撤销转发聊天名归并", async () => {
  const hub = await runningHub();
  try {
    const target = "合成梨园窗口", chat = "合成导出小名";
    const messages = ["梨苗已经送到果园大门", "请把水桶放在东边的木架", "检查完木梯记得关上仓库门"];
    const at = (i: number) => `2026-12-10T10:0${i}:00+08:00`;
    const exported = weChatMessage({ chat, at: at(3), imported: true, body: "蓝色手套放在工具箱" });
    expect(hub.db.ingest(messages.map((body, i) => weChatMessage({ chat: target, at: at(i), body }))).accepted).toBe(3);
    expect(hub.db.ingest([...messages.map((body, i) => weChatMessage({ chat, at: at(i), body, imported: true })), exported]))
      .toEqual({ accepted: 1, duplicates: 3, rejected: [] });
    const viewer = await hub.pair("view"), admin = await hub.pair("admin");
    const id = exported.id;
    expect((await viewer.send("wechat.chat-link.get", { id })).status).toBe(403);
    expect((await viewer.send("wechat.chat-link.undo", { id, target })).status).toBe(403);
    expect(await admin.send("wechat.chat-link.get", { id })).toEqual({ status: 200, body: { link: { chat, target } } });
    expect(await admin.send("wechat.chat-link.undo", { id, target })).toEqual({ status: 200, body: { undone: true } });
    expect(await admin.send("wechat.chat-link.get", { id })).toEqual({ status: 200, body: { link: null } });
  } finally { await hub.dispose(); }
});

test("LAN 仅在邀请或设备存在时监听，hello 返回身份，本机管理接口保持隔离", async () => {
  const hub = await runningHub();
  try {
    expect(await (await hub.settings()).json()).toMatchObject({
      hub_id: null, lan: { open: false, port: hub.lanPort, addrs: [`192.0.2.2:${hub.lanPort}`] }, pairing: null, devices: [],
    });
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
    expect(hub.writes).toBe(0);

    const invite = await hub.invite();
    expect(hub.writes).toBe(1);
    expect(invite.name).toBe("测试中枢");
    expect(await (await hub.admin("/v1/settings/hub")).json()).toMatchObject({ lan: true });
    expect(await (await fetch(hub.lan + "/v1/device/hello")).json()).toEqual({ hub_id: invite.hub_id, v: 1 });
    for (const path of ["/", "/v1/settings/devices", "/v1/health", "/v1/agent/search", "/v1/device"]) {
      expect((await fetch(hub.lan + path)).status).toBe(404);
    }
    expect(await (await hub.admin("/v1/device/hello")).json()).toEqual({ hub_id: invite.hub_id, v: 1 });
    // 采集端靠这个 hub_id 登记 Bonjour，邀请用完或采集端重启后也要能拿到。
    expect(await (await hub.settings()).json()).toMatchObject({ hub_id: invite.hub_id, pairing: { expires_at: invite.expires_at } });
    expect((await hub.settings("/pairing", "DELETE")).status).toBe(200);
    expect(await (await hub.admin("/v1/settings/hub")).json()).toMatchObject({ lan: false });
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
  } finally { await hub.dispose(); }
});

test("本机录音端先问 hello 时建立中枢身份，之后一直是同一个", async () => {
  const hub = await runningHub();
  try {
    expect(await (await hub.settings()).json()).toMatchObject({ hub_id: null });
    const hello = await (await hub.admin("/v1/device/hello")).json() as { hub_id: string; v: number };
    expect(hello).toMatchObject({ hub_id: expect.stringMatching(/./), v: 1 });
    expect(hub.writes).toBe(1);
    expect(await (await hub.settings()).json()).toMatchObject({ hub_id: hello.hub_id });
    expect(await (await hub.admin("/v1/device/hello")).json()).toEqual(hello);
    expect(hub.writes).toBe(1);
    // A hello from the network finds no listener until something is paired.
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
  } finally { await hub.dispose(); }
});

test("device ingest accounts for sentence schema and ownership errors in single and batch receipts", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const root = fixture({ source: "android.audio", capture: { method: "asr" },
      device: other.device!, source_ref: ulid(), body: "我：折纸" });
    expect((await other.send("ingest", { records: [root] })).body).toMatchObject({ accepted: 1 });
    const edit = fixture({
      device: phone.device!, source: "manual.correction", capture: { method: "manual" }, corrects: root.id,
      body: "我：白纸", context: { extra: { conversation_line_correction: {
        expected_revision_id: root.id, line_index: 0, original_text: "折纸",
      } } },
    });
    const { title: _title, ...malformed } = edit;
    const wrongDevice = { ...edit, device: other.device };
    for (const [record, status] of [[malformed, 400], [edit, 403], [wrongDevice, 403]] as const) {
      expect(await phone.send("ingest", { records: [record] })).toMatchObject({
        status, body: { accepted: 0, rejected: [{ index: 0, status }] },
      });
    }
    const ordinary = { ...malformed, context: undefined };
    expect(await phone.send("ingest", { records: [ordinary] })).toMatchObject({ status: 200, body: { accepted: 0 } });
    expect(await phone.send("ingest", { records: [malformed, edit, ordinary] })).toMatchObject({
      status: 200, body: { accepted: 0, rejected: [{ status: 400 }, { status: 403 }, { index: 2 }] },
    });
  } finally { await hub.dispose(); }
});

test("phone collect and HTTP ingest keep the first copy of a WeChat import or window read", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("collect", "android");
    const imported = (body: string) => weChatMessage({ source: ANDROID_WECHAT_SOURCE, device: phone.device!, body });
    const sendPhone = (record: ReturnType<typeof weChatMessage>) => phone.send("ingest", { records: [record] });
    const sendHTTP = async (record: ReturnType<typeof weChatMessage>) => {
      const res = await hub.admin("/v1/ingest", "POST", { device: record.device, records: [record] });
      return { status: res.status, body: await res.json() };
    };
    const accepted = { status: 200, body: { accepted: 1, duplicates: 0, rejected: [] } };
    const duplicate = { status: 200, body: { accepted: 0, duplicates: 1, rejected: [] } };
    const phoneFirst = imported("纸模型，\n已经完成。");
    const desktopSecond = weChatMessage({ body: "纸模型已经完成" });
    const desktopFirst = weChatMessage({ source: WINDOWS_WECHAT_SOURCE, device: "win-demo", body: "种子已到" });
    const phoneSecond = imported("种子已到");
    expect(await sendPhone(phoneFirst)).toMatchObject(accepted);
    expect(await sendHTTP(desktopSecond)).toEqual(duplicate);
    expect(await sendHTTP(desktopFirst)).toEqual(accepted);
    expect(await sendPhone(phoneSecond)).toMatchObject(duplicate);
    expect(hub.db.stored(phoneFirst.id)?.body).toBe(phoneFirst.body);
    expect(hub.db.stored(desktopFirst.id)?.source).toBe(WINDOWS_WECHAT_SOURCE);
    expect(hub.db.stored(desktopSecond.id)).toBeFalsy();
    expect(hub.db.stored(phoneSecond.id)).toBeFalsy();

    const forbidden = weChatMessage({ device: phone.device! });
    expect(await sendPhone(forbidden)).toMatchObject({
      status: 200, body: { accepted: 0, duplicates: 0, rejected: [{ index: 0, errors: ["/source 不支持此设备来源"] }] },
    });
  } finally { await hub.dispose(); }
});

test("remote deletion counts each dependent sentence version and tells the recording phone to remove it", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), editor = await hub.pair("admin"), remover = await hub.pair("admin");
    const root = fixture({ source: "android.audio", device: phone.device!, capture: { method: "asr" },
      source_ref: ulid(), body: "我：白纸" });
    expect((await phone.send("ingest", { records: [root] })).body).toMatchObject({ accepted: 1 });
    const edit = (previous: string, original: string, replacement: string) => fixture({
      device: editor.device!, source: "manual.correction", capture: { method: "manual" }, corrects: root.id,
      body: "我：" + replacement, context: { extra: { conversation_line_correction: {
        expected_revision_id: previous, line_index: 0, original_text: original,
      } } },
    });
    const first = edit(root.id, "白纸", "彩纸"), second = edit(first.id, "彩纸", "色卡");
    for (const record of [first, second]) expect((await editor.send("records.create", record)).body).toMatchObject({ accepted: 1 });
    expect(await remover.send("delete", { ids: [first.id], expected_version_id: second.id })).toEqual({ status: 200, body: { deleted: 2 } });
    expect(hub.db.db.prepare("SELECT detail_code FROM security_audit WHERE action='remote.delete'").all())
      .toEqual([{ detail_code: "2" }]);
    const pull = await phone.send<{ changes: { kind: string; id: string }[] }>("sync", { cursor: 0 });
    expect(pull.body.changes.filter(change => change.kind === "delete").map(change => change.id).sort())
      .toEqual([first.id, second.id].sort());
    expect(hub.db.effective(root.id)?.id).toBe(root.id);
  } finally { await hub.dispose(); }
});

test("配对手机能从未整理往日的段打开原文，撤回后不再收到该段", async () => {
  const hub = await runningHub();
  try {
    const store = new DistillStore(hub.db);
    const start = localDayStartAt(hub.time(), -2) + 8 * 60 * minute;
    const date = localDateString(start);
    const activity = (key: string, offset: number, body: string) => fixture({
      source: "codex.session", source_ref: "nursery#" + key, kind: "span", title: "整理苗圃",
      t_start: toLocalIso(start + offset * minute), t_end: toLocalIso(start + (offset + 1) * minute), body: "[我] " + body,
    });
    const open = activity("open", 0, "春季花种的分类清单已经核对。");
    const hidden = { ...activity("private", 20, "私密方案不公开。"), sensitivity: "private" as const };
    const excluded = activity("excluded", 40, "这份示例选择退出整理。");
    const deleted = activity("deleted", 60, "这份示例已删除。");
    const corrected = activity("corrected", 80, "这一段改成私密。");
    const detached = activity("detached", 100, "这场讨论不属于原事项。");
    const privateVersion = fixture({
      source: "manual.correction", corrects: corrected.id, sensitivity: "private", body: "私密修正正文。",
      t_start: toLocalIso(start + 81 * minute),
    });
    expect(hub.db.ingest([open, hidden, excluded, deleted, corrected, privateVersion, detached]).accepted).toBe(7);
    projectionWithdrawal(hub.db.db, () => markDistillExclusions(store, new Set([excluded.id]), hub.time()));
    expect(hub.db.deleteMany([deleted.id])).toBe(1);
    store.upsertThread({ id: "planting", title: "春季播种", status: "active" });
    store.createFrame({ id: "planting-frame", key: "nursery:planting", record_ids: [detached.id],
      t_start_ms: Date.parse(detached.t_start), t_end_ms: Date.parse(detached.t_end!), chars: detached.body.length,
      private: 0, status: "new" });
    store.assign("planting-frame", "planting", "user", 1);
    const phone = await hub.pair("view", "android");
    const collector = await hub.pair("collect");
    const pull = (cursor: number, epoch?: number) => phone.send<ProjectionPage>("projection.pull", { cursor, epoch, window_days: 30 });
    const page = await pull(0);
    expect(page.status).toBe(200);
    expect(await collector.send("projection.pull", { cursor: 0 })).toMatchObject({ status: 403 });
    const day = page.body.changes.find(change => change.kind === "day" && change.id === date);
    expect(day).toMatchObject({ op: "upsert", data: { detail: null, drafts: [
      { id: open.id, late: true, record_ids: [open.id], devices: ["mac"] },
      { late: true, record_ids: [detached.id], thread_id: "planting" },
    ] } });
    const drafts = (day?.data as { drafts: DraftItem[] }).drafts;
    for (const record of [hidden, excluded, deleted, corrected, privateVersion]) {
      expect(JSON.stringify(day?.data)).not.toContain(record.id);
      expect(JSON.stringify(day?.data)).not.toContain(record.body);
    }
    expect(await phone.send("records.get", { ids: drafts[0]!.record_ids, include_corrections: true }))
      .toMatchObject({ status: 200, body: { records: [{ id: open.id, body: open.body }] } });

    // "Doesn't belong here" only moves the record off that thread; the timeline keeps it, as on the Mac.
    expect(store.detachRecord(detached.id)).toMatchObject({ frames: 1 });
    const detachedPage = await pull(page.body.cursor, page.body.epoch);
    const revisedDay = detachedPage.body.changes.find(change => change.kind === "day" && change.id === date);
    const revisedDrafts = (revisedDay?.data as { drafts: DraftItem[] }).drafts;
    expect(revisedDrafts.map(item => item.record_ids)).toEqual([[open.id], [detached.id]]);
    expect(revisedDrafts[1]?.thread_id).not.toBe("planting");
    expect(await phone.send("records.get", { ids: [detached.id] }))
      .toMatchObject({ status: 200, body: { records: [{ id: detached.id, body: detached.body }] } });

    const admin = await hub.pair("admin");
    expect(await admin.send("segment.exclude", { date, id: drafts[0]!.id, t_start: drafts[0]!.t_start, record_ids: drafts[0]!.record_ids }))
      .toMatchObject({ status: 200, body: { excluded: 1 } });
    const after = await pull(detachedPage.body.cursor, detachedPage.body.epoch);
    const remaining = after.body.changes.find(change => change.kind === "day" && change.id === date);
    expect((remaining?.data as { drafts: DraftItem[] }).drafts.map(item => item.record_ids)).toEqual([[detached.id]]);
    expect(after.body.changes).toContainEqual(expect.objectContaining({ id: open.id, kind: "record_gone", op: "delete" }));
  } finally { await hub.dispose(); }
});

test("desktop project evidence stays live across summary catch-up, private corrections and deletions", async () => {
  const hub = await runningHub();
  try {
    const store = new DistillStore(hub.db);
    const project = { id: "seed-library", name: "Seed Library", confirmed: 1, keys: { repos: [], hosts: [], chats: [] },
      brief: "The seed swap opens Friday.", last_ms: hub.time() };
    store.upsertProject(project);
    const thread = { id: "swap-timing", project_id: project.id, status: "active" as const, domain: "work" as const,
      title: "Seed swap", brief: project.brief, last_ms: hub.time(), needs_regen: 0 };
    store.upsertThread(thread);

    function assign(body: string) {
      const record = fixture({ source: "manual.note", body, t_start: new Date(hub.time()).toISOString() });
      expect(hub.db.ingest([record]).accepted).toBe(1);
      const frame = ulid();
      store.createFrame({ id: frame, key: "fixture:swap", record_ids: [record.id], t_start_ms: hub.time(),
        t_end_ms: hub.time(), chars: body.length, private: 0, status: "new" });
      store.assign(frame, thread.id, "user", 1);
      return { record, frame };
    }

    const old = assign(project.brief);
    // Existing databases may have a detailed digest checkpoint with no brief_frames field.
    store.setState(`digest:${thread.id}`, { frames: [old.frame] });
    hub.advance(minute);
    const meeting = assign("Meeting decision: move the seed swap to Monday.");
    const path = `/v1/projects/${project.id}/pending-evidence`;
    const payload = { project_id: project.id, record_id: meeting.record.id };
    const viewer = await hub.pair("view", "mac");
    const admin = await hub.pair("admin", "windows");
    const collector = await hub.pair("collect");
    const expected = { records: [expect.objectContaining({ id: meeting.record.id, source: "manual.note", t_start: expect.any(String) })] };
    expect((await (await hub.admin(`/v1/projects/${project.id}/context`)).json()).threads[0].brief).toBe(project.brief);
    const listed = await hub.admin(path);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    const refs = await listed.json();
    expect(refs).toEqual(expected);
    expect(Object.keys(refs.records[0]).sort()).toEqual(["id", "source", "t_start"]);
    expect((await (await hub.admin(`${path}/${meeting.record.id}`)).json()).body).toBe(meeting.record.body);
    expect((await fetch(hub.origin + path, { headers: { authorization: `Bearer ${hub.config.agentToken}` } })).status).toBe(403);
    expect((await collector.send("project.evidence", payload)).status).toBe(403);
    expect((await collector.send("project.evidence.get", payload)).status).toBe(403);
    expect((await viewer.send("project.evidence", { project_id: "unknown-project" })).body).toEqual({ records: [] });
    for (const client of [viewer, admin]) {
      expect((await client.send("project.evidence", { project_id: project.id })).body).toEqual(refs);
      expect((await client.send("project.evidence.get", payload)).body).toMatchObject({ records: [{ body: meeting.record.body }] });
    }
    const snapshot = (await viewer.send("projection.pull", { cursor: 0 })).body as { changes: { kind: string; data?: object }[] };
    const cached = snapshot.changes.find(change => change.kind === "project_context")?.data;
    expect(cached).toBeDefined();
    expect(JSON.stringify(cached)).not.toContain(meeting.record.id);

    store.setState(`digest:${thread.id}`, { frames: [old.frame, meeting.frame], brief_frames: [old.frame] });
    expect((await admin.send("project.evidence", payload)).body).toEqual(refs);
    store.upsertThread({ ...thread, brief: "The seed swap opens Monday." });
    store.setState(`digest:${thread.id}`, { frames: [old.frame, meeting.frame], brief_frames: [old.frame, meeting.frame] });
    expect(await (await hub.admin(path)).json()).toEqual({ records: [] });
    expect((await viewer.send("project.evidence.get", payload)).status).toBe(404);
    expect((await (await hub.admin(`/v1/projects/${project.id}/context`)).json()).threads[0].brief).toBe("The seed swap opens Monday.");

    hub.advance(minute);
    const later = assign("The replacement room has been booked.");
    const laterPayload = { project_id: project.id, record_id: later.record.id };
    expect((await viewer.send("project.evidence.get", laterPayload)).status).toBe(200);
    const correction = fixture({ source: "manual.correction", corrects: later.record.id, sensitivity: "private",
      t_start: new Date(hub.time() + minute).toISOString(), body: "A private room code." });
    expect((await hub.admin("/v1/records", "POST", correction)).status).toBe(200);
    expect(hub.db.effective(later.record.id)?.sensitivity).toBe("private");
    expect(JSON.stringify(await (await hub.admin(path)).json())).not.toContain(later.record.id);
    expect((await hub.admin(`${path}/${later.record.id}`)).status).toBe(404);
    for (const client of [viewer, admin]) {
      expect(JSON.stringify((await client.send("project.evidence", { project_id: project.id })).body)).not.toContain(later.record.id);
      expect((await client.send("project.evidence.get", laterPayload)).status).toBe(404);
    }
    const publishedRevision = fixture({ source: "manual.correction", corrects: later.record.id, sensitivity: "normal",
      t_start: new Date(hub.time() + 2 * minute).toISOString(), body: "The room number can be shared." });
    expect((await (await hub.admin("/v1/records", "POST", publishedRevision)).json()).accepted).toBe(1);
    const httpRecord = await (await hub.admin(`${path}/${later.record.id}`)).json();
    expect(httpRecord.corrections.map((item: { id: string }) => item.id)).toEqual([publishedRevision.id]);
    const deviceRecord = await viewer.send("project.evidence.get", laterPayload);
    expect(deviceRecord.status).toBe(200);
    expect(JSON.stringify(deviceRecord.body)).toContain(publishedRevision.body);
    expect(JSON.stringify(deviceRecord.body)).not.toContain(correction.id);

    const removed = assign("The poster needs a new print.");
    const removedPath = `${path}/${removed.record.id}`;
    expect((await hub.admin(removedPath)).status).toBe(200);
    expect((await hub.admin(`/v1/records/${removed.record.id}`, "DELETE")).status).toBe(200);
    expect((await hub.admin(removedPath)).status).toBe(404);
    expect(JSON.stringify(await (await hub.admin(path)).json())).not.toContain(removed.record.id);
  } finally { await hub.dispose(); }
});

test("desktop decision history uses only the live direct predecessor over HTTP and paired reads", async () => {
  const hub = await runningHub();
  try {
    const store = new DistillStore(hub.db);
    const project = { id: "garden", name: "Community garden", keys: { repos: [], hosts: [], chats: [] } };
    store.upsertProject(project);
    store.upsertProject({ ...project, id: "other", name: "Other project" });
    for (const id of ["sunday", "monday", "thursday", "independent"]) {
      store.upsertThread({ id, title: "苗圃试点", project_id: project.id, domain: "work", status: "active", needs_regen: 0 });
    }
    function record(thread: string, body: string, time: string, sourceRef?: string) {
      const row = fixture({ source: sourceRef ? "codex.session" : "manual.note",
        ...(sourceRef ? { source_ref: sourceRef, kind: "span" } : {}), body, t_start: time, t_end: time });
      expect(hub.db.ingest([row]).rejected).toEqual([]);
      store.createFrame({ id: row.id, key: "decision-fixture", record_ids: [row.id], t_start_ms: Date.parse(time),
        t_end_ms: Date.parse(time), chars: body.length, private: 0, status: "new" });
      store.assign(row.id, thread, "user", 1);
      return row;
    }
    function fact(thread: string, text: string, evidence: { id: string; t_start: string }[],
      { kind = "decision", reason }: { kind?: Fact["kind"]; reason?: string } = {}) {
      const id = ulid(), at = evidence.at(-1)?.t_start ?? "2026-11-26T18:00:00Z";
      store.writeFact({ id, thread_id: thread, project_id: project.id, text, kind, evidence: evidence.map(row => row.id),
        reason, valid_at: at, created_at: at, origin: "llm" });
      return id;
    }
    // Keep the decision history outside the recent draft window so the snapshot tests
    // on-demand decision evidence independently of the timeline's own public excerpts.
    const at = (day: number, hour: number, minutes = 0) =>
      new Date(localDayStartAt(hub.time(), day - 42) + (hour * 60 + minutes) * minute).toISOString();
    const sunday = record("sunday", "苗圃 v1 先选五家。", at(0, 9));
    const proposal = "建议苗圃 v1 先选十家。";
    const confirmation = "可以，按你说的来。";
    const firstBatch = `garden#${at(1, 12, 59)}`;
    const priorPart = record("monday", `[AI] ${proposal}`, at(1, 12, 59), firstBatch);
    const monday = record("monday", `[我] ${confirmation}`, at(1, 13), firstBatch + "#2");
    const question = record("thursday", "苗圃 v1 到底要选几家？", at(3, 12));
    const thursday = record("thursday", "苗圃 v1 改为三家，因为本周人手有限。", at(4, 14));
    const otherVersion = record("independent", "苗圃 v2 保留十家。", at(4, 12));
    const earliest = fact("sunday", "五家", [sunday]);
    const previous = fact("monday", "十家", [priorPart, monday]);
    const open = fact("thursday", question.body, [question], { kind: "open" });
    const current = fact("thursday", "三家", [thursday], { reason: "本周人手有限" });
    const independent = fact("independent", "十家", [otherVersion]);
    store.invalidateFact(earliest, previous, "llm", monday.t_start);
    const reconcile = projectDecisions(store, project.id);
    const ref = (prefix: string, id: string) => Object.entries(reconcile.refs).find(([key, value]) => key.startsWith(prefix) && value === id)![0];
    reconcile.apply([
      { old_fact_id: ref("d", independent), new_fact_id: ref("d", current), scope: { object: "苗圃", version: "v1" },
        old: { record_id: ref("q", otherVersion.id), quote: otherVersion.body }, newer: { record_id: ref("q", thursday.id), quote: thursday.body } },
      { old_fact_id: ref("d", previous), new_fact_id: ref("d", current), scope: { object: "苗圃", version: "v1" },
        old: { record_id: ref("q", monday.id), quote: confirmation }, newer: { record_id: ref("q", thursday.id), quote: thursday.body } },
      { old_fact_id: ref("d", open), new_fact_id: ref("d", current), scope: { object: "苗圃", version: "v1" },
        old: { record_id: ref("q", question.id), quote: question.body }, newer: { record_id: ref("q", thursday.id), quote: thursday.body } },
    ]);
    expect(store.fact(previous)?.superseded_by).toBe(current);
    expect(store.decisionCitations(open, current)?.previous).toBeTruthy();
    expect(store.fact(independent)?.superseded_by).toBeNull();
    const listPath = "/v1/threads/thursday/decision-history", itemPath = `${listPath}/${current}`;
    const request = { thread_id: "thursday", fact_id: current };
    const viewer = await hub.pair("view", "mac");
    const admin = await hub.pair("admin", "windows");
    const collector = await hub.pair("collect");
    const { agent } = await localClients(hub);
    const expected = { history: {
      previous: { text: "十家", at: new Date(monday.t_start).toISOString(), evidence: [
        { kind: "proposal", text: proposal }, { kind: "confirmation", text: confirmation },
      ] },
      current: { at: new Date(thursday.t_start).toISOString(), evidence: [{ kind: "quote", text: thursday.body }] },
      reason: "本周人手有限",
    } };
    const http = await hub.admin(itemPath);
    expect(http.headers.get("cache-control")).toBe("no-store");
    expect(await http.json()).toEqual(expected);
    expect(await (await hub.admin(listPath)).json()).toEqual({ fact_ids: [current] });
    expect(await (await hub.admin("/v1/threads/independent/decision-history")).json()).toEqual({ fact_ids: [] });
    expect(await (await hub.admin("/v1/threads/monday/decision-history")).json()).toEqual({ fact_ids: [] });
    for (const client of [viewer, admin]) {
      expect(await client.send("decision.history", request)).toEqual({ status: 200, body: { fact_ids: [current] } });
      expect(await client.send("decision.history.get", request)).toEqual({ status: 200, body: expected });
      expect((await client.send("decision.history.get", { ...request, thread_id: "independent" })).status).toBe(404);
    }
    for (const client of [collector, agent]) {
      expect((await client.send("decision.history", request)).status).toBe(403);
      expect((await client.send("decision.history.get", request)).status).toBe(403);
    }
    expect((await fetch(hub.origin + itemPath, { headers: { authorization: `Bearer ${hub.config.agentToken}` } })).status).toBe(403);
    expect((await admin.send("decision.history.get", { ...request, include_private: true })).status).toBe(400);
    const snapshot = (await viewer.send("projection.pull", { cursor: 0 })).body;
    expect(JSON.stringify(snapshot)).not.toContain(confirmation);

    store.upsertThread({ ...store.thread("thursday")!, detail: { progress: "已更新的摘要" }, brief: "摘要已更新" });
    expect((await viewer.send("decision.history.get", request)).body).toEqual(expected);
    store.moveThreadFacts("monday", "monday", "other");
    expect((await viewer.send("decision.history.get", request)).status).toBe(404);
    store.moveThreadFacts("monday", "monday", project.id);
    expect((await viewer.send("decision.history.get", request)).status).toBe(200);

    const expired = await hub.invite("view");
    const expiredClient = await DeviceClient.fromInvite(expired, hub.lan);
    hub.advance(10 * minute);
    expect((await expiredClient.pair(expired, "mac")).status).toBe(403);
    const replacement = await hub.pair("view", "mac");
    expect((await hub.settings("/" + viewer.device, "DELETE")).status).toBe(200);
    await expect(viewer.send("decision.history.get", request)).rejects.toThrow();
    expect((await replacement.send("decision.history.get", request)).body).toEqual(expected);
    expect((await hub.settings("/" + replacement.device + "/role", "PUT", { role: "collect" })).status).toBe(200);
    expect((await replacement.send("decision.history.get", request)).status).toBe(403);

    expect((await hub.admin(`/v1/records/${monday.id}`, "DELETE")).status).toBe(200);
    expect((await hub.admin(itemPath)).status).toBe(404);
    expect((await admin.send("decision.history.get", request)).status).toBe(404);
    expect(await (await hub.admin(listPath)).json()).toEqual({ fact_ids: [] });
    expect(store.decisionCitations(previous, current)).toBeNull();
  } finally { await hub.dispose(); }
});

test("a legacy decision reads scoped originals only while both sides and every correction ancestor are public", async () => {
  const hub = await runningHub();
  try {
    const store = new DistillStore(hub.db), project_id = "orchard";
    store.upsertProject({ id: project_id, name: "Orchard", keys: { repos: [], hosts: [], chats: [] } });
    for (const id of ["before", "current"]) {
      store.upsertThread({ id, title: "Fruit order", project_id, domain: "work", status: "active", needs_regen: 0 });
    }
    const time = (day: number) => `2026-11-${day}T10:00:00Z`;
    const prefix = "🍐".repeat(2000);
    const old = fixture({ source: "manual.note", t_start: time(23), body: prefix + "Order ten crates." });
    const now = fixture({ source: "manual.note", t_start: time(26), body: "Order three crates." });
    const next = fixture({ source: "manual.note", t_start: time(25), body: "Check how many crates to order." });
    const privateRoot = fixture({ source: "manual.note", t_start: time(20), sensitivity: "private" });
    const publicChild = fixture({ source: "manual.correction", corrects: privateRoot.id, t_start: time(21) });
    const publicRoot = fixture({ source: "manual.note", t_start: time(19) });
    const privateMiddle = fixture({ source: "manual.correction", corrects: publicRoot.id, t_start: time(21), sensitivity: "private" });
    const publicLeaf = fixture({ source: "manual.correction", corrects: privateMiddle.id, t_start: time(22) });
    expect(hub.db.ingest([old, now, next, privateRoot, publicChild, publicRoot, privateMiddle, publicLeaf]).accepted).toBe(8);
    function fact(thread_id: string, valid_at: string, evidence: string[], text: string, kind: Fact["kind"] = "decision") {
      const id = ulid();
      store.writeFact({ id, thread_id, project_id, kind, origin: "llm", valid_at, created_at: valid_at,
        text, reason: "Model guessed a reason", evidence });
      return id;
    }
    const latest = fact("current", now.t_start, [now.id], "Three crates");
    const task = fact("before", next.t_start, [next.id], next.body, "next");
    store.invalidateFact(task, latest, "llm", now.t_start);
    expect(await (await hub.admin("/v1/threads/current/decision-history")).json()).toEqual({ fact_ids: [] });
    for (const evidence of [[], [publicChild.id], [publicLeaf.id]]) {
      const unsupported = fact("before", time(22), evidence.length ? evidence : [old.id], "Hidden previous decision");
      if (!evidence.length) hub.db.db.prepare("UPDATE facts SET evidence='[]' WHERE id=?").run(unsupported);
      store.invalidateFact(unsupported, latest, "llm", now.t_start);
      const response = await hub.admin(`/v1/threads/current/decision-history/${latest}`);
      expect(response.status).toBe(404);
    }
    const previous = fact("before", old.t_start, [old.id], "Ten crates");
    store.invalidateFact(previous, latest, "llm", now.t_start);
    const base = "/v1/threads/current/decision-history", path = `${base}/${latest}`;
    const viewer = await hub.pair("view", "windows");
    const request = { thread_id: "current", fact_id: latest };
    expect(await (await hub.admin(base)).json()).toEqual({ fact_ids: [latest] });
    const expected = { history: {
      previous: { text: "Ten crates", at: old.t_start, evidence: [{ id: old.id, kind: "record", text: prefix, next_offset: 2000 }] },
      current: { at: now.t_start, evidence: [{ id: now.id, kind: "record", text: now.body, next_offset: null }] },
    } };
    expect(await (await hub.admin(path)).json()).toEqual(expected);
    expect((await viewer.send("decision.history.get", request)).body).toEqual(expected);
    const original = { ...request, record_id: old.id, offset: 2000 };
    expect(await (await hub.admin(`${path}?record_id=${old.id}&offset=2000`)).json()).toEqual({
      record: { id: old.id, text: "Order ten crates.", next_offset: null },
    });
    expect((await viewer.send("decision.history.get", original)).body).toEqual({
      record: { id: old.id, text: "Order ten crates.", next_offset: null },
    });
    expect((await viewer.send("decision.history.get", { ...original, record_id: publicRoot.id })).status).toBe(404);
    const correction = fixture({ source: "manual.correction", corrects: old.id, t_start: time(27), sensitivity: "private" });
    expect((await (await hub.admin("/v1/records", "POST", correction)).json()).accepted).toBe(1);
    expect(await (await hub.admin(base)).json()).toEqual({ fact_ids: [] });
    expect((await hub.admin(path)).status).toBe(404);
    expect((await viewer.send("decision.history.get", original)).status).toBe(404);
  } finally { await hub.dispose(); }
});

test("最后一个邀请过期后关闭监听，过期、替换、作废和已用邀请码均被拒", async () => {
  const hub = await runningHub();
  try {
    await hub.invite();
    hub.advance(10 * minute);
    expect(await (await hub.settings()).json()).toMatchObject({ pairing: null, lan: { open: false } });
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
    hub.advance(-10 * minute);

    await hub.pair();
    const expired = await hub.invite(), expiredClient = await DeviceClient.fromInvite(expired, hub.lan);
    hub.advance(10 * minute);
    expect(await (await hub.settings()).json()).toMatchObject({ pairing: null });
    const exp = await expiredClient.send("pair", await expiredClient.pairingBody(expired), { ts: expired.expires_at });
    expect(exp.status).toBe(403);

    const replaced = await hub.invite(), revoked = await hub.invite();
    const client = await DeviceClient.fromInvite(revoked, hub.lan);
    expect((await client.send("pair", await client.pairingBody(replaced), { ts: expired.expires_at })).status).toBe(403);
    await hub.settings("/pairing", "DELETE");
    expect((await client.send("pair", await client.pairingBody(revoked), { ts: expired.expires_at })).status).toBe(403);

    const single = await hub.invite();
    const other = await DeviceClient.fromInvite(single, hub.lan);
    const results = await Promise.all([
      client.send("pair", await client.pairingBody(single), { ts: expired.expires_at }),
      other.send("pair", await other.pairingBody(single), { ts: expired.expires_at }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    expect(await (await hub.settings()).json()).toMatchObject({ pairing: null });
    expect(hub.writes).toBe(1);
  } finally { await hub.dispose(); }
});

test("配对回执丢失后跨重启重放同一请求，仅原请求者可取回原设备和实际角色", async () => {
  const hub = await runningHub(undefined, { local: 48613, lan: 48612 });
  try {
    const invite = await hub.invite("admin");
    const client = await DeviceClient.fromInvite(invite, hub.lan);
    const body = { ...await client.pairingBody(invite), name: "合成 Mac", platform: "mac" };
    const nonce = randomBytes(16).toString("base64url");
    const first = await client.send("pair", body, { nonce });
    expect(first).toEqual({ status: 200, body: {
      device_id: expect.stringMatching(/^mac-/), hub_id: invite.hub_id, hub_name: invite.name, name: "合成 Mac", role: "admin",
    } });
    await hub.restart();
    expect(await client.send("pair", body, { nonce })).toEqual(first);
    expect(await client.send("pair", body)).toEqual(first);
    expect((await client.send("pair", { ...body, name: "不同的请求" })).status).toBe(403);
    const other = await DeviceClient.fromInvite(invite, hub.lan);
    expect((await other.pair(invite, "mac")).status).toBe(403);
    expect(hub.db.db.prepare("SELECT id FROM devices").all()).toEqual([{ id: first.body.device_id }]);
    expect(hub.db.db.prepare("SELECT id FROM issued_device_ids").all()).toEqual([{ id: first.body.device_id }]);
    hub.advance(5 * minute);
    expect((await client.send("pair", body, { ts: new Date(hub.time()).toISOString() })).status).toBe(403);
  } finally { await hub.dispose(); }
});

test("直连翻页只提交一次在线时间和防重放凭据，其他读者不会看到半次请求", async () => {
  const hub = await runningHub();
  const observer = openExistingHistory(hub.file, hub.config.dbKey, true);
  try {
    const viewer = await hub.pair("view", "android");
    const seen = () => observer.prepare<[string], { last_seen: string }>(
      "SELECT last_seen FROM devices WHERE id=?",
    ).get(viewer.device!)!.last_seen;
    const previous = seen(), during: string[] = [];
    hub.db.db.function("observe_presence", () => { during.push(seen()); return 1; });
    hub.db.db.exec(`CREATE TEMP TRIGGER observe_page BEFORE INSERT ON device_nonces
      BEGIN SELECT observe_presence(); END`);
    hub.advance(5000);
    const nonce = randomBytes(16).toString("base64url");
    expect((await viewer.send("records.list", { limit: 1 }, { nonce })).status).toBe(200);
    expect(seen()).toBe(new Date(hub.time()).toISOString());
    expect(during).toEqual([previous]);
    expect((await viewer.send("records.list", { limit: 1 }, { nonce })).status).toBe(400);
  } finally {
    observer.close();
    await hub.dispose();
  }
});

// 2026-12-17：单段删除上线后 Mac 每天多问一两万次，每次写两回盘。
test("询问待删片段只提交一次在线时间和防重放凭据，已移除的设备仍被拒绝", async () => {
  const hub = await runningHub();
  const observer = openExistingHistory(hub.file, hub.config.dbKey, true);
  try {
    const mac = await hub.pair("admin", "mac");
    const pull = { v: 1, capability: "audio_cut_v1", role: "recorder", after: 0 };
    const seen = () => observer.prepare<[string], { last_seen: string }>(
      "SELECT last_seen FROM devices WHERE id=?",
    ).get(mac.device!)!.last_seen;
    const previous = seen(), during: string[] = [];
    hub.db.db.function("observe_presence", () => { during.push(seen()); return 1; });
    hub.db.db.exec(`CREATE TEMP TRIGGER observe_cut_pull BEFORE INSERT ON device_nonces
      BEGIN SELECT observe_presence(); END`);
    hub.advance(5000);
    const nonce = randomBytes(16).toString("base64url");
    expect(await mac.send("audio.cut.pull", pull, { nonce })).toMatchObject({ status: 200, body: { head: 0, entry: null } });
    expect(seen()).toBe(new Date(hub.time()).toISOString());
    expect(during).toEqual([previous]);
    expect((await mac.send("audio.cut.pull", pull, { nonce })).status).toBe(400);

    const late = randomBytes(16).toString("base64url");
    const envelope = await mac.envelope({ op: "audio.cut.pull", body: pull, nonce: late, ts: new Date().toISOString() });
    const seal = suite.createSenderContext.bind(suite);
    const change = spyOn(suite, "createSenderContext").mockImplementationOnce(async params => {
      const response = await seal(params);
      hub.db.db.prepare("UPDATE devices SET public_key=? WHERE id=?").run(randomBytes(32), mac.device);
      return response;
    });
    try {
      expect((await mac.post(envelope)).status).toBe(401);
      expect(hub.db.db.prepare("SELECT 1 FROM device_nonces WHERE nonce=?").get(late)).toBeUndefined();
    } finally { change.mockRestore(); }
  } finally {
    observer.close();
    await hub.dispose();
  }
});

test("直连原文解密后设备凭据已被换掉，不返回内容也不占用旧请求的 nonce", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view", "android");
    const nonce = randomBytes(16).toString("base64url");
    const envelope = await viewer.envelope({ op: "phone/1/records.list", body: {}, nonce, ts: new Date().toISOString() });
    const seal = suite.createSenderContext.bind(suite);
    const change = spyOn(suite, "createSenderContext").mockImplementationOnce(async params => {
      const response = await seal(params);
      hub.db.db.prepare("UPDATE devices SET public_key=? WHERE id=?").run(randomBytes(32), viewer.device);
      return response;
    });
    try {
      const reply = await viewer.post(envelope);
      expect(reply.status).toBe(401);
      expect(await reply.json()).toEqual({ error: "设备未配对或已移除" });
      expect(hub.db.db.prepare("SELECT 1 FROM device_nonces WHERE nonce=?").get(nonce)).toBeUndefined();
    } finally { change.mockRestore(); }
  } finally { await hub.dispose(); }
});

test("拒绝篡改、错误的发送方密钥、过期时间和同一 nonce，信封限长返回 JSON", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const nonce = randomBytes(16).toString("base64url");
    const input = { op: "sync", body: { cursor: 0 }, ts: new Date().toISOString(), nonce };
    const envelope = await phone.envelope(input);
    const ct = Buffer.from(envelope.ct, "base64url");
    ct[0] ^= 1;
    const impostor = new DeviceClient(phone.hub, other.keys);
    impostor.device = phone.device;
    for (const invalid of [
      { ...envelope, ct: ct.toString("base64url") },
      { ...envelope, device: other.device },
      await impostor.envelope(input),
    ]) {
      const reply = await phone.post(invalid);
      expect(reply.status).toBe(401);
      expect(await reply.json()).toEqual({ error: "设备未配对或已移除" });
    }
    expect((await phone.post({ ...envelope, enc: "x" })).status).toBe(400);
    expect((await phone.send("sync", { cursor: 0 }, { ts: new Date(Date.now() - 11 * minute).toISOString() })).status).toBe(400);
    expect((await phone.send("sync", { cursor: 0 }, { ts: "2026-11-19" })).status).toBe(400);
    expect((await phone.send("sync", { cursor: 0 }, { nonce })).status).toBe(200);
    expect((await phone.send("sync", { cursor: 0 }, { nonce })).status).toBe(400);

    const size = 8 * 1024 * 1024;
    for (const body of [
      " ".repeat(size + 10),
      new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(size));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      } }),
    ]) {
      const response = await fetch(hub.lan + "/v1/device", { method: "POST", headers: { "Content-Type": "application/json" }, body });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "信封超过 8 MiB" });
    }
  } finally { await hub.dispose(); }
});

test("配对、上传逐条核对来源和归属，中枢删改、同步并确认，移除后拒绝且保留记录", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const mac = fixture(), original = fixture({ device: phone.device!, source: "android.notifications" });
    const otherRecord = fixture({ device: other.device!, source: "android.usage" });
    const removed = fixture({ device: phone.device!, source: "manual.note", source_ref: "phone:note" });
    const correction = fixture({ source: "manual.correction", corrects: original.id });
    hub.db.ingest([mac, otherRecord]);

    const receipt = await phone.send("ingest", { device: other.device, records: [
      original, removed, otherRecord, fixture({ device: phone.device!, source: "mac.screen" }),
      fixture({ device: phone.device!, source: "manual.correction", corrects: mac.id }),
    ] });
    expect(receipt).toMatchObject({ status: 200, body: { accepted: 2, duplicates: 0, rejected: [
      { index: 2 }, { index: 3 }, { index: 4 },
    ] } });
    expect(await phone.send("delete", { device: other.device, ids: [mac.id, otherRecord.id] })).toEqual({ status: 200, body: { deleted: 0 } });
    expect(hub.db.get(mac.id)).not.toBeNull();
    expect(hub.db.get(otherRecord.id)).not.toBeNull();

    expect(hub.db.ingest([correction]).accepted).toBe(1);
    expect((await hub.admin(`/v1/records/${removed.id}`, "DELETE")).status).toBe(200);
    const sync = await phone.send<{ changes: { record?: unknown }[]; cursor: number }>("sync", { cursor: 0 });
    expect(sync).toMatchObject({ status: 200, body: { more: false, changes: [
      { kind: "correction", record: { id: correction.id, kind: "event", corrects: original.id } },
      { kind: "delete", id: removed.id, source: "manual.note", source_ref: "phone:note" },
    ] } });
    expect(validateRecord(sync.body.changes[0]!.record).ok).toBe(true);
    expect(await other.send("sync", { cursor: 0 })).toMatchObject({ body: { changes: [], cursor: 0 } });
    expect(await phone.send("sync.ack", { cursor: sync.body.cursor })).toEqual({ status: 200, body: { ok: true } });
    for (const language of ["zh", "en"]) {
      expect((await hub.admin("/v1/settings/general", "PUT", { language })).status).toBe(200);
      expect(await phone.send("sync", { cursor: 0 })).toMatchObject({ status: 200, body: { changes: [], cursor: 0, more: false, language } });
    }

    const status = await (await hub.admin("/v1/status")).json() as { devices: Record<string, unknown>[] };
    expect(status.devices.find(x => x.id === phone.device)).toMatchObject({
      name: "测试手机", last_seen: expect.any(String), records: 1, pending_changes: 0,
    });
    expect(status.devices.every(device => !("public_key" in device))).toBe(true);

    hub.db.delete(correction.id);
    expect(await phone.send("sync", { cursor: 0 })).toMatchObject({ body: { changes: [{ kind: "delete", id: correction.id }] } });
    expect((await hub.settings("/" + phone.device, "DELETE")).status).toBe(200);
    const wire = await phone.envelope({ op: "sync", body: { cursor: 0 }, ts: new Date().toISOString(), nonce: randomBytes(16).toString("base64url") });
    expect((await phone.post(wire)).status).toBe(401);
    expect(hub.db.get(original.id)).not.toBeNull();
    expect(hub.db.db.prepare("SELECT 1 FROM device_changes WHERE device=?").get(phone.device)).toBeUndefined();
    expect((await hub.settings("/" + other.device, "DELETE")).status).toBe(200);
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
  } finally { await hub.dispose(); }
});

test("correction sync reaches the root device and withholds a currently private branch", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const editor = await hub.pair("admin");
    const original = fixture({ device: phone.device!, source: "manual.note" });
    const first = fixture({ device: editor.device!, source: "manual.correction", corrects: original.id });
    const next = (parent: typeof first, seconds: number, sensitivity: "normal" | "private" = "normal") =>
      fixture({ source: "manual.correction", corrects: parent.id, sensitivity,
        t_start: new Date(Date.parse(first.t_start) + seconds * 1000).toISOString() });
    const nested = next(first, 1);
    expect(hub.db.ingest([original, first, nested]).accepted).toBe(3);
    const sync = await phone.send<{ cursor: number }>("sync", { cursor: 0 });
    expect(sync).toMatchObject({ status: 200, body: { changes: [
      { kind: "correction", record: { id: first.id, corrects: original.id } },
      { kind: "correction", record: { id: nested.id, corrects: first.id } },
    ] } });
    const hidden = next(nested, 2, "private");
    const inherited = next(hidden, 3);
    expect(hub.db.ingest([hidden, inherited]).accepted).toBe(2);
    const withdrawn = await phone.send<{ cursor: number }>("sync", { cursor: sync.body.cursor });
    expect(withdrawn).toMatchObject({ status: 200, body: { changes: [], more: false } });
    expect(withdrawn.body.cursor).toBeGreaterThan(sync.body.cursor);
  } finally { await hub.dispose(); }
});

test("同步跨 200 条的边界，跳过已删除的修正，按设备和游标确认", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const originals = Array.from({ length: 201 }, () => fixture({ device: phone.device!, source: "android.usage" }));
    hub.db.ingest(originals);
    const correction = fixture({ source: "manual.correction", corrects: originals[0]!.id });
    hub.db.ingest([correction]);
    hub.db.deleteMany(originals.map(record => record.id));
    const first = await phone.send<{ changes: { seq: number }[]; more: boolean; cursor: number }>("sync", { cursor: 0 });
    expect(first.body.changes.length).toBe(199);
    expect(first.body.changes.every((change, i, all) => i === 0 || all[i - 1]!.seq < change.seq)).toBe(true);
    expect(first.body.more).toBe(true);
    await phone.send("sync.ack", { cursor: first.body.cursor });
    const second = await phone.send<{ changes: unknown[]; more: boolean; cursor: number }>("sync", { cursor: first.body.cursor });
    expect(second.body.changes.length).toBe(3);
    expect(second.body.more).toBe(false);
    await phone.send("sync.ack", { cursor: second.body.cursor });
    expect(await phone.send("sync", { cursor: second.body.cursor })).toMatchObject({ body: { changes: [], cursor: second.body.cursor } });
  } finally { await hub.dispose(); }
});

test("变更队列写入失败时，修正与真删一同回滚", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const original = fixture({ device: phone.device!, source: "android.usage" });
    const correction = fixture({ source: "manual.correction", corrects: original.id });
    hub.db.ingest([original]);
    hub.db.db.exec(`
      CREATE TEMP TRIGGER reject_change BEFORE INSERT ON device_changes
      BEGIN SELECT RAISE(ABORT, 'synthetic queue failure'); END;
    `);
    expect(() => hub.db.ingest([correction])).toThrow("synthetic queue failure");
    expect(hub.db.get(correction.id)).toBeNull();
    expect(() => hub.db.deleteMany([original.id])).toThrow("synthetic queue failure");
    expect(hub.db.get(original.id)).not.toBeNull();
    expect(hub.db.db.prepare("SELECT * FROM tombstones").all()).toEqual([]);
    expect(hub.db.db.prepare("SELECT * FROM device_changes").all()).toEqual([]);
  } finally { await hub.dispose(); }
});

test("设备重启后仍配对，丢失中枢钥匙后须重新配对且保留原记录", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const original = fixture({ device: phone.device!, source: "android.usage" });
    await phone.send("ingest", { records: [original] });
    await hub.restart();
    expect((await phone.send("sync", { cursor: 0 })).status).toBe(200);

    hub.loseKey();
    await hub.restart();
    expect((await fetch(hub.lan + "/v1/device/hello")).status).toBe(401);
    const invite = await hub.invite();
    const replacement = await DeviceClient.fromInvite(invite, hub.lan, phone.keys);
    expect((await replacement.pair(invite)).status).toBe(200);
    expect(replacement.device).not.toBe(phone.device);
    expect(await (await hub.settings()).json()).toMatchObject({ devices: [{ id: replacement.device }] });
    expect(hub.db.get(original.id)).not.toBeNull();
  } finally { await hub.dispose(); }
});

test("音频转发只使用配对身份，拒绝跨设备修改对话和上传样本", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const ref = "fixture:conversation";
    const at = new Date().toISOString();
    const embeddings = { device: other.device, conversation_ref: ref, t_start: at, t_end: at,
      speakers: [{ local: "S1", track: "mic", seconds: 45, centroid: [1, ...Array(511).fill(0)] }] };
    expect((await phone.send("audio.embeddings", embeddings)).status).toBe(200);
    expect(hub.db.db.prepare("SELECT device FROM voice_embeddings").get()).toEqual({ device: phone.device });
    expect((await other.send("audio.embeddings", { ...embeddings, device: phone.device })).status).toBe(400);
    expect((await other.send("audio.lines", { device: phone.device, conversation_ref: ref, lines: [] })).status).toBe(400);
    expect((await other.send("audio.skipped", { device: phone.device, conversation_ref: ref })).status).toBe(400);
    expect((await phone.send("audio.lines", { conversation_ref: ref, lines: [] })).status).toBe(200);

    const sync = await phone.send<{ sample_requests: { id: string }[] }>("audio.sync", { device: other.device });
    expect(sync.body.sample_requests.length).toBe(1);
    const sample = { device: phone.device, request_id: sync.body.sample_requests[0]!.id, clips: [{ mime: "audio/wav", data: "AA==" }] };
    expect((await other.send("audio.samples", sample)).status).toBe(400);
    expect((await phone.send("audio.samples", sample)).status).toBe(200);
    expect((await phone.send("audio.sync.ack", { deleted: [], device: other.device })).status).toBe(200);
    expect((await phone.send("audio.skipped", { conversation_ref: ref })).status).toBe(200);
  } finally { await hub.dispose(); }
});

test("v12 加密数据库迁移到 v16，保留记录并清理验证通过的备份", () => {
  const hub = setup();
  try {
    const record = fixture();
    hub.db.ingest([record]);
    removeProjectionSchema(hub.db.db);
    hub.db.db.exec("DROP TABLE devices; DROP TABLE issued_device_ids; DROP TABLE device_changes; DROP INDEX records_device; PRAGMA user_version=12");
    hub.db.close();
    const migrated = new HubDB(hub.file, hub.config.dbKey);
    try {
      expect(migrated.db.pragma("user_version", { simple: true })).toBe(19);
      expect(migrated.get(record.id)).toMatchObject({ id: record.id });
      expect(migrated.db.prepare("SELECT * FROM devices").all()).toEqual([]);
      expect(existsSync(hub.file + ".migration-v12.bak")).toBe(false);
    } finally { migrated.close(); }
  } finally { hub.cleanup(); }
});

test("v12 结构冲突时保留加密备份并回滚迁移", () => {
  const hub = setup();
  try {
    hub.db.ingest([fixture()]);
    removeProjectionSchema(hub.db.db);
    hub.db.db.exec(`
      DROP TABLE devices; DROP TABLE issued_device_ids; DROP TABLE device_changes; DROP INDEX records_device;
      CREATE VIEW device_changes AS SELECT 1;
      PRAGMA user_version=12;
    `);
    hub.db.close();
    const source = readFileSync(hub.file);
    expect(() => new HubDB(hub.file, hub.config.dbKey)).toThrow(expect.objectContaining({ code: "db_migration_failed" }));
    expect(readFileSync(hub.file + ".migration-v12.bak")).toEqual(source);
    expect(readFileSync(hub.file)).toEqual(source);
  } finally { hub.cleanup(); }
});

test("互通向量可逐字节重建，base 和 auth 请求、回复均能解封", async () => {
  expect(JSON.stringify(await deviceFixture(), null, 2) + "\n")
    .toBe(readFileSync(new URL("../../schema/fixtures/device-envelope.json", import.meta.url), "utf8"));
  const { keyPairFromRaw } = await import("../src/devices/envelope.ts");
  const hub = await keyPairFromRaw(Buffer.from(vectors.hub.private_key_hex, "hex"));
  const device = await keyPairFromRaw(Buffer.from(vectors.device.private_key_hex, "hex"));
  const client = new DeviceClient(hub.publicKey, device);
  for (const { request, response } of [vectors.pairing, vectors.sync]) {
    const wire = await readEnvelope(new Request("http://test/v1/device", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.envelope),
    }));
    const sender = request.mode === "auth" ? device.publicKey : undefined;
    expect(await openRequest(wire, hub, sender)).toEqual(JSON.parse(request.plaintext_json_utf8));
    expect(await client.open(response.envelope as ResponseEnvelope, response.aad_utf8)).toEqual(JSON.parse(response.plaintext_json_utf8));
  }
  expect(Buffer.from(await suite.kem.serializePublicKey(hub.publicKey)).toString("base64url")).toBe(vectors.hub.public_key_base64url);
});

test("手机断开时自己退出设备列表，记录留在中枢；电脑不能这样退出", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), other = await hub.pair("collect", "android"), mac = await hub.pair("admin");
    const note = fixture({ device: phone.device!, source: "manual.note", body: "灯塔的备用钥匙在值班室" });
    expect((await phone.send("ingest", { records: [note] })).body).toMatchObject({ accepted: 1 });
    expect(await phone.send("leave", { id: other.device })).toEqual({ status: 200, body: { deleted: true } });

    const listed = await (await hub.settings()).json() as { devices: { id: string }[] };
    expect(listed.devices.map(d => d.id).sort()).toEqual([other.device!, mac.device!].sort());
    expect(hub.db.get(note.id)).toMatchObject({ id: note.id, device: phone.device });
    await expect(phone.send("sync", { cursor: 0 })).rejects.toThrow();
    expect((await other.send("sync", { cursor: 0 })).status).toBe(200);
    expect((await mac.send("leave", {})).status).toBe(403);
  } finally { await hub.dispose(); }
});

test("Android 回执重取保留 null；新旧清理形状、跨设备隔离及 ACK 重放", async () => {
  const hub = await runningHub();
  try {
    const { pairNull, pairSeed, newSync, oldSync, noCleanup, ack } = localAudio.wire;
    const invite = await hub.invite("view");
    const phone = await DeviceClient.fromInvite(invite, hub.lan);
    const pair = { ...await phone.pairingBody(invite), name: pairNull.name };
    const first = await phone.send<typeof pairNull>("pair", pair);
    expect(first).toEqual({ status: 200, body: { ...pairNull, device_id: expect.stringMatching(/^android-/),
      hub_id: invite.hub_id, hub_name: invite.name } });
    phone.device = first.body.device_id;
    seedVoiceprint(hub.db, pairSeed.initial_voiceprint);
    expect(await phone.send(newSync.op, newSync.body)).toEqual({ status: 200, body: noCleanup });
    const retry = new DeviceClient(phone.hub, phone.keys, hub.lan);
    expect(await retry.send("pair", pair)).toEqual(first);
    const other = await hub.pair(), desktop = await hub.pair("admin", "mac");
    expect((await (await hub.settings()).json()).devices.every((item: object) => !("initial_voiceprint" in item))).toBe(true);

    const set = hub.db.db.prepare("INSERT OR REPLACE INTO audio_settings VALUES(?,?)");
    set.run("retention_days", JSON.stringify(oldSync.reply.retention_days));
    set.run("purge_before", JSON.stringify(newSync.reply.purge_before));
    set.run("delete:" + phone.device, JSON.stringify(newSync.reply.delete_conversations));
    for (const sample of localAudio.compatibility.filter(sample => sample.hub === "new")) {
      const request = localAudio.wire[sample.request as "newSync" | "oldSync"];
      const shape = localAudio.wire[sample.reply as "newSync" | "oldSync"].reply;
      const expected = sample.consumeSyncVoice ? { ...shape, voiceprint: pairSeed.initial_voiceprint } : shape;
      expect((await phone.send(request.op, request.body)).body).toEqual(expected);
    }
    expect((await phone.send(newSync.op, { device_local_audio: "true" })).body).toEqual({ ...oldSync.reply, voiceprint: pairSeed.initial_voiceprint });
    expect((await desktop.send(newSync.op, newSync.body)).body).toEqual({
      ...oldSync.reply, voiceprint: pairSeed.initial_voiceprint, delete_conversations: [],
    });
    expect((await (await hub.admin("/v1/audio/sync?device=" + phone.device)).json())).toEqual({
      ...oldSync.reply, voiceprint: pairSeed.initial_voiceprint,
    });
    expect((await phone.send(newSync.op, newSync.body)).body).toEqual(newSync.reply);
    expect((await phone.send(ack.op, { ...ack.body, device: other.device })).body).toEqual(ack.reply);
    expect((await phone.send(ack.op, ack.body)).body).toEqual(ack.reply);
    expect((await phone.send(newSync.op, newSync.body)).body).toEqual(noCleanup);
    expect((await other.send(newSync.op, newSync.body)).body).toEqual({ ...newSync.reply, delete_conversations: [] });
    const later = new Date(Date.parse(newSync.reply.purge_before) + minute).toISOString();
    set.run("purge_before", JSON.stringify(later));
    expect((await phone.send(ack.op, ack.body)).body).toEqual(ack.reply);
    expect((await phone.send(newSync.op, newSync.body)).body).toEqual({ ...noCleanup, purge_before: later });
    await phone.send("leave", {});
    await expect(phone.send(newSync.op, newSync.body)).rejects.toThrow();
  } finally { await hub.dispose(); }
});

test("手机只能取回自己那几场对话的总结", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const audio = (device: string, ref: string, at: string) => fixture({ device, source: "android.audio", kind: "span",
      source_ref: `audio:${ref}`, t_start: at, t_end: at.replace(":00+", ":30+"), title: "对话记录",
      body: "[10:00:05] 我：周五下午三点在会议室见", capture: { method: "asr" } });
    const mine = audio(phone.device!, "a", "2026-11-08T10:00:00+08:00"), theirs = audio(other.device!, "b", "2026-11-08T10:00:00+08:00");
    expect((await phone.send("ingest", { records: [mine] })).body).toMatchObject({ accepted: 1 });
    expect((await other.send("ingest", { records: [theirs] })).body).toMatchObject({ accepted: 1 });
    const from = Date.parse("2026-11-08T00:00:00+08:00"), to = from + 86_400_000;
    for (const g of conversationsIn(hub.db, from, to)) saveSummary(hub.db, g, { title: "约会议时间", summary: "定在周五下午三点。", points: ["会议室"],
      point_sources: [[{ record_id: g.id, revision_id: g.id, line_index: 0 }]] });

    const got = await phone.send<{ conversations: { record_ids: string[]; title: string }[] }>("conversations", { from, to });
    expect(got).toMatchObject({ status: 200, body: { summary_max_points: 7, conversations: [
      { record_ids: [mine.id], title: "约会议时间", summary: "定在周五下午三点。", points: ["会议室"],
        point_sources: [[{ record_id: mine.id, revision_id: mine.id, line_index: 0 }]] },
    ] } });
    expect((await phone.send("conversations", { from, to: from + 40 * 86_400_000 })).status).toBe(400);
  } finally { await hub.dispose(); }
});

for (const sample of localConversations.ownership) {
  test(`单场录制归属样例：${sample.id}`, async () => {
    const hub = await runningHub();
    try {
      updateGeneral(hub.db, { language: "zh" });
      const clock = hub.time(), start = clock - 60 * minute;
      const provenance = sample.rootProvenance ?? [sample.provenanceAtQueue!];
      const scene = localConversations.wire.newPut.body.summaries[0]!;
      const roots: string[] = [];
      for (const [index, origin] of provenance.entries()) {
        const stamp = new Date(start + index * minute).toISOString();
        const record = fixture({ id: scene.record_ids[index]!, device: sample.device, source: sample.source,
          source_ref: `fixture-ownership-${index}`, kind: "span", title: scene.title,
          t_start: stamp, t_end: new Date(Date.parse(stamp) + 30_000).toISOString(),
          body: `[${stamp.slice(11, 19)}] 我：${scene.summary.repeat(60)}`, capture: { method: "asr" } });
        if (origin === "history-import") {
          const importer = await hub.pair("admin", "mac");
          const { hub_id } = await (await hub.settings()).json();
          const begun = await importer.send<{ session_id: string }>("history.import.begin", { hub_id,
            snapshot_id: "a".repeat(64), identities: [{ device: sample.device, kind: "mac", sources: [sample.source] }] });
          expect(begun.status).toBe(200);
          const batch = { session_id: begun.body.session_id, batch_number: 1, records: [{ ...record, distill_excluded: false }] };
          expect((await importer.send("history.import.batch", batch)).body).toMatchObject({ counts: { added: 1 } });
          const duplicate = await hub.admin("/v1/ingest", "POST", { device: "mac", records: [record] });
          expect(await duplicate.json()).toMatchObject({ duplicates: 1 });
        } else if (origin === "verified-same-host-capture" || (origin === "authenticated-local-capture" && sample.device === "mac")) {
          const response = await hub.admin("/v1/ingest", "POST", { device: sample.device, records: [record] });
          expect(await response.json()).toMatchObject({ accepted: 1 });
        } else if (origin === "unknown") {
          expect(hub.db.ingest([record]).accepted).toBe(1);
        } else {
          const phone = sample.source === "android.audio";
          const client = origin === "authenticated-local-capture" ? (await localClients(hub)).admin
            : await hub.pair("collect", phone ? "android" : "mac");
          expect((await client.send("ingest", { records: [{ ...record, device: client.device }] })).body).toMatchObject({ accepted: 1 });
          if (sample.summarizing !== null && sample.summarizing !== undefined) {
            expect((await client.send("conversations.put", { summarizing: sample.summarizing })).status).toBe(200);
          }
          if (sample.registered === false) expect((await client.send("leave", {})).status).toBe(200);
        }
        roots.push(record.id);
      }
      const group = conversationsIn(hub.db, start, clock)[0]!;
      expect(group.record_ids).toEqual(roots);
      expect(localSummaryInput(hub.db, group) !== null).toBe(sample.expectQueue);
      const llm: LLM = { async complete<T>() {
        if (sample.provenanceAtCommit === "unknown" && sample.expectQueue) {
          // Rotate the fixture installation's local credential while the model result is in flight.
          writeFileSync(join(hub.dir, "token"), randomBytes(32).toString("hex"));
        }
        return { ok: true, ms: 1, data: { title: scene.title, summary: scene.summary, points: [] } as T };
      } };
      expect(await conversationStep({ db: hub.db, llm }, clock)).toMatchObject({
        calls: Number(sample.expectQueue), done: Number(sample.expectCommit),
      });
      const detail = conversationDetail(hub.db, group.id, clock);
      expect(detail.summary).toBe(sample.expectCommit ? scene.summary : null);
      expect(detail.state).toBe(sample.expectCommit ? "ready" : "unavailable");
    } finally { await hub.dispose(); }
  });
}

async function ingestSummaryFixture(phone: DeviceClient) {
  const scene = localConversations.wire.legacyPull.reply.conversations[0]!;
  const records = scene.record_ids.map((id, index) => fixture({ id, device: phone.device!, source: "android.audio",
    source_ref: "fixture-summary-" + index, kind: "span", capture: { method: "asr" },
    t_start: new Date(scene.start_ms + index * 100).toISOString(), t_end: new Date(scene.end_ms).toISOString(),
    title: scene.title, body: scene.summary }));
  expect((await phone.send("ingest", { records })).body).toMatchObject({ accepted: records.length });
  return scene;
}

test("新手机只拉上限和当前专名；旧请求仍读原有作者未知的总结", async () => {
  const hub = await runningHub();
  try {
    const { newPull, legacyPull, newPut, disabledPut } = localConversations.wire;
    const phone = await hub.pair("view", "android");
    const scene = await ingestSummaryFixture(phone);
    hub.db.db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run(
      scene.id, JSON.stringify(scene.record_ids), scene.title, scene.summary, JSON.stringify(scene.points), new Date().toISOString());
    const history = localConversations.freshness.find(sample => sample.id === "legacy-summary-without-versions")!;
    expect(hub.db.db.prepare(`SELECT v.author FROM conversation_summaries s
      LEFT JOIN conversation_versions v ON v.summary_id=s.id WHERE s.id=?`).get(scene.id))
      .toEqual({ author: history.expect.hubHistoricalAuthor });
    expect((await phone.send(legacyPull.op, legacyPull.body)).body).toEqual(legacyPull.reply);
    expect((await phone.send(newPull.op, { ...newPull.body, device_local_summary: "true" })).body).toEqual(legacyPull.reply);
    expect((await phone.send(newPull.op, { ...newPull.body, to: newPull.body.from - 1 })).status).toBe(400);
    expect((await phone.send(newPull.op, newPull.body)).body).toEqual({
      summary_max_points: newPull.reply.summary_max_points, summary_max_records: newPull.reply.summary_max_records,
      conversations: newPull.reply.conversations,
    });
    await phone.send(newPut.op, { ...newPut.body, summaries: [] });
    const store = new DistillStore(hub.db);
    const project = "fixture-paper-boat", thread = "fixture-paper-inventory";
    store.upsertProject({ id: project, name: newPull.reply.known_terms[0]!, keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: thread, title: newPull.reply.known_terms[0]!, project_id: project, status: "active" });
    const evidence = reviewEvidence(store, thread, hub.time());
    expect((await phone.send(newPull.op, newPull.body)).body).toEqual(newPull.reply);
    expect(hub.db.delete(evidence.id)).toBe(true);
    const hash = createHash("sha256").update(newPull.reply.known_terms.join("\n")).digest("hex");
    expect((await phone.send(newPull.op, { ...newPull.body, known_terms_hash: hash })).body).toEqual({ ...newPull.reply, known_terms: [] });
    expect((await phone.send(disabledPut.op, disabledPut.body)).body).toEqual(disabledPut.reply);
    expect((await phone.send(newPull.op, newPull.body)).body).not.toHaveProperty("known_terms");
    expect((await phone.send(legacyPull.op, legacyPull.body)).body).toEqual(legacyPull.reply);
  } finally { await hub.dispose(); }
});

test("录音详情通过 HTTP 和设备协议返回同一组逐句锚点", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    const record = fixture({ source: "android.audio", device: phone.device!, body: "我：先准备纸鸢的底座。\n我：再把尺子递过来。" });
    expect((await phone.send("ingest", { records: [record] })).body).toMatchObject({ accepted: 1 });
    const direct = await hub.admin(`/v1/conversations/${record.id}`);
    const device = await phone.send("conversations.detail", { record_id: record.id });
    expect(direct.status).toBe(200);
    expect(device.status).toBe(200);
    expect(device.body).toEqual(await direct.json());
    expect(device.body).toMatchObject({ turns: [{ sources: [
      { record_id: record.id, revision_id: record.id, line_index: 0 },
      { record_id: record.id, revision_id: record.id, line_index: 1 },
    ] }] });
  } finally { await hub.dispose(); }
});

test("手机上传逐根版本核对，改过但没被引用的原文也会撤下旧总结", async () => {
  const hub = await runningHub();
  try {
    const { legacyPull, newPut } = localConversations.wire;
    const normal = localConversations.freshness.find(sample => sample.id === "ordinary-local-or-synced")!;
    const omitted = localConversations.freshness.find(sample => sample.id === "unquoted-root-changes")!;
    const oldAccepted = localConversations.delivery.find(sample => sample.id === "old-phone-uncorrected")!;
    const oldRejected = localConversations.delivery.find(sample => sample.id === "old-phone-corrected-root")!;
    const viewer = await hub.pair("view", "android");
    const scene = await ingestSummaryFixture(viewer), newer = newPut.body.summaries[0]!;
    const [a, b] = scene.record_ids as [string, string];
    const { start_ms: _, end_ms: __, ...old } = scene;
    const put = async (item: object, sender = viewer) => (await sender.send(newPut.op, { ...newPut.body, summaries: [item] })).body;
    const pull = async () => (await viewer.send(legacyPull.op, legacyPull.body)).body;
    const detail = async () => (await viewer.send("conversations.detail", { record_id: a })).body;
    const summaryRows = () => hub.db.db.prepare("SELECT id FROM conversation_summaries ORDER BY id").all();
    const correction = async (root: string, id = ulid()) => {
      const record = fixture({ id, device: viewer.device!, source: "manual.correction", corrects: root,
        t_start: new Date(scene.end_ms + 100).toISOString(), capture: { method: "manual" }, body: newer.summary });
      expect((await viewer.send("ingest", { records: [record] })).body).toMatchObject({ accepted: 1 });
    };
    expect(await put(old)).toEqual({ ...oldAccepted.expect, summary_max_points: newPut.reply.summary_max_points });
    const extra = normal.expect.untouched![0]!;
    const separate = fixture({ id: extra, source: "android.audio", device: viewer.device! });
    expect((await viewer.send("ingest", { records: [separate] })).body).toMatchObject({ accepted: 1 });
    expect(await put({ ...old, id: extra, record_ids: [extra] })).toMatchObject({ saved: normal.expect.untouched });
    expect((await pull()).conversations).toEqual(legacyPull.reply.conversations);

    await correction(b, newer.record_revisions[b as keyof typeof newer.record_revisions]);
    expect(summaryRows()).toEqual(normal.expect.untouched!.map(id => ({ id })));
    expect((await pull()).conversations).toEqual([]);
    expect(await detail()).toMatchObject({ summary: null, points: [] });
    expect(await put(old)).toEqual({ ...oldRejected.expect, summary_max_points: newPut.reply.summary_max_points });
    expect(await put({ ...newer, record_revisions: normal.initial.rootRevisions })).toMatchObject({ saved: [], stale: [a] });
    for (const record_revisions of [null, [], { [a]: a }, { ...newer.record_revisions, [extra]: extra }]) {
      expect(await put({ ...newer, record_revisions })).toMatchObject({ saved: [], stale: [a] });
    }
    const other = await hub.pair("view", "android");
    expect(await put({ ...newer, device: viewer.device }, other)).toMatchObject({ saved: [], stale: [a] });
    expect(await put(newer)).toEqual(newPut.reply);
    expect(await detail()).toMatchObject({ summary: normal.expect.savedSummary, point_sources: normal.expect.savedEvidence,
      records: [{ id: a, revision_id: a }, { id: b, revision_id: newer.record_revisions[b as keyof typeof newer.record_revisions] }] });
    const stored = hub.db.db.prepare<[string], { author: string; record_revisions: string }>(
      "SELECT author,record_revisions FROM conversation_versions WHERE summary_id=?").get(a)!;
    expect(stored.author).toBe(viewer.device!);
    expect(JSON.parse(stored.record_revisions)).toEqual(normal.expect.savedRevisions);
    expect(await put({ ...newer, record_revisions: normal.initial.rootRevisions })).toMatchObject({ stale: [a] });
    expect(await detail()).toMatchObject({ summary: normal.expect.savedSummary });

    // The evidence still points to the current version of b. A correction of unquoted a invalidates the whole result.
    await correction(a);
    expect(await put({ ...newer, record_revisions: omitted.initial.rootRevisions })).toMatchObject({
      saved: omitted.expect.saved, stale: omitted.expect.replyStale,
    });
    expect(summaryRows()).toEqual(normal.expect.untouched!.map(id => ({ id })));
    expect((await pull()).conversations).toEqual([]);
    expect(await detail()).toMatchObject({ summary: null, points: [] });
  } finally { await hub.dispose(); }
});

for (const scenario of localConversations.freshness.filter(sample => ["private-correction", "exit-summary", "delete-root"].includes(sample.id))) {
  test(`单场总结撤下样例：${scenario.id}`, async () => {
    const hub = await runningHub();
    try {
      const { legacyPull, newPut } = localConversations.wire;
      const phone = await hub.pair("view", "android");
      const scene = await ingestSummaryFixture(phone);
      const [a, b] = scene.record_ids as [string, string];
      const initial = { ...newPut.body.summaries[0]!, record_revisions: { [a]: a, [b]: b }, point_sources: [] };
      const put = (item: object) => phone.send(newPut.op, { ...newPut.body, summaries: [item] });
      expect((await put(initial)).body).toMatchObject({ saved: [a] });
      if (scenario.id === "private-correction") {
        const correction = fixture({ device: phone.device!, source: "manual.correction", corrects: b, sensitivity: "private",
          t_start: new Date(scene.end_ms + 1).toISOString(), capture: { method: "manual" } });
        expect((await phone.send("ingest", { records: [correction] })).body).toMatchObject({ accepted: 1 });
        expect(scene.record_ids.filter(id => hub.db.effective(id)?.sensitivity === "private")).toEqual(scenario.expect.effectivePrivate!);
      } else if (scenario.id === "exit-summary") {
        projectionWithdrawal(hub.db.db, () => markDistillExclusions(new DistillStore(hub.db), new Set([b]), hub.time()));
        expect(scene.record_ids.filter(id => hub.db.stored(id))).toEqual(scenario.expect.textsRemain!);
      } else {
        expect((await phone.send("delete", { ids: [b] })).body).toEqual({ deleted: 1 });
        expect(hub.db.db.prepare("SELECT id FROM tombstones").all()).toEqual(scenario.expect.tombstones!.map(id => ({ id })));
        expect(conversationsIn(hub.db, scene.start_ms, scene.end_ms)[0]?.record_ids).toEqual(scenario.expect.eligibleRootsIfLongEnough!);
      }
      expect((await put(initial)).body).toMatchObject({ saved: [], stale: scenario.expect.acceptOld ? [] : [a] });
      expect((await phone.send(legacyPull.op, legacyPull.body)).body).toMatchObject({ conversations: [] });
      const detail = await phone.send("conversations.detail", { record_id: a });
      if (scenario.id === "private-correction") expect(detail.status).toBe(404);
      else expect(detail.body).toMatchObject({ summary: null, points: [] });
      expect(hub.db.db.prepare("SELECT summary_id FROM conversation_point_sources").all()).toEqual([]);
    } finally { await hub.dispose(); }
  });
}

test("only an opted-in paired Android receives changed vocabulary with its summary sync", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), other = await hub.pair(), desktop = await hub.pair("admin", "mac");
    const repo = "/sample/cobalt-shelf";
    const name = "Cobalt Shelf";
    new DistillStore(hub.db).upsertProject({ id: repo, name, keys: { repos: [repo], hosts: [], chats: [] } });
    const evidence = fixture({ context: { repo }, t_start: "2026-11-08T10:00:00+08:00" });
    expect(hub.db.ingest([evidence]).accepted).toBe(1);
    const to = Date.parse("2026-11-09T00:00:00+08:00");
    const window = { from: to - 86_400_000, to };
    const read = (device: DeviceClient, hash = "") => device.send("conversations", { ...window, known_terms_hash: hash });
    const put = (summarizing: boolean) => phone.send("conversations.put", { summarizing, summaries: [] });
    expect((await read(phone)).body).not.toHaveProperty("known_terms");
    expect((await put(true)).status).toBe(200);
    expect((await read(phone)).body).toMatchObject({ conversations: [], known_terms: [name, "cobalt-shelf"] });
    expect((await read(phone, createHash("sha256").update(name + "\ncobalt-shelf").digest("hex"))).body).not.toHaveProperty("known_terms");
    expect((await phone.send("conversations", window)).body).not.toHaveProperty("known_terms");
    expect((await read(other)).body).not.toHaveProperty("known_terms");
    expect((await desktop.send("conversations.put", { summarizing: true })).status).toBe(200);
    expect((await read(desktop)).body).not.toHaveProperty("known_terms");
    const ticket = await desktop.send<{ id: string }>("diagnostic.case.create", { category: "sync", minutes: 15 });
    const report = await desktop.send("diagnostic.case.get", { id: ticket.body.id });
    expect(report.status).toBe(200);
    expect(JSON.stringify(report.body)).not.toContain(name);
    expect(hub.db.delete(evidence.id)).toBe(true);
    expect((await read(phone, "0".repeat(64))).body).toMatchObject({ known_terms: [] });
    expect((await put(false)).status).toBe(200);
    expect((await read(phone, "0".repeat(64))).body).not.toHaveProperty("known_terms");
  } finally { await hub.dispose(); }
});

test("手机通过设备通道上传的单场总结直接进入时间线，并唤醒已收尾日期以更新版本", async () => {
  const hub = await runningHub();
  try {
    expect((await hub.admin("/v1/settings/general", "PUT", { language: "zh" })).status).toBe(200);
    const phone = await hub.pair();
    const audio = fixture({ device: phone.device!, source: "android.audio", kind: "span",
      source_ref: "audio:synthetic-greenhouse", t_start: "2026-11-08T10:00:00+08:00", t_end: "2026-11-08T10:06:00+08:00",
      title: "对话记录", body: `[10:00:00] 我：${"花盆已经移到温室东侧，浇水改为每周一次。".repeat(16)}`, capture: { method: "asr" } });
    expect((await phone.send("ingest", { records: [audio] })).body).toMatchObject({ accepted: 1 });
    const put = (title: string, summary: string) =>
      phone.send("conversations.put", { summarizing: true, summaries: [{ id: audio.id, record_ids: [audio.id], title, summary, points: [] }] });
    expect((await put("温室换盆", "花盆已移到温室东侧。")).body).toMatchObject({ saved: [audio.id], stale: [] });
    const at = Date.parse(audio.t_start), date = localDateString(at), midnight = localDayStartAt(at, 1);
    const store = new DistillStore(hub.db), calls: (string | undefined)[] = [];
    const llm: LLM = { async complete<T>(request: Parameters<LLM["complete"]>[0]) {
      calls.push(request.task);
      if (request.task !== "day_brief") return { ok: false as const, error: "bad_request", ms: 1 };
      return { ok: true as const, data: { summary: "核对了温室的苗床。已经换好花盆。" } as T, ms: 1 };
    } };
    await distillRound({ db: hub.db, llm, now: () => at + 40 * minute, checkModelConfig: () => "no synthetic model" },
      { days: "all", enabledDefault: at });
    expect(store.dayView(date, { now: at + 40 * minute })?.detail?.items)
      .toMatchObject([{ id: audio.id, title: "温室换盆", description: "花盆已移到温室东侧。" }]);
    expect(calls).toEqual([]);
    await dayStep({ db: hub.db, llm }, store, date, midnight);
    expect(store.day(date)?.detail?.items).toMatchObject([{ id: audio.id, title: "温室换盆", description: "花盆已移到温室东侧。" }]);
    expect(calls).toEqual(["day_brief"]);
    expect(store.day(date)?.needs_regen).toBe(0);
    expect((await put("温室浇水时间", "下周起每周浇水一次。")).body).toMatchObject({ saved: [audio.id], stale: [] });
    expect(store.day(date)?.needs_regen).toBe(1);
    await dayStep({ db: hub.db, llm }, store, date, midnight + minute);
    expect(store.day(date)?.detail?.items).toMatchObject([{ id: audio.id, title: "温室浇水时间", description: "下周起每周浇水一次。" }]);
    expect(calls).toEqual(["day_brief"]);
  } finally { await hub.dispose(); }
});

test("手机没开对话总结时，后台不等它的单场总结，到点照常整理这段录音", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const audio = fixture({ device: phone.device!, source: "android.audio", kind: "span",
      source_ref: "audio:synthetic-seedlings", t_start: "2026-11-08T10:00:00+08:00", t_end: "2026-11-08T10:06:00+08:00",
      title: "对话记录", body: `[10:00:00] 我：${"育苗盘搬到北侧窗台，每天早上通风半小时。".repeat(16)}`, capture: { method: "asr" } });
    expect((await phone.send("ingest", { records: [audio] })).body).toMatchObject({ accepted: 1 });
    const at = Date.parse(audio.t_end!) + 40 * minute;
    const decide = () => conversationReview(hub.db, at - 86_400_000, at, at, "zh", () => false)([{ id: audio.id, source: "android.audio" }]);
    expect((await phone.send("conversations.put", { summarizing: true, summaries: [] })).status).toBe(200);
    expect(decide()).toBe("waiting");
    expect((await phone.send("conversations.put", { summarizing: false, summaries: [] })).status).toBe(200);
    expect(decide()).toBeUndefined();
  } finally { await hub.dispose(); }
});

test("手机自己写的总结：组成一致才采用，模型开关不改变后台同机写作规则", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const audio = (device: string, ref: string, at: string) => fixture({ device, source: "android.audio", kind: "span",
      source_ref: `audio:${ref}`, t_start: at, t_end: at.replace(":00+", ":30+"), title: "对话记录",
      body: `[${at.slice(11, 19)}] 我：${"周五下午三点在会议室见，带上新办公室装修的预算表。".repeat(12)}`, capture: { method: "asr" } });
    const a = audio(phone.device!, "a", "2026-11-08T10:00:00+08:00"), b = audio(phone.device!, "b", "2026-11-08T10:05:00+08:00");
    const theirs = audio(other.device!, "c", "2026-11-08T10:00:00+08:00");
    expect((await phone.send("ingest", { records: [a, b] })).body).toMatchObject({ accepted: 2 });
    expect((await other.send("ingest", { records: [theirs] })).body).toMatchObject({ accepted: 1 });
    const summary = { title: "新办公室装修预算", summary: "约好周五下午三点在会议室看预算表。", points: ["带上预算表"] };
    const put = (summaries: unknown[], summarizing = true) => phone.send<{ saved: string[]; stale: string[]; summary_max_points: number }>("conversations.put", { summarizing, summaries });

    // 只交了其中一段（另一段还没传上来时手机分的场）、或者拿别的设备的记录来交，都不采用。
    expect((await put([{ id: a.id, record_ids: [a.id], ...summary }, { id: theirs.id, record_ids: [theirs.id], ...summary }])).body)
      .toEqual({ summary_max_points: 7, saved: [], stale: [a.id, theirs.id] });
    expect((await put([{ id: a.id, record_ids: [b.id, a.id], ...summary }])).body).toEqual({ summary_max_points: 7, saved: [a.id], stale: [] });
    const day = Date.parse("2026-11-08T00:00:00+08:00");
    const g = conversationsIn(hub.db, day, day + 86_400_000, phone.device!)[0]!;
    expect(storedSummary(hub.db, g)).toEqual(summary);
    const valid = { record_id: b.id, revision_id: b.id, line_index: 0 };
    const otherDevice = { record_id: theirs.id, revision_id: theirs.id, line_index: 0 };
    expect((await put([{ id: a.id, record_ids: [a.id, b.id], ...summary, points: [" ", ...summary.points],
      point_sources: [[valid], [otherDevice, valid, { ...valid, line_index: 9 }]] }])).body)
      .toEqual({ summary_max_points: 7, saved: [a.id], stale: [] });
    expect(storedSummary(hub.db, g)).toEqual({ ...summary, point_sources: [[valid]] });
    expect((await phone.send("conversations", { from: day, to: day + 86_400_000 })).body).toMatchObject({
      conversations: [{ ...summary, point_sources: [[valid]] }],
    });
    expect([...selfSummarizingDevices(hub.db)]).toEqual([phone.device!]);
    const longSummary = { title: "x".repeat(80), summary: "y".repeat(700), points: Array.from({ length: 7 }, (_, i) => i + "z".repeat(199)) };
    const longItem = { id: a.id, record_ids: [b.id, a.id], ...longSummary };
    expect((await put([longItem])).body).toEqual({ summary_max_points: 7, saved: [a.id], stale: [] });
    expect(storedSummary(hub.db, g)).toEqual(longSummary);
    for (const tooLong of [
      { title: "x".repeat(81) }, { summary: "y".repeat(701) },
      { points: Array(8).fill("z") }, { points: ["z".repeat(201)] },
    ]) {
      expect((await put([{ ...longItem, ...tooLong }])).status).toBe(400);
    }
    expect(storedSummary(hub.db, g)).toEqual(longSummary);

    // 手机模型开关只影响专名订阅。
    expect((await hub.admin("/v1/settings/general", "PUT", { language: "zh" })).status).toBe(200);
    const calls: string[] = [];
    const llm = { complete: async <T,>(req: { prompt: string }) => { calls.push(req.prompt); return { ok: true as const, ms: 1, call_id: "c", data: { ...summary, points: summary.points.map(text => ({ text })) } as T }; } };
    hub.db.db.prepare("DELETE FROM conversation_summaries").run();
    const now = Date.parse("2026-11-08T12:00:00+08:00");
    expect((await conversationStep({ db: hub.db, llm: llm as never }, now)).calls).toBe(0);
    expect(storedSummary(hub.db, g)).toBeNull();
    expect((await put([], false)).body).toEqual({ summary_max_points: 7, saved: [], stale: [] });
    expect((await conversationStep({ db: hub.db, llm: llm as never }, now)).calls).toBe(0);
    expect(storedSummary(hub.db, g)).toBeNull();
  } finally { await hub.dispose(); }
});

test("long phone summaries do not block other scenes, accept partial membership or bypass a correction", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    const { roots, intervalMs, batchRoots } = localConversations.longConversation;
    const start = Date.parse("2026-11-08T08:00:00+08:00");
    const stamp = (i: number) => new Date(start + i * intervalMs).toISOString();
    const make = (i: number) => fixture({ device: phone.device!, source: "android.audio", kind: "span",
      source_ref: `audio:orchard-${i}`, t_start: stamp(i), t_end: stamp(i + 1), body: "我：把果树的编号写在纸上。",
      capture: { method: "asr" } });
    const records = Array.from({ length: roots }, (_, i) => make(i));
    const later = make(roots + 60);
    expect(hub.db.ingest([...records, later], phone.device!).accepted).toBe(roots + 1);
    const ids = records.map(r => r.id);
    const summary = { id: ids[0]!, record_ids: ids, title: "果园", summary: "整理了果树的编号。",
      points: ["登记果树"], record_revisions: Object.fromEntries(ids.map(id => [id, id])) };
    const next = { id: later.id, record_ids: [later.id], title: "工具", summary: "收好工具。" };
    const put = (summaries: object[]) => phone.send("conversations.put", { summarizing: true, summaries });
    expect(await put([summary, next])).toMatchObject({ status: 200, body: { saved: [summary.id, next.id], stale: [] } });
    const group = conversationsIn(hub.db, start, start, phone.device!)[0]!;
    expect(group.record_ids).toEqual(ids);
    expect(storedSummary(hub.db, group)?.title).toBe(summary.title);
    const partial = { ...summary, record_ids: ids.slice(0, 481), record_revisions: undefined };
    expect((await put([partial])).body).toMatchObject({ saved: [], stale: [summary.id] });
    expect((await put([{ ...summary, record_ids: Array(batchRoots + 1).fill(summary.id) }])).status).toBe(400);
    const edit = fixture({ device: phone.device!, source: "manual.correction", corrects: ids.at(-1)!,
      t_start: stamp(roots + 80), capture: { method: "manual" }, body: "我：编号改在明天登记。" });
    expect(hub.db.ingest([edit], phone.device!).accepted).toBe(1);
    expect((await put([summary])).body).toMatchObject({ saved: [], stale: [summary.id] });
  } finally { await hub.dispose(); }
}, 20_000);

test("originals are cacheable for viewers and each kind of source change withdraws the old copy", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view", "android"), admin = await hub.pair("admin");
    const at = hub.time() - minute;
    const scenarios = ["delete", "private", "correct", "exclude", "relisten"] as const;
    const roots = scenarios.map((scenario, i) => fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
      t_start: new Date(at + i * 1000).toISOString(), t_end: new Date(at + (i + 1) * 1000).toISOString(),
      body: `[10:00:00] 我：检查${scenario}样件。` }));
    expect(hub.db.ingest(roots).accepted).toBe(roots.length);
    const originals = (client: DeviceClient, id: string) => client.send<{ records: Record<string, unknown>[] }>(
      "records.get", { ids: [id], include_corrections: true });
    let cursor = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    expect(cursor).toMatchObject({ original_prefetch: true });
    for (const [i, scenario] of scenarios.entries()) {
      const root = roots[i]!;
      expect(await originals(viewer, root.id)).toMatchObject({ status: 200, body: { records: [{ cacheable: true }] } });
      switch (scenario) {
        case "delete": expect(hub.db.delete(root.id)).toBe(true); break;
        case "private":
          hub.db.db.transaction(() => hub.db.withdrawHistoryPrivacy(root.id, hub.db.effective(root.id)!)).immediate();
          expect((await originals(viewer, root.id)).body.records).toEqual([{ id: root.id, redacted_private: true }]);
          break;
        case "correct": {
          const correction = fixture({ source: "manual.correction", corrects: root.id, capture: { method: "manual" },
            t_start: new Date(hub.time()).toISOString(), body: "[10:00:00] 我：检查新版样件。" });
          expect(hub.db.ingest([correction]).accepted).toBe(1);
          expect((await originals(viewer, root.id)).body.records).toMatchObject([
            { cacheable: true }, { corrections: [{ cacheable: true, id: correction.id }] },
          ]);
          break;
        }
        case "exclude":
          expect(projectionWithdrawal(hub.db.db, () =>
            markDistillExclusions(new DistillStore(hub.db), new Set([root.id]), hub.time()))).toBe(1);
          break;
        case "relisten":
          expect(setConversationRelisten(hub.db, { record_id: root.id, revision_id: root.id, batch_id: ulid(),
            lines: [{ line_index: 0, original_text: "检查relisten样件。", replacement: "检查重听样件。" }],
          }, { device: root.device, platform: "mac" }).status).toBe(200);
          break;
      }
      const next = await viewer.send<ProjectionPage>("projection.pull", { cursor: cursor.cursor, epoch: cursor.epoch });
      expect(next.status).toBe(200);
      expect(next.body.changes, scenario).toContainEqual(expect.objectContaining({ kind: "record_gone", id: root.id, op: "delete" }));
      cursor = next.body;
    }
    const privateRows = await admin.send<{ records: object[] }>("records.get", {
      ids: [roots[1]!.id], include_corrections: true, include_private: true,
    });
    expect(privateRows.status).toBe(200);
    expect(privateRows.body.records).toHaveLength(2);
    expect(JSON.stringify(privateRows.body)).not.toContain('"cacheable"');
  } finally { await hub.dispose(); }
});

test("a corrected or excluded record's day is pushed after its withdrawal, so a viewer keeps the day", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view", "android");
    const at = hub.time() - minute;
    const roots = ["correct", "exclude"].map((scenario, i) => fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
      t_start: new Date(at + i * 1000).toISOString(), t_end: new Date(at + (i + 1) * 1000).toISOString(),
      body: `[10:00:00] 我：检查${scenario}样件。` }));
    expect(hub.db.ingest(roots).accepted).toBe(roots.length);
    let cursor = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    const date = localDateString(at);
    for (const [i, root] of roots.entries()) {
      if (i === 0) {
        const correction = fixture({ source: "manual.correction", corrects: root.id, capture: { method: "manual" },
          t_start: new Date(hub.time()).toISOString(), body: "[10:00:00] 我：检查新版样件。" });
        expect(hub.db.ingest([correction]).accepted).toBe(1);
      } else {
        expect(projectionWithdrawal(hub.db.db, () =>
          markDistillExclusions(new DistillStore(hub.db), new Set([root.id]), hub.time()))).toBe(1);
      }
      const next = (await viewer.send<ProjectionPage>("projection.pull", { cursor: cursor.cursor, epoch: cursor.epoch })).body;
      const gone = next.changes.findIndex(change => change.kind === "record_gone" && change.id === root.id);
      const day = next.changes.findLastIndex(change => change.kind === "day" && change.id === date);
      // A viewer drops every day that references a withdrawn record; the day must arrive again afterwards.
      expect(gone).toBeGreaterThanOrEqual(0);
      expect(day).toBeGreaterThan(gone);
      cursor = next;
    }
  } finally { await hub.dispose(); }
});

test("records.get can omit a root's source and limit each body's code points across pages", () => {
  const ctx = setup();
  try {
    const screen = fixture({ body: "Sample editor contents" });
    const browser = fixture({ source: "mac.browser", source_ref: "https://fixture.invalid/review", body: "Sample browser contents" });
    const correction = fixture({ corrects: screen.id, source: "manual.correction", capture: { method: "manual" },
      t_start: "2026-11-08T10:00:01+08:00", body: "Sample corrected editor contents" });
    const note = fixture({ source: "manual.note", body: "🪴青".repeat(6500) });
    expect(ctx.db.ingest([screen, browser, correction, note]).accepted).toBe(4);
    type Row = { id: string; body: string; body_omitted?: boolean; body_truncated?: boolean; corrections?: Row[] };
    type Page = { records: Row[]; next_cursor: string | null };
    const projection = new Projection(ctx.db, Date.now());
    const input = { ids: [screen.id, browser.id, note.id], include_corrections: true };
    const options = { exclude_body_sources: ["mac.screen", "mac.browser"], max_body_chars: 5001 };
    const read = (args: Record<string, unknown>) => projection.read("records.get", args, 8000) as Page;
    const first = read({ ...input, ...options });
    expect(first.records.slice(0, 3)).toMatchObject([
      { id: screen.id, body: "", body_omitted: true },
      { id: screen.id, corrections: [{ id: correction.id, body: "", body_omitted: true }] },
      { id: browser.id, body: "", body_omitted: true },
    ]);
    expect(first.next_cursor).toBeTruthy();
    expect(() => read({ ...input, ...options, max_body_chars: 5002, cursor: first.next_cursor })).toThrow("cursor 无效");
    expect(() => read({ ...input, ...options, exclude_body_sources: ["mac.screen"], cursor: first.next_cursor })).toThrow("cursor 无效");
    for (const invalid of [{ exclude_body_sources: "mac.screen" }, { exclude_body_sources: [false] }, { max_body_chars: -1 }]) {
      expect(() => read({ ...input, ...invalid })).toThrow();
    }
    function notePages(args: Record<string, unknown>) {
      const rows: Row[] = [];
      let page = read(args);
      while (true) {
        rows.push(...page.records.filter(row => row.id === note.id));
        if (!page.next_cursor) return rows;
        page = read({ ...args, cursor: page.next_cursor });
      }
    }
    const truncated = notePages({ ...input, ...options });
    expect(truncated.length).toBeGreaterThan(1);
    expect(truncated.every(row => row.body_truncated === true)).toBe(true);
    expect(truncated.map(row => row.body).join("")).toBe("🪴青".repeat(2500) + "🪴");
    const full = notePages(input);
    expect(full.map(row => row.body).join("")).toBe(note.body);
    expect(full.every(row => row.body_truncated === undefined && row.body_omitted === undefined)).toBe(true);
  } finally { ctx.cleanup(); }
});

test("desktop admin exclusion withdraws the viewer's older projection and rejects an uploaded conversation summary replay", async () => {
  const hub = await runningHub();
  try {
    const admin = await hub.pair("admin", "windows"), viewer = await hub.pair("view"), phone = await hub.pair(), other = await hub.pair();
    const { agent } = await localClients(hub);
    const begin = hub.time() - 10 * 24 * 60 * minute;
    const date = localDateString(begin);
    const original = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:seed-notes", kind: "span",
      t_start: new Date(begin).toISOString(), t_end: new Date(begin + minute).toISOString(), body: "我：核对种子入库标签。", capture: { method: "asr" } });
    const neighbor = fixture({ ...original, id: ulid(), source_ref: "audio:seed-notes-part-two",
      t_start: new Date(begin + 2 * minute).toISOString(), t_end: new Date(begin + 3 * minute).toISOString() });
    const control = fixture({ ...original, id: ulid(), source_ref: "audio:unrelated-topic",
      t_start: new Date(begin + 60 * minute).toISOString(), t_end: new Date(begin + 61 * minute).toISOString() });
    expect((await phone.send("ingest", { records: [original, neighbor, control] })).body).toMatchObject({ accepted: 3 });
    const id = "inventory:seed";
    const saved = { title: "Seed inventory summary", summary: "Checked the seed inventory labels.", points: [], id: original.id, record_ids: [original.id, neighbor.id] };
    const upload = () => phone.send("conversations.put", { summarizing: true, summaries: [saved] });
    expect((await upload()).body).toEqual({ summary_max_points: 7, saved: [original.id], stale: [] });
    new DistillStore(hub.db).upsertDay({ date, detail: { summary: saved.summary, record_ids: [original.id], items: [{
      id, title: saved.title, description: saved.summary, t_start: original.t_start, t_end: original.t_end, active_seconds: 60,
      sources: [original.source], apps: [], project_id: null, record_ids: [original.id],
      evidence: [{ id: original.id, source: original.source, title: original.title, at: original.t_start }],
    }] } });
    const initial = await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 });
    expect(initial.status).toBe(200);
    expect(JSON.stringify(initial.body.changes)).toContain(saved.summary);
    await viewer.send("projection.ack", { cursor: initial.body.cursor, epoch: initial.body.epoch });
    const detail = () => viewer.send("conversations.detail", { record_id: original.id });
    expect((await detail()).body).toMatchObject({ summary: saved.summary });
    const selection = { date, id, record_ids: [original.id], t_start: original.t_start };
    for (const denied of [viewer, phone, agent]) expect((await denied.send("segment.exclude", selection)).status).toBe(403);
    expect(await admin.send("segment.exclude", selection)).toMatchObject({ status: 200, body: { excluded: 1, invalidation: {
      kind: "projection.invalidate", items: expect.arrayContaining([{ kind: "day", id: date }, { kind: "record_gone", id: original.id }]),
    } } });
    const reconnect = await viewer.send<ProjectionPage>("projection.pull", { cursor: initial.body.cursor, epoch: initial.body.epoch });
    expect(reconnect.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "day", id: date, data: expect.objectContaining({ detail: null }) }),
      expect.objectContaining({ kind: "record_gone", id: original.id, op: "delete" }),
    ]));
    expect(JSON.stringify(reconnect.body)).not.toContain(saved.summary);
    expect((await upload()).body).toEqual({ summary_max_points: 7, saved: [], stale: [original.id], excluded_record_ids: [original.id] });
    const partial = { ...saved, id: neighbor.id, record_ids: [neighbor.id] };
    expect((await phone.send("conversations.put", { summarizing: true, summaries: [partial] })).body)
      .toEqual({ summary_max_points: 7, saved: [], stale: [neighbor.id] });
    expect((await detail()).body).toMatchObject({ state: "excluded", summary: null,
      records: [{ body: original.body, id: original.id }, { id: neighbor.id }] });
    const pull = (receiver = phone, supports = true) =>
      receiver.send<ReturnType<HubDB["deviceChanges"]>>(
        "sync", { cursor: 0, summary_exclusions: supports, device: phone.device });
    const pending = await pull();
    expect(pending.body).toMatchObject({ changes: [{ id: original.id, seq: pending.body.cursor, kind: "summary_exclusion" }], more: false });
    for (const receiver of [other, viewer, admin]) expect((await pull(receiver)).body.changes).toEqual([]);
    expect((await pull(phone, false)).body.changes).toEqual([]);
    expect((await phone.send("sync.ack", { cursor: pending.body.cursor })).status).toBe(200);
    await hub.restart(); // Committed on the Hub while the phone was away, then replayed after a lost acknowledgment.
    expect((await pull()).body).toEqual(pending.body);
    expect((await phone.send("sync.ack", { cursor: pending.body.cursor, summary_exclusions: true })).status).toBe(200);
    expect((await phone.send("sync.ack", { cursor: pending.body.cursor, summary_exclusions: true })).status).toBe(200);
    expect((await pull()).body.changes).toEqual([]);
    const controlSummary = { ...saved, id: control.id, record_ids: [control.id] };
    expect((await phone.send("conversations.put", { summarizing: true, summaries: [controlSummary] })).body)
      .toEqual({ summary_max_points: 7, saved: [control.id], stale: [] });
    const privateCorrection = fixture({ device: admin.device!, source: "manual.correction", corrects: control.id,
      t_start: new Date(hub.time()).toISOString(), body: "Private fixture text", sensitivity: "private", capture: { method: "manual" } });
    expect(hub.db.ingest([privateCorrection]).accepted).toBe(1);
    expect((await phone.send("conversations.put", { summarizing: true, summaries: [controlSummary] })).body)
      .toEqual({ summary_max_points: 7, saved: [], stale: [control.id] });
    expect((await pull()).body.changes).toEqual([]);
    expect(await hub.admin("/v1/records/" + original.id, "DELETE")).toMatchObject({ status: 200 });
    expect((await pull()).body.changes).toEqual([{ seq: expect.any(Number), id: original.id, kind: "delete",
      source: original.source, source_ref: original.source_ref ?? null }]);
    expect((await phone.send("conversations.put", { summarizing: true, summaries: [partial] })).body)
      .toEqual({ summary_max_points: 7, saved: [neighbor.id], stale: [] });
  } finally { await hub.dispose(); }
});

test("Android replay carries an exclusion between live hubs before shared distillation can read the recording", async () => {
  const a = await runningHub(), b = await runningHub();
  try {
    const old = await a.pair(), phone = await b.pair();
    const audio = (topic: string, offset: number) => {
      const at = new Date(a.time() - offset * minute).toISOString();
      return fixture({ device: old.device!, source: "android.audio", source_ref: `audio:${topic}`, kind: "span",
        t_start: at, t_end: new Date(Date.parse(at) + minute).toISOString(), title: topic,
        body: `[${at.slice(11, 19)}] 我：${`${topic}，今天核对完了展览出库清单，明天一起交给罗老师。`.repeat(20)}`, capture: { method: "asr" } });
    };
    const withdrawn = audio("南瓜展品", 135), control = audio("玉米展品", 65);
    expect((await old.send("ingest", { records: [withdrawn, control] })).body.accepted).toBe(2);
    const source = new DistillStore(a.db);
    projectionWithdrawal(a.db.db, () => markDistillExclusions(source, new Set([withdrawn.id]), a.time()));
    const { body: page } = await old.send<ReturnType<HubDB["deviceChanges"]>>("sync", { cursor: 0, summary_exclusions: true });
    expect(page.changes).toMatchObject([{ id: withdrawn.id, kind: "summary_exclusion" }]);
    const records = [{ ...withdrawn, device: phone.device, distill_excluded: true }, { ...control, device: phone.device }];
    const correction = fixture({ device: phone.device!, source: "manual.correction", capture: { method: "manual" },
      corrects: withdrawn.id, t_start: new Date(b.time() - minute).toISOString(), body: "南瓜修正原文" });
    // Dispose of the first receipt. The first commit must already be safe before the retry.
    await phone.send("ingest", { records: [...records, { ...correction, distill_excluded: true }] });
    expect(excludedDistillRoot(b.db, withdrawn.id)).toBe(true);
    expect(b.db.stored(correction.id)?.body).toBe(correction.body);
    expect((await phone.send("ingest", { records })).body).toEqual({
      accepted: 0, duplicates: 2, summary_exclusions: true, rejected: [],
    });
    const prompts: Record<string, string[]> = {};
    const llm: LLM = { async complete<T>(request: Parameters<LLM["complete"]>[0]) {
      (prompts[request.task ?? "unknown"] ??= []).push(request.prompt);
      const data = request.task === "conversation_summary"
        ? { title: "Exhibit inventory", summary: "Checked the inventory.", points: [] }
        : { items: [] };
      return { ok: true, ms: 1, data: data as T };
    } };
    const now = b.time();
    const store = new DistillStore(b.db);
    store.setState("cursor_ms", now - 180 * minute);
    sliceStep(b.db, false, now, now - 180 * minute);
    await assignStep({ db: b.db, llm }, store, now);
    await conversationStep({ db: b.db, llm }, now);
    expect(prompts.assign?.join("\n")).toContain("玉米展品");
    expect(prompts.assign?.join("\n")).not.toContain("南瓜");
    expect(prompts.conversation_summary).toBeUndefined();
    expect(await (await b.admin(`/v1/records/${withdrawn.id}`)).json()).toMatchObject({
      id: withdrawn.id, sensitivity: "normal",
    });
    expect(b.db.stored(withdrawn.id)?.body).toBe(withdrawn.body);

  } finally { await b.dispose(); await a.dispose(); }
});

test("fresh Android identity can recover old audio notices and delete its old uploads only with authenticated per-hub key continuity", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), other = await hub.pair("view", "android");
    const audio = (device: string, name: string) => fixture({ device, source: "android.audio", source_ref: `audio:${name}`,
      t_start: new Date(hub.time() - minute).toISOString(), body: name, capture: { method: "asr" } });
    const withdrawn = audio(phone.device!, "Greenhouse log"), deleted = audio(phone.device!, "Wetland log");
    const otherAudio = audio(other.device!, "Forest log"), control = audio(phone.device!, "Museum log");
    expect((await phone.send("ingest", { records: [withdrawn, deleted, control] })).body.accepted).toBe(3);
    expect((await other.send("ingest", { records: [otherAudio] })).body.accepted).toBe(1);
    expect((await hub.settings("/" + phone.device, "DELETE")).status).toBe(200);
    expect((await hub.admin(`/v1/records/${deleted.id}`, "DELETE")).status).toBe(200);
    await hub.restart();
    const invite = await hub.invite("collect");
    const repaired = await DeviceClient.fromInvite(invite, hub.lan);
    const pairing = await repaired.pairingBody(invite);
    const proofContext = await suite.createSenderContext({ recipientPublicKey: repaired.hub, senderKey: phone.keys,
      info: utf8("tacit-android-audio-continuity-v1") });
    const proof = {
      v: 1,
      pk: Buffer.from(await suite.kem.serializePublicKey(phone.keys.publicKey)).toString("base64url"),
      enc: Buffer.from(proofContext.enc).toString("base64url"),
      ct: Buffer.from(await proofContext.seal(new Uint8Array(), utf8(invite.code + ":" + pairing.device_pk))).toString("base64url"),
    };
    const joined = await repaired.send<{ device_id: string }>("pair", { ...pairing, audio_continuity: proof });
    expect(joined).toMatchObject({ status: 200, body: { role: "collect" } });
    repaired.device = joined.body.device_id;
    expect(repaired.device).not.toBe(phone.device);
    await expect(phone.send("sync", { cursor: 0 })).rejects.toMatchObject({ status: 401 });
    const retiredCredential = new DeviceClient(repaired.hub, phone.keys, hub.lan);
    retiredCredential.device = repaired.device;
    await expect(retiredCredential.send("sync", { cursor: 0 })).rejects.toMatchObject({ status: 401 });
    const unrelatedInvite = await hub.invite("collect");
    const unrelated = await DeviceClient.fromInvite(unrelatedInvite, hub.lan);
    const copied = await unrelated.send<{ device_id: string }>("pair", {
      ...await unrelated.pairingBody(unrelatedInvite), audio_continuity: proof,
    });
    expect(copied.status).toBe(200);
    unrelated.device = copied.body.device_id;
    expect((await repaired.send("ingest", { records: [{ ...withdrawn, device: repaired.device }] })).body.duplicates).toBe(1);
    await other.send("ingest", { records: [{ ...control, device: other.device, distill_excluded: true }] });
    expect(excludedDistillRoot(hub.db, control.id)).toBe(false);

    const store = new DistillStore(hub.db);
    projectionWithdrawal(hub.db.db, () => markDistillExclusions(store, new Set([withdrawn.id, otherAudio.id]), hub.time()));
    const summary = { id: withdrawn.id, record_ids: [withdrawn.id], title: "Greenhouse", summary: "Greenhouse log.", points: [] };
    const read = (client: DeviceClient) => client.send("conversations.put", { summarizing: false, summaries: [summary], device: phone.device });
    expect((await read(repaired)).body).toEqual({ summary_max_points: 7, saved: [], stale: [withdrawn.id], excluded_record_ids: [withdrawn.id] });
    expect((await read(other)).body).toEqual({ summary_max_points: 7, saved: [], stale: [withdrawn.id] });
    const pull = (client: DeviceClient) => client.send<ReturnType<HubDB["deviceChanges"]>>("sync", {
      cursor: 0, summary_exclusions: true, device: phone.device,
    });
    const page = (await pull(repaired)).body;
    expect(page.changes).toMatchObject([{ id: withdrawn.id, kind: "summary_exclusion" }, { id: deleted.id, kind: "delete" }]);
    expect((await pull(repaired)).body).toEqual(page);
    const ack = { cursor: page.cursor, summary_exclusions: true };
    await repaired.send("sync.ack", ack);
    await repaired.send("sync.ack", ack);
    expect((await pull(repaired)).body.changes).toEqual([]);
    expect((await pull(other)).body.changes).toMatchObject([{ id: otherAudio.id, kind: "summary_exclusion" }]);
    expect((await pull(unrelated)).body.changes).toEqual([]);
    expect((await read(unrelated)).body).toEqual({ summary_max_points: 7, saved: [], stale: [withdrawn.id] });
    expect((await other.send("delete", { ids: [withdrawn.id], device: phone.device })).body.deleted).toBe(0);
    expect((await repaired.send("records.get", { id: withdrawn.id })).status).toBe(403);
    expect(hub.db.stored(withdrawn.id)?.device).toBe(phone.device!);
    // An exclusion learned from another hub merges into the copy this phone sent under its first identity.
    const replay = { ...control, device: repaired.device, distill_excluded: true };
    expect((await repaired.send("ingest", { records: [replay] })).body).toMatchObject({ duplicates: 1, summary_exclusions: true });
    expect(excludedDistillRoot(hub.db, control.id)).toBe(true);
    // Deleting on the phone after re-pairing reaches what it uploaded under its first identity, and only that.
    const remoteDeletes = () => hub.db.db.prepare("SELECT count(*) AS n FROM security_audit WHERE action='remote.delete'").get();
    const before = remoteDeletes();
    expect((await unrelated.send("delete", { ids: [control.id] })).body.deleted).toBe(0);
    expect((await other.send("delete", { ids: [control.id] })).body.deleted).toBe(0);
    expect((await repaired.send("delete", { ids: [otherAudio.id] })).body.deleted).toBe(0);
    expect((await repaired.send("delete", { ids: [control.id] })).body.deleted).toBe(1);
    expect(hub.db.stored(control.id)).toBeNull();
    expect(hub.db.stored(otherAudio.id)?.device).toBe(other.device!);
    expect(remoteDeletes()).toEqual(before);
  } finally { await hub.dispose(); }
});

test("capable Android sync pages preexisting exclusion marks and finds new marks after acknowledgment", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair(), other = await hub.pair();
    const recording = (device: string, i: number) => fixture({ device, source: "android.audio", source_ref: `audio:archive:${i}`,
      body: "我：夹具原话。", capture: { method: "asr" } });
    const archived = Array.from({ length: 202 }, (_, i) => recording(phone.device!, i));
    const later = recording(phone.device!, 202), unrelated = recording(other.device!, 203);
    expect(hub.db.ingest([...archived, later, unrelated]).accepted).toBe(204);
    const store = new DistillStore(hub.db);
    for (const r of [...archived, unrelated]) store.setState("distill_excluded:" + r.id, true);
    const pull = (cursor: number) => phone.send<{ changes: { kind: string; id: string }[]; cursor: number; more: boolean }>(
      "sync", { cursor, summary_exclusions: true });
    const ack = (cursor: number) => phone.send("sync.ack", { cursor, summary_exclusions: true });
    const first = (await pull(0)).body;
    expect(first.more).toBe(true);
    expect(first.changes).toHaveLength(200);
    expect((await ack(first.cursor)).status).toBe(200);
    const second = (await pull(first.cursor)).body;
    expect(second.more).toBe(false);
    expect([...first.changes, ...second.changes].every(change => change.kind === "summary_exclusion")).toBe(true);
    expect([...first.changes, ...second.changes].map(change => change.id).sort()).toEqual(archived.map(r => r.id).sort());
    expect((await ack(second.cursor)).status).toBe(200);
    store.setState("distill_excluded:" + later.id, true);
    expect((await pull(0)).body.changes).toMatchObject([{ kind: "summary_exclusion", id: later.id }]);
  } finally { await hub.dispose(); }
});

test("v15 升级 v16，旧查看设备迁为 view、Android 保持 collect，验证后移除备份", () => {
  const hub = setup();
  try {
    removeDeviceRoleSchema(hub.db.db);
    const sql = hub.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,viewer) VALUES(?,?,?,?,?,?,?)");
    const at = new Date().toISOString();
    sql.run("android-testaaaa", "合成手机", "android", Buffer.alloc(32), at, at, 0);
    sql.run("mac-testaaaa", "合成电脑", "mac", Buffer.alloc(32), at, at, 1);
    hub.db.db.pragma("user_version=15");
    hub.db.close();
    const migrated = new HubDB(hub.file, hub.config.dbKey);
    try {
      expect(migrated.db.pragma("user_version", { simple: true })).toBe(19);
      expect(migrated.db.prepare("SELECT id,role FROM devices ORDER BY id").all()).toEqual([
        { id: "android-testaaaa", role: "collect" }, { id: "mac-testaaaa", role: "view" },
      ]);
      expect(existsSync(hub.file + ".migration-v15.bak")).toBe(false);
      expect(() => migrated.db.prepare("UPDATE devices SET role='owner'").run()).toThrow();
    } finally { migrated.close(); }
  } finally { hub.cleanup(); }
});

test("角色矩阵覆盖设备写入、投影、原文、AI、状态、编辑、删除和管理", () => {
  const roles: DeviceRole[] = ["collect", "view", "admin", "agent"];
  const groups: [string[], DeviceRole[]][] = [
    [["ingest", "delete", "sync.ack", "audio.lines", "conversations.put", "collector.status", "relay", "operations.publish", "leave"], ["collect", "view", "admin"]],
    [["projection.pull", "projection.ack", "events.subscribe"], ["view", "admin", "agent"]],
    [["records.get", "records.list", "history.segments", "conversations.detail", "timeline.query", "days.active", "timeline.catch-up", "timeline.organize-now", "timeline.organize-status"], ["view", "admin"]],
    // 回归（2026-11-24）：查看设备经 agent.* 能读到私密原文。
    [["agent.now", "agent.get", "agent.search", "agent.append", "agent.audit_sync"], ["admin", "agent"]],
    [["status.get", "diagnostics.get"], ["view", "admin"]],
    [["records.create", "segment.correct", "facts.update", "pending.resolve", "distill.request"], ["admin"]],
    [["segment.delete", "project.remove", "privacy.forget.preview", "privacy.forget"], ["admin"]],
    [["history.import.begin", "history.import.batch", "history.import.status", "history.import.finish", "history.import.changes", "history.import.verify"], ["admin"]],
    [["agent.enroll", "devices.rename", "devices.role.update", "settings.models", "runtime.calls", "audit.list", "audio.settings.put"], ["admin"]],
  ];
  for (const [ops, allowed] of groups) for (const op of ops) for (const role of roles) {
    expect(operationAccess(role, op)).toBe(allowed.includes(role) ? "allow" : "deny");
  }
  expect(operationAccess("admin", "invalid")).toBe("unknown");
});

test("查看设备打开今天时能请后台补整理今天：只认今天，每台 30 分钟最多一次，其他整理请求仍只给管理设备", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view"), second = await hub.pair("view"), phone = await hub.pair();
    type Reply = { request: { id: string; status: string } | null };
    // Requests carry the hub's test clock, which moves ahead of real time below.
    const catchUp = (client: typeof viewer, date: unknown = localDateString(hub.time())) =>
      client.send<Reply>("timeline.catch-up", { date }, { ts: new Date(hub.time()).toISOString() });
    const requests = () => new DistillRequests(hub.db).list();
    const today = localDateString(hub.time());

    const first = await catchUp(viewer);
    expect(first).toMatchObject({ status: 200, body: { request: { status: "queued" } } });
    const id = first.body.request!.id;
    expect(requests()).toEqual([expect.objectContaining({ id, kind: "regen_days", from: today, to: today, status: "queued" })]);
    // The same phone again within 30 minutes, another day, or a malformed date queue nothing.
    expect((await catchUp(viewer)).body).toEqual({ request: null });
    expect((await catchUp(second, localDateString(localDayStartAt(hub.time(), -1)))).body).toEqual({ request: null });
    expect((await catchUp(second, "2026-13-40")).status).toBe(400);
    // A second phone joins the queued request instead of adding another.
    expect((await catchUp(second)).body).toEqual({ request: { id, status: "queued" } });
    expect(requests()).toHaveLength(1);
    // Collect-only phones cannot ask; view phones still cannot send any other distill request.
    expect((await catchUp(phone)).status).toBe(403);
    expect((await viewer.send("distill.request", { kind: "regen_days", from: today, to: today })).status).toBe(403);

    new DistillRequests(hub.db).finish(id, undefined, hub.time());
    hub.advance(30 * minute);
    const again = await catchUp(viewer);
    expect(again.body.request).toMatchObject({ status: "queued" });
    expect(again.body.request!.id).not.toBe(id);
  } finally { await hub.dispose(); }
});

test("查看设备能发现在整理：和 Mac 按钮同一个请求，重复点或第二台手机拿回已有请求，只采集的设备不能发", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view"), second = await hub.pair("view"), phone = await hub.pair();
    type Reply = { request: { id: string; kind: string; status: string; created_at: string }; already_organizing: boolean; cooldown: unknown };
    const organize = (client: typeof viewer, body: Record<string, unknown> = {}) =>
      client.send<Reply>("timeline.organize-now", body, { ts: new Date(hub.time()).toISOString() });
    const requests = () => new DistillRequests(hub.db).list();
    const today = localDateString(hub.time());

    const first = await organize(viewer);
    expect(first).toMatchObject({ status: 202, body: { request: { kind: "organize_now", status: "queued" }, already_organizing: false, cooldown: null } });
    const id = first.body.request.id;
    expect(requests()).toEqual([expect.objectContaining({ id, kind: "organize_now", from: today, to: today })]);
    // A newer phone may add fields; they are ignored instead of hiding the action behind a 400.
    expect(await organize(viewer)).toMatchObject({ status: 200, body: { request: { id }, already_organizing: true } });
    expect(await organize(second, { extra: true })).toMatchObject({ status: 200, body: { request: { id }, already_organizing: true } });
    expect(requests()).toHaveLength(1);
    expect((await organize(phone)).status).toBe(403);

    // 2026-12-14 用户报告：手机上点了只转两分钟就回到原样。手机按编号跟着这次请求，直到做完。
    const status = (client: typeof viewer, request: unknown) =>
      client.send<{ request: Record<string, unknown> | null; cooldown?: unknown }>("timeline.organize-status", { request }, { ts: new Date(hub.time()).toISOString() });
    expect(await status(viewer, id)).toMatchObject({ status: 200, body: { request: { id, status: "queued" }, cooldown: null } });
    const queue = new DistillRequests(hub.db);
    queue.noteUnfinishedDrafts(id, 2);
    queue.finish(id, undefined, hub.time());
    expect((await status(second, id)).body.request).toEqual({ id, status: "done", created_at: first.body.request.created_at, unfinished_drafts: 2 });
    const other = queue.create({ kind: "regen_days", from: today, to: today }, hub.time()).request.id;
    expect((await status(viewer, other)).body).toEqual({ request: null });
    expect((await status(viewer, 7)).status).toBe(400);
    expect((await status(phone, id)).status).toBe(403);
  } finally { await hub.dispose(); }
});

test("直连协商全量文字，旧设备仍收原窗口，往年草稿和后补的旧记录按版本增量同步", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), desktop = await hub.pair("view"), collector = await hub.pair("collect", "android");
    const records = phoneHistory.records.map(row => fixture(row as Parameters<typeof fixture>[0]));
    expect(hub.db.ingest(records).accepted).toBe(records.length);
    const pull = { cursor: 0, window_days: 30 };
    const legacy = await phone.send("projection.pull", pull);
    expect(legacy.body).not.toHaveProperty("shared_history");
    expect(JSON.stringify(legacy.body)).not.toContain(records[0]!.body);
    const modern = await phone.send("projection.pull", { ...pull, shared_history: 1 });
    expect(modern.body.shared_history).toBe(phoneHistory.history.capability);
    const epoch = modern.body.epoch;
    const request = { kind: "records", epoch, since: 0, limit: 2 };
    for (const device of [collector, desktop]) expect((await device.send("history.shared", request)).status).toBe(403);
    expect((await phone.send("history.shared", { ...request, include_private: true })).status).toBe(403);
    const list = async (extra: object = {}) => {
      const records: unknown[] = [];
      let cursor: unknown, through: unknown;
      do {
        const page = await phone.send("history.shared", { ...request, ...extra, cursor });
        expect(page.status).toBe(200);
        records.push(...page.body.records as unknown[]);
        cursor = page.body.next_cursor;
        through = page.body.through;
      } while (cursor);
      return { records, through };
    };
    const first = await list();
    expect(first.records).toHaveLength(3);
    expect(first.records).toContainEqual(phoneHistory.history.header);
    expect(JSON.stringify(first.records)).not.toContain(records[4]!.id);
    expect(JSON.stringify(first.records)).not.toContain("body");
    expect((await list({ since: first.through })).records).toEqual([]);
    const late = fixture({ source: "manual.note", t_start: "2025-02-21T09:15:00Z" });
    hub.db.ingest([late]);
    expect((await list({ since: first.through })).records).toMatchObject([{ id: late.id, version_id: late.id }]);
    const days = await phone.send("history.shared", { kind: "days", epoch, before: "2025-03-05", limit: 1 });
    expect(days.status).toBe(200);
    expect(days.body.days).toMatchObject([{ date: phoneHistory.history.day.date,
      drafts: [{ excerpt: records[1]!.body, record_ids: [records[0]!.id] }] }]);
    expect(days.body.next_cursor).toBe("2025-03-01");
    const next = await phone.send("history.shared", { kind: "days", epoch, before: days.body.next_cursor });
    expect(next.body.days).toMatchObject([{ date: "2025-02-21" }]);
    expect(JSON.stringify(next.body)).not.toContain(records[4]!.body);
    expect((await phone.send("history.shared", { ...request, epoch: 99999 })).status).toBe(409);
    expect((await phone.send("history.shared", { ...request, cursor: "bad" })).status).toBe(400);
  } finally { await hub.dispose(); }
});

test("管理共享记录只能按确认的原文纠错、标重点或删除，晚到的修改不会复活", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    const root = fixture({ ...shared.record, capture: { method: "manual" } });
    const hidden = fixture({ source: "manual.note", sensitivity: "private" }), screen = fixture();
    expect(hub.db.ingest([root, hidden, screen]).accepted).toBe(3);
    const change = (grant: object) => hub.settings("/" + phone.device + "/role", "PUT", grant);
    const revision = async () => (await phone.send("relay", {})).body.shared_revision;
    const command = (action: string, extra: object = {}) => ({ mutation_id: ulid(), action,
      record_id: root.id, version_id: root.id, ...extra });
    let access: unknown = 1;
    const send = (body: object) => phone.send("shared.write", { shared_revision: access, ...body });
    const correction = command("record.correct", { text: shared.correction });
    expect((await send(correction)).status).toBe(403);
    expect((await change(shared.grant)).status).toBe(200);
    access = await revision();
    for (const action of ["record.correct", "record.delete", "quote-marks.set"]) {
      const extra = action === "record.correct" ? { text: shared.newer } :
        action === "quote-marks.set" ? { marked: true, start: 0, end: 1 } : {};
      expect((await send(command(action, { record_id: hidden.id, version_id: hidden.id, ...extra }))).status).toBe(404);
    }
    expect((await send(command("record.correct", { record_id: screen.id, version_id: screen.id, text: shared.newer }))).status).toBe(403);
    expect((await send({ ...correction, source: "mac.audio" })).status).toBe(400);
    expect((await send(command("devices.remove"))).status).toBe(400);
    const quote = { start: 0, end: 2, record_id: root.id, version_id: root.id };
    expect((await send(command("quote-marks.set", { ...quote, marked: true }))).status).toBe(200);
    expect((await phone.send("quote-marks.selection", quote)).body.marked).toBe(true);
    expect((await send(command("quote-marks.set", { ...quote, marked: false }))).status).toBe(200);
    expect((await phone.send("quote-marks.selection", quote)).body.marked).toBe(false);
    expect((await send(correction)).status).toBe(200);
    expect((await send(correction)).status).toBe(200);
    expect(hub.db.get(root.id)?.corrections.length).toBe(1);
    expect(hub.db.stored(root.id)?.body).toBe(root.body);
    const current = hub.db.effective(root.id)!;
    expect(current).toMatchObject({ body: shared.correction, corrects: root.id, device: phone.device, title: root.title });
    expect((await send(command("record.correct", { text: shared.newer }))).status).toBe(409);
    expect((await send(command("record.delete"))).status).toBe(409);
    expect((await send(command("quote-marks.set", { ...quote, marked: true }))).status).toBe(409);
    const deletion = command("record.delete", { version_id: current.id });
    expect((await change(shared.revoke)).status).toBe(200);
    expect((await send(deletion)).status).toBe(403);
    const indirect = fixture({ source: "manual.correction", body: shared.newer, device: phone.device!, corrects: current.id });
    expect((await phone.send("ingest", { records: [indirect] })).body).toMatchObject({ accepted: 0, rejected: [{ index: 0 }] });
    expect((await phone.send("delete", { ids: [current.id] })).body.deleted).toBe(0);
    expect(hub.db.effective(root.id)?.body).toBe(shared.correction);
    expect((await change(shared.grant)).status).toBe(200);
    expect((await send(deletion)).status).toBe(403);
    access = await revision();
    expect((await send(deletion)).status).toBe(200);
    expect((await send(deletion)).status).toBe(200);
    expect((await send(command("record.correct", { text: shared.newer, version_id: current.id }))).status).toBe(404);
    expect(hub.db.get(root.id)).toBeNull();
    expect(hub.db.get(current.id)).toBeNull();
    expect(hub.db.get(hidden.id)?.body).toBe(hidden.body);
    expect(hub.db.db.prepare("SELECT COUNT(*) AS n FROM security_audit WHERE action='remote.delete' AND actor_device=?").get(phone.device)).toMatchObject({ n: 1 });
  } finally { await hub.dispose(); }
});

test("withdrawals reissue the still-readable history version without moving the ingest checkpoint", () => {
  const ctx = setup();
  try {
    const db = ctx.db, projection = new Projection(db, Date.now());
    const page: ProjectionPage = { epoch: 1, cursor: 0, reset: false, more: false, changes: [], server_time: new Date().toISOString() };
    const root = fixture({ source: "manual.note", body: "Blue tray" });
    const edit = fixture({ source: "manual.correction", corrects: root.id, body: "Amber tray", t_start: "2026-11-09T12:00:00Z" });
    const older = fixture({ ...edit, id: ulid(), body: "Green tray", t_start: "2026-11-09T11:00:00Z" });
    let since = 0;
    function sync(visible?: typeof root) {
      const history = projection.desktopHistory({ since }, page, 8192)!;
      const phone = projection.sharedHistory({ kind: "records", epoch: 1, since });
      const expected = visible ? [{ id: root.id, version_id: visible.id }] : [];
      expect(history.records).toMatchObject(visible ? [{ ...expected[0], body: visible.body }] : []);
      expect(phone).toMatchObject({ records: expected, through: history.through, next_cursor: null });
      since = history.through;
      expect(projection.desktopHistory({ since }, page, 8192)!.records).toEqual([]);
    }
    expect(db.ingest([root, edit]).accepted).toBe(2);
    sync(edit);
    const catalog = () => db.db.prepare("SELECT seq,record_id,text_hash FROM record_ingest_seq ORDER BY seq").all();
    const original = catalog();
    sliceStep(db);
    sync(edit);
    expect(catalog()).toEqual(original);
    expect(db.ingest([older]).accepted).toBe(1);
    sync(edit);
    db.delete(edit.id);
    sync(older);
    db.delete(older.id);
    sync(root);
    projectionWithdrawal(db.db, () => markDistillExclusions(new DistillStore(db), new Set([root.id]), Date.now()));
    sync(root);
    expect(catalog()).toEqual(original.slice(0, 1));
    const hidden = fixture({ ...edit, id: ulid(), sensitivity: "private", body: "Do not share" });
    expect(db.ingest([hidden]).accepted).toBe(1);
    sliceStep(db);
    sync();
    expect(projection.desktopHistory({}, page, 8192)!.records).toEqual([]);
    db.delete(root.id);
    sync();
    expect(catalog()).toEqual([]);
  } finally { ctx.cleanup(); }
});

test("a v19 upgrade repairs surviving withdrawals once and keeps the current history page bounded", () => {
  const ctx = setup();
  try {
    const originals = ["Elm", "Iris", "Moss"].map(body => fixture({ source: "manual.note", body }));
    const edit = fixture({ source: "manual.correction", corrects: originals[0]!.id, body: "Oak" });
    expect(ctx.db.ingest([...originals, edit]).accepted).toBe(4);
    ctx.db.delete(edit.id);
    // Simulate the old on-disk catalog and a viewer that acknowledged the edit.
    ctx.db.db.exec("DROP INDEX record_history_reissued; ALTER TABLE record_ingest_seq DROP COLUMN history_seq");
    const open = () => {
      ctx.db.close();
      ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    };
    const read = (since: number, cursor?: string) => new Projection(ctx.db, Date.now())
      .desktopHistory({ since, cursor, limit: 1 }, { epoch: 1, cursor: 0, reset: false, more: false,
        changes: [], server_time: new Date().toISOString() }, 8192)!;
    open();
    const repaired = read(4);
    expect(repaired.records).toMatchObject([{ id: originals[0]!.id, body: "Elm" }]);
    expect(repaired.next_cursor).toBeNull();
    open();
    expect(read(repaired.through).through).toBe(repaired.through);
    const first = read(0);
    expect(first.next_cursor).toBeTruthy();
    projectionWithdrawal(ctx.db.db, () => markDistillExclusions(new DistillStore(ctx.db), new Set([originals[1]!.id]), Date.now()));
    const last = read(0, first.next_cursor!);
    expect(last).toMatchObject({ through: first.through, next_cursor: null, records: [{ body: "Moss" }] });
    expect(read(last.through)).toMatchObject({ next_cursor: null, records: [{ body: "Iris" }] });
  } finally { ctx.cleanup(); }
});

test("desktop history never loads omitted bodies or superseded root text", () => {
  const ctx = setup();
  try {
    const screen = fixture({ title: "Window", body: "x".repeat(96 * 1024) });
    const browser = fixture({ source: "windows.browser", source_ref: "browser:fixture", title: "Page", body: "y".repeat(96 * 1024) });
    const note = fixture({ source: "manual.note", title: "Garden", body: "Discarded draft" });
    const edit = (id: string, body: string) => fixture({ corrects: id, source: "manual.correction", body,
      title: "Correction", t_start: "2026-11-08T10:00:01+08:00", capture: { method: "manual" } });
    const pageEdit = edit(browser.id, "Hidden correction");
    const noteEdit = edit(note.id, "Water on Friday");
    const result = ctx.db.ingest([screen, browser, note, pageEdit, noteEdit]);
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toBe(5);
    const full = spyOn(ctx.db, "stored");
    try {
      const page: ProjectionPage = { epoch: 1, cursor: 0, reset: false, more: false,
        changes: [], server_time: new Date().toISOString() };
      const history = new Projection(ctx.db, Date.now()).desktopHistory({}, page, 4096)!;
      expect(history.next_cursor).toBeNull();
      const header = (r: typeof screen) => ({ id: r.id, source: r.source, device: r.device, title: r.title,
        kind: r.kind, t_start: r.t_start, t_end: null, sensitivity: "normal" });
      expect(history.records).toEqual([
        { ...header(note), version_id: noteEdit.id, body: noteEdit.body },
        { ...header(browser), version_id: pageEdit.id, body_expired: true },
        { ...header(screen), version_id: screen.id, body_expired: true },
      ]);
      for (const row of [screen, browser, pageEdit, note]) expect(full).not.toHaveBeenCalledWith(row.id);
    } finally { full.mockRestore(); }
  } finally { ctx.cleanup(); }
});

test.each(["windows", "mac"])("desktop %s receives only public text via a resumable authorized pull", async platform => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("admin", platform);
    const root = fixture({ ...desktop.original, capture: { method: "manual" } });
    const hidden = fixture({ id: desktop.private.id, sensitivity: "private", body: desktop.private.body });
    const monitor = fixture({ body: "不离开屏幕", context: { url: "https://example.invalid/hidden" } });
    const browser = fixture({ source: "windows.browser", source_ref: "browser:fiction", body: "不离开浏览器" });
    const correction = fixture({ source: "manual.correction", corrects: root.id, body: desktop.correction });
    expect(hub.db.ingest([root, hidden, monitor, browser, correction]).rejected).toEqual([]);
    const read = async (request: object) => {
      const page = await viewer.send("projection.pull", { cursor: 0, desktop_history: request });
      expect(page.status).toBe(200);
      return page.body.desktop_history as { records: typeof desktop.original[]; through: number; next_cursor: string | null };
    };
    const first = await read({ limit: 1 });
    expect(first.records.length).toBe(1);
    expect(first.next_cursor).toBeTruthy();
    const lagged = fixture({ source: "manual.note", t_start: "2025-01-01T01:00:00Z" });
    hub.db.ingest([lagged]);
    const next = await read({ cursor: first.next_cursor, limit: desktop.pageLimit });
    const records = [...first.records, ...next.records];
    expect(next.through).toBe(first.through);
    expect(next.next_cursor).toBeNull();
    expect(records.map(r => r.id).sort()).toEqual([root.id, monitor.id, browser.id].sort());
    expect(records.find(r => r.id === root.id)).toMatchObject({ body: desktop.correction, version_id: correction.id });
    for (const text of [desktop.private.body, monitor.body, browser.body, "example.invalid", root.body]) {
      expect(JSON.stringify(records)).not.toContain(text);
    }
    expect((await read({ since: next.through })).records.map(r => r.id)).toEqual([lagged.id]);
    expect((await viewer.send("projection.pull", { cursor: 0 })).body.desktop_history).toBeUndefined();
    const phone = await hub.pair();
    expect((await phone.send("projection.pull", { cursor: 0, desktop_history: {} })).body.desktop_history).toBeUndefined();
  } finally { await hub.dispose(); }
});

test("the desktop replay fixture follows a real correction, duplicate notice and later deletion", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("admin", "windows");
    const root = fixture({ ...desktop.original, capture: { method: "manual" } });
    const edit = fixture({ source: "manual.correction", corrects: root.id, body: desktop.correction,
      id: replay.corrected.desktop_history.records[0].version_id, t_start: "2026-11-30T10:29:00Z" });
    const pull = async (cursor: number, since: number) => {
      const response = await viewer.send("projection.pull", { cursor, epoch: 1, desktop_history: { since } });
      expect(response.status).toBe(200);
      return response.body as typeof replay.corrected;
    };
    const notice = (cursor: number) => {
      const raw = projectionInvalidationSince(hub.db.db, cursor);
      if (raw.kind !== "projection.invalidate") throw Error("unexpected reset");
      return { ...raw, items: raw.items.filter(i => i.kind === "record_gone") };
    };
    expect(hub.db.ingest([root]).accepted).toBe(1);
    const before = await pull(0, 0);
    expect(before.desktop_history).toEqual(replay.initial.desktop_history);
    expect(hub.db.ingest([edit]).accepted).toBe(1);
    // Queue the withdrawal now and deliver it after the pull. Creating it
    // after the HTTP response can include a newer, unrelated day refresh.
    const late = notice(before.cursor);
    const page = await pull(before.cursor, before.desktop_history.through);
    expect(page.desktop_history).toEqual(replay.corrected.desktop_history);
    const withdrawals = page.changes.filter(c => c.kind === "record_gone");
    expect(withdrawals.map(c => c.id)).toEqual(replay.corrected.changes.map(c => c.id));
    expect(replay.late.items).toEqual(late.items);
    expect(replay.late.to_seq).toBe(replay.corrected.cursor);
    expect(late.to_seq).toBeGreaterThanOrEqual(Math.max(...withdrawals.map(c => c.seq)));
    expect(late.to_seq).toBeLessThanOrEqual(page.cursor);
    expect((await pull(page.cursor, page.desktop_history.through)).desktop_history).toEqual(replay.after.desktop_history);
    // A lost acknowledgement can cause a later notice to mix old and new IDs.
    const other = fixture({ ...desktop.original, id: replay.next.changes[0].id, body: "领取指示牌", capture: { method: "manual" } });
    expect(hub.db.ingest([other]).accepted).toBe(1);
    expect(hub.db.delete(other.id)).toBeTrue();
    const mixed = notice(before.cursor);
    expect(replay.mixed.items).toEqual(mixed.items);
    expect(mixed.to_seq).toBeGreaterThan(page.cursor);
    // The next pull can include work queued after the notice was formed.
    touchProjectionDay(hub.db.db, root.t_start.slice(0, 10));
    const next = await pull(page.cursor, page.desktop_history.through);
    expect(next.cursor).toBeGreaterThan(mixed.to_seq);
    expect(next.changes.find(c => c.kind === "record_gone")?.seq).toBe(mixed.to_seq);
    expect(next.changes.filter(c => c.kind === "record_gone").map(c => c.id))
      .toEqual(replay.next.changes.map(c => c.id));
    expect(next.desktop_history).toEqual(replay.next.desktop_history);
    const checked = await pull(next.cursor, before.desktop_history.through);
    expect(checked.desktop_history).toEqual(replay.recheck.desktop_history);
    expect(hub.db.delete(root.id)).toBeTrue();
    const gone = notice(next.cursor);
    expect(replay.gone.items).toEqual(gone.items);
    expect(gone.to_seq).toBeGreaterThan(next.cursor);
    const end = await pull(next.cursor, next.desktop_history.through);
    expect(end.changes.filter(c => c.kind === "record_gone").map(c => c.id))
      .toEqual(replay.end.changes.map(c => c.id));
    expect(end.desktop_history).toEqual(replay.end.desktop_history);
  } finally { await hub.dispose(); }
});

test.each(["windows", "mac"])("desktop %s rejects a stale or missing edit and delete precondition", async platform => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("admin", platform);
    const other = await hub.pair("admin", platform === "windows" ? "mac" : "windows");
    const root = fixture({ ...desktop.original, capture: { method: "manual" } });
    hub.db.ingest([root]);
    expect((await viewer.send("projection.pull", { cursor: 0 })).body.write_guard).toBe(true);
    const edit = (device: string, body: string) => fixture({
      device, body, source: "manual.correction", corrects: root.id, capture: { method: "manual" },
    });
    const newer = edit(other.device!, desktop.correction);
    expect((await other.send("records.create", { ...newer, expected_version_id: root.id })).body.accepted).toBe(1);
    for (const [precondition, status] of [[{}, 428], [{ expected_version_id: root.id }, 409]] as const) {
      expect((await viewer.send("records.create", { ...edit(viewer.device!, desktop.stale), ...precondition })).status).toBe(status);
      expect((await viewer.send("delete", { ids: [root.id], ...precondition })).status).toBe(status);
      expect(hub.db.effective(root.id)?.id).toBe(newer.id);
    }
    expect((await viewer.send("delete", { ids: [root.id], expected_version_id: newer.id })).body.deleted).toBe(2);
    expect(hub.db.effective(root.id)).toBeNull();
  } finally { await hub.dispose(); }
});

test("手机改完原文，Mac 仍开着的旧编辑框和删除确认不能覆盖它", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), mac = await hub.pair("admin", "mac");
    const root = fixture({ ...shared.record, capture: { method: "manual" } });
    hub.db.ingest([root]);
    await hub.settings("/" + phone.device + "/role", "PUT", shared.grant);
    const { shared_revision } = (await phone.send("relay", {})).body;
    expect((await phone.send("shared.write", { shared_revision, action: "record.correct", mutation_id: ulid(),
      record_id: root.id, version_id: root.id, text: shared.correction })).status).toBe(200);
    const newer = hub.db.effective(root.id)!;
    const edit = fixture({ device: mac.device!, source: "manual.correction", corrects: root.id, body: shared.newer,
      capture: { method: "manual" } });
    const path = "/v1/records/" + root.id;
    expect((await hub.admin("/v1/records?expected_version_id=" + root.id, "POST", edit)).status).toBe(409);
    expect((await hub.admin(path + "?expected_version_id=" + root.id, "DELETE")).status).toBe(409);
    expect((await mac.send("records.create", { ...edit, expected_version_id: root.id })).status).toBe(409);
    expect((await mac.send("delete", { ids: [root.id], expected_version_id: root.id })).status).toBe(409);
    expect((await phone.send("delete", { ids: [root.id], expected_version_id: root.id })).status).toBe(403);
    expect(hub.db.effective(root.id)?.body).toBe(shared.correction);
    expect((await mac.send("records.create", { ...edit, expected_version_id: newer.id })).body).toMatchObject({ accepted: 1 });
    expect(hub.db.effective(root.id)?.body).toBe(shared.newer);
    // Root and both revisions.
    expect((await mac.send("delete", { ids: [root.id], expected_version_id: edit.id })).body.deleted).toBe(3);
    expect(hub.db.get(root.id)).toBeNull();
  } finally { await hub.dispose(); }
});

test("管理共享记录按改写前的描述和逐条版本复核整段，不能删除已在另一端改过的段", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    await hub.settings("/" + phone.device + "/role", "PUT", shared.grant);
    const shared_revision = (await phone.send("relay", {})).body.shared_revision;
    const start = localDayStartAt(hub.time(), -1) + 9 * 60 * minute, date = localDateString(start);
    const record = fixture({ ...shared.record, capture: { method: "manual" }, t_start: toLocalIso(start) });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    const getDraft = async (): Promise<DraftItem> => (await (await hub.admin(`/v1/days/${date}`)).json()).drafts[0];
    const item = await getDraft();
    const target = { date, id: item.id, t_start: item.t_start, record_ids: item.record_ids, expected_description: item.excerpt,
      version_ids: [record.id] };
    const write = (action: string, extra: object = {}) =>
      phone.send("shared.write", { mutation_id: ulid(), shared_revision, action, ...target, ...extra });
    expect((await write("segment.delete", { expected_description: undefined })).status).toBe(400);
    expect((await write("segment.delete", { version_ids: [ulid()] })).status).toBe(409);
    expect((await write("segment.correct", { description: shared.correction })).status).toBe(200);
    expect((await getDraft()).excerpt).toBe(shared.correction);
    expect((await write("segment.correct", { description: shared.newer })).status).toBe(409);
    expect((await write("segment.delete")).status).toBe(409);
    expect(hub.db.stored(record.id)).not.toBeNull();
    expect((await write("segment.delete", { expected_description: shared.correction })).status).toBe(200);
    expect(hub.db.stored(record.id)).toBeNull();
  } finally { await hub.dispose(); }
});

test("管理共享记录只在本机明确授予，重启仍有效，收回后旧请求不能重放", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android"), admin = await hub.pair("admin");
    const device = phone.device!, role = "/" + device + "/role";
    const change = (grant: object) => hub.settings(role, "PUT", grant);
    const list = async () => (await (await hub.settings()).json() as { devices: { id: string; role: string; manage_shared?: boolean }[] })
      .devices.find(d => d.id === device);
    const capability = async () => (await phone.send("relay", {})).body;
    expect(await list()).toMatchObject(shared.revoke);
    expect(await capability()).not.toHaveProperty("shared_revision");
    expect((await phone.send("devices.role.update", { id: device, ...shared.grant })).status).toBe(403);
    expect((await admin.send("devices.role.update", { id: device, ...shared.grant })).status).toBe(403);
    expect((await hub.settings("/" + admin.device + "/role", "PUT", shared.grant)).status).toBe(403);
    expect((await change({ role: "admin", manage_shared: true })).status).toBe(403);
    expect((await change({ role: "view", manage_shared: "true" })).status).toBe(400);
    expect((await change(shared.grant)).status).toBe(200);
    expect(await list()).toMatchObject(shared.grant);
    const revision = (await capability()).shared_revision as number;
    expect(revision).toBeGreaterThan(0);
    await hub.restart();
    expect(await capability()).toMatchObject({ role: "view", shared_revision: revision });
    for (const op of ["devices.list", "devices.remove", "audio.purge", "agent.enroll", "settings.models.get", "privacy.forget", "segment.delete"]) {
      expect((await phone.send(op, { shared_revision: revision })).status).toBe(403);
    }
    expect((await phone.send("records.get", { ids: [shared.record.id], include_private: true })).status).toBe(403);
    expect((await change(shared.revoke)).status).toBe(200);
    expect(await list()).toMatchObject(shared.revoke);
    expect(await capability()).not.toHaveProperty("shared_revision");
    expect((await change(shared.grant)).status).toBe(200);
    expect((await capability()).shared_revision).toBeGreaterThan(revision);
    expect((await phone.send("shared.write", { shared_revision: revision, action: "record.delete" })).status).toBe(403);
    expect((await change({ role: "collect" })).status).toBe(200);
    expect((await change({ role: "view" })).status).toBe(200);
    expect(await capability()).not.toHaveProperty("shared_revision");
  } finally { await hub.dispose(); }
});

test("配对锁定角色、管理邀请正好 5 分钟过期，Android 查看邀请不能自行提权", async () => {
  const hub = await runningHub();
  try {
    await hub.pair();
    const adminInvite = await hub.invite("admin");
    expect(Date.parse(adminInvite.expires_at) - hub.time()).toBe(5 * minute);
    const expired = await DeviceClient.fromInvite(adminInvite, hub.lan);
    hub.advance(5 * minute);
    expect((await expired.pair(adminInvite, "mac")).status).toBe(403);

    const viewInvite = await hub.invite("view");
    expect(Date.parse(viewInvite.expires_at) - hub.time()).toBe(10 * minute);
    const viewer = await DeviceClient.fromInvite(viewInvite, hub.lan);
    const paired = await viewer.send("pair", { ...await viewer.pairingBody(viewInvite), role: "admin" });
    expect(paired).toMatchObject({ status: 200, body: { role: "view" } });
    expect(await (await hub.settings()).json()).toMatchObject({ devices: expect.arrayContaining([
      expect.objectContaining({ id: paired.body.device_id, platform: "android", role: "view" }),
    ]) });
  } finally { await hub.dispose(); }
});

test("管理员改设备显示名后双端和本机一致，重启保留，设备归属与授权不变", async () => {
  const hub = await runningHub();
  try {
    const mac = await hub.pair("admin"), win = await hub.pair("admin", "windows");
    const phone = await hub.pair(), view = await hub.pair("view");
    const id = win.device!;
    const record = fixture({ device: id, source: "windows.screen", body: "虚构记录" });
    expect((await win.send("ingest", { records: [record] })).status).toBe(200);
    const authorization = () => hub.db.db.prepare("SELECT role, role_revision, public_key FROM devices WHERE id=?").get(id);
    const identity = authorization();
    const names = async (client: DeviceClient) => {
      const reply = await client.send<{ devices: { id: string; name: string }[] }>("devices.list", {});
      expect(reply.status).toBe(200);
      return Object.fromEntries(reply.body.devices.map(d => [d.id, d.name]));
    };
    for (const { input, name } of deviceNames) {
      const reply = await win.send("devices.rename", { id, name: input });
      expect(reply.status).toBe(name ? 200 : 400);
      if (name) expect((await names(mac))[id]).toBe(name);
    }
    for (const name of [null, 5, "x".repeat(201)]) {
      expect((await hub.settings("/" + id + "/name", "PUT", { name })).status).toBe(400);
    }
    expect((await mac.send("devices.rename", { id, name: "工作站", role: "view" })).status).toBe(400);
    expect((await win.send("devices.rename", { id: "win-aaaaaaaa", name: "失效" })).status).toBe(404);
    for (const denied of [view, phone]) {
      expect((await denied.send("devices.rename", { id, name: "越权" })).status).toBe(403);
    }
    const agent = await win.send<{ device_id: string }>("agent.enroll", {
      agent_pk: (await identityFromRaw("11".repeat(32))).publicKey.toString("base64url"),
    });
    expect((await mac.send("devices.rename", { id: agent.body.device_id, name: "工具" })).status).toBe(403);
    expect((await hub.settings("/" + id + "/name", "PUT", { name: " 工作站 " })).status).toBe(200);
    expect((await win.send("devices.rename", { id: mac.device, name: "书房" })).status).toBe(200);
    expect((await mac.send("devices.rename", { id: phone.device, name: "随身" })).status).toBe(200);
    const expected = { [id]: "工作站", [mac.device!]: "书房", [phone.device!]: "随身" };
    expect(await names(win)).toMatchObject(expected);
    await hub.restart();
    expect(await names(mac)).toMatchObject(expected);
    expect(await names(win)).toMatchObject(expected);
    expect(authorization()).toEqual(identity);
    expect(hub.db.db.prepare("SELECT device FROM records WHERE id=?").get(record.id)).toEqual({ device: id });
  } finally { await hub.dispose(); }
});

test("限制远程提权及最后管理员，降回 collect 只下发重置，管理令牌可授予 admin", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const admin = await hub.pair("admin");
    const target = await hub.pair("collect");
    const update = (client: DeviceClient, id: string | null, role: PairingRole) => client.send("devices.role.update", { id, role });
    expect(await phone.send("projection.pull", { cursor: 0 })).toEqual({ status: 403, body: { error: "当前设备权限不足" } });
    expect((await update(target, target.device, "view")).status).toBe(403);
    expect((await update(admin, phone.device, "admin")).status).toBe(403);
    expect((await update(admin, target.device, "admin")).status).toBe(403);
    expect(await update(admin, admin.device, "view")).toEqual({ status: 409, body: { error: "不能移除最后一台管理设备" } });
    expect((await admin.send("devices.remove", { id: admin.device })).status).toBe(409);
    expect((await hub.settings("/" + admin.device, "DELETE")).status).toBe(409);
    expect((await hub.settings("/" + admin.device + "/role", "PUT", { role: "collect", force: true })).status).toBe(409);

    expect((await update(admin, target.device, "view")).status).toBe(200);
    const initial = await target.send("projection.pull", { cursor: 0 });
    expect(initial.status).toBe(200);
    expect((await update(admin, target.device, "collect")).status).toBe(200);
    expect(await target.send("projection.pull", { cursor: initial.body.cursor, epoch: initial.body.epoch }))
      .toMatchObject({ status: 200, body: { kind: "projection.reset", reset: true, changes: [], more: false } });
    expect((await target.send("records.list", {})).status).toBe(403);
    expect((await target.send("projection.ack", { cursor: 0, epoch: initial.body.epoch })).status).toBe(403);

    expect((await hub.settings("/" + target.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    expect((await update(admin, admin.device, "collect")).status).toBe(200);
    expect((await target.send("devices.remove", { id: admin.device })).status).toBe(200);
    const { events } = await (await hub.admin("/v1/settings/security-audit")).json() as { events: object[] };
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "auth.denied", actor_device: phone.device, detail_code: "projection.pull" }),
      expect.objectContaining({ action: "device.role_change", actor_device: admin.device, target: target.device, detail_code: "view:collect" }),
      expect.objectContaining({ action: "device.remove", actor_device: target.device, target: admin.device }),
    ]));
  } finally { await hub.dispose(); }
});

test("Android 可用查看邀请和远程升降级，不能成为管理设备", async () => {
  const hub = await runningHub();
  try {
    const noAdmin = await hub.invite("admin");
    const denied = await DeviceClient.fromInvite(noAdmin, hub.lan);
    expect((await denied.pair(noAdmin, "android")).status).toBe(403);
    const phone = await hub.pair("view", "android");
    const admin = await hub.pair("admin");
    const role = (role: PairingRole) => admin.send("devices.role.update", { id: phone.device, role });
    expect(await phone.send("relay", {})).toMatchObject({ status: 200, body: { role: "view" } });
    expect((await phone.send("projection.pull", { cursor: 0, window_days: 30 })).status).toBe(200);
    expect((await phone.send("records.get", { ids: [ulid()], include_private: true })).status).toBe(403);
    expect((await hub.settings("/" + phone.device + "/role", "PUT", { role: "admin" })).status).toBe(403);
    expect((await role("collect")).status).toBe(200);
    expect(await phone.send("relay", {})).toMatchObject({ status: 200, body: { role: "collect" } });
    expect((await phone.send("records.get", { ids: [ulid()] })).status).toBe(403);
    expect((await role("view")).status).toBe(200);
    expect(await phone.send("relay", {})).toMatchObject({ status: 200, body: { role: "view" } });
    expect(await phone.send("projection.pull", { cursor: 0, window_days: 30 }))
      .toMatchObject({ status: 200, body: { reset: false } });
  } finally { await hub.dispose(); }
});

test("远程删除限额按库累计，包含修正、跨重启保留；远程设备删自己的记录不计入、额度用完也能删", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const admin = await hub.pair("admin");
    const otherAdmin = await hub.pair("admin");
    const marker = "合成正文-不进入安全审计";
    const rows = Array.from({ length: 1002 }, () => fixture({ device: phone.device!, body: marker }));
    const correction = fixture({ device: admin.device!, source: "manual.correction", corrects: rows[0]!.id });
    const nested = fixture({ device: admin.device!, source: "manual.correction", corrects: correction.id });
    const own = fixture({ device: admin.device! });
    const ownPhone = fixture({ device: phone.device! });
    expect(hub.db.ingest([...rows, correction, nested, own, ownPhone]).accepted).toBe(1006);
    const remove = async (start: number, end: number, client = admin) =>
      client.send("delete", { ids: rows.slice(start, end).map(row => row.id),
        ...(end === start + 1 ? { expected_version_id: rows[start]!.id } : {}) }, { ts: new Date(hub.time()).toISOString() });
    expect(await remove(0, 100)).toMatchObject({ status: 200, body: { deleted: 102 } });
    expect(await remove(100, 198)).toMatchObject({ status: 200, body: { deleted: 98 } });
    await hub.restart();
    expect((await remove(198, 199, otherAdmin)).status).toBe(429);
    expect(hub.db.get(rows[198]!.id)).not.toBeNull();
    // 额度用完时，删自己采集的记录照样成功，且不占额度（手机删除不能被共享额度拦下）。
    expect(await admin.send("delete", { ids: [own.id], expected_version_id: own.id })).toMatchObject({ status: 200, body: { deleted: 1 } });
    expect(await phone.send("delete", { ids: [ownPhone.id] })).toMatchObject({ status: 200, body: { deleted: 1 } });
    for (let cursor = 198; cursor < 998; cursor += 200) {
      hub.advance(minute);
      expect((await remove(cursor, cursor + 100)).body.deleted).toBe(100);
      expect((await remove(cursor + 100, cursor + 200)).body.deleted).toBe(100);
    }
    hub.advance(minute);
    expect((await remove(998, 999)).status).toBe(429);
    expect(hub.db.get(rows[998]!.id)).not.toBeNull();
    expect((await hub.admin("/v1/records", "DELETE", { ids: [rows[1001]!.id] })).status).toBe(200);
    expect(hub.db.get(rows[1001]!.id)).toBeNull();
    hub.advance(24 * 60 * minute - 5 * minute);
    expect((await remove(998, 999)).status).toBe(200);
    const audit = await (await hub.admin("/v1/settings/security-audit")).json();
    expect(JSON.stringify(audit)).not.toContain(marker);
    expect(JSON.stringify(audit)).not.toContain(rows[0]!.id);
    expect(audit.events.filter((e: { action: string }) => e.action === "remote.delete")).toEqual(expect.arrayContaining([
      expect.objectContaining({ detail_code: "102", target: null, ok: 1 }),
      expect.objectContaining({ detail_code: "1", target: null, ok: 0 }),
    ]));
  } finally { await hub.dispose(); }
}, 15_000);

test("安全审计保留 90 天，通过本机接口只返回最近 200 条", async () => {
  const hub = await runningHub();
  try {
    const now = hub.time(), boundary = now - 90 * 24 * 60 * minute;
    auditSecurity(hub.db.db, "key.set", { now: boundary - 1 });
    auditSecurity(hub.db.db, "key.set", { now: boundary, code: "boundary" });
    pruneSecurityAudit(hub.db.db, now);
    expect(hub.db.db.prepare("SELECT detail_code FROM security_audit").all()).toEqual([{ detail_code: "boundary" }]);
    for (let i = 0; i < 201; i++) auditSecurity(hub.db.db, "key.delete", { code: String(i), now: now + i });
    const { events } = await (await hub.admin("/v1/settings/security-audit")).json() as { events: { detail_code: string }[] };
    expect(events.length).toBe(200);
    expect(events[0]!.detail_code).toBe("200");
    expect(events.at(-1)!.detail_code).toBe("1");
    await hub.pair();
    expect((await fetch(hub.lan + "/v1/settings/security-audit")).status).toBe(404);
  } finally { await hub.dispose(); }
});

test("agent 仅能拉取 project_context；未落地 op 依矩阵区分越权和无处理器", async () => {
  const hub = await runningHub();
  try {
    const device = await hub.pair("view");
    // Agent 身份签发留到后续，这里只测试已识别的角色。
    hub.db.db.prepare("UPDATE devices SET role='agent' WHERE id=?").run(device.device);
    new DistillStore(hub.db).upsertProject({ id: "trail", name: "合成项目", keys: { repos: [], hosts: [], chats: [] } });
    const page = await device.send<{ changes: { kind: string }[] }>("projection.pull", { cursor: 0 });
    expect(page.status).toBe(200);
    expect(page.body.changes.map(change => change.kind)).toEqual(["project_context"]);
    expect((await device.send("ingest", { records: [] })).status).toBe(403);
    expect((await device.send("agent.search", {})).status).toBe(400);
    expect((await device.send("facts.create", {})).status).toBe(403);
    expect((await device.send("facts.合成正文", {})).status).toBe(403);
    const audit = await (await hub.admin("/v1/settings/security-audit")).json();
    expect(audit.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "auth.denied", detail_code: "facts.create" }),
      expect.objectContaining({ action: "auth.denied", detail_code: "unknown_op" }),
    ]));
    expect(JSON.stringify(audit)).not.toContain("合成正文");
  } finally { await hub.dispose(); }
});

test.each(["private input", "empty evidence", "pending source", "removed edit", "removed source page"])(
  "paired timeline withdraws an inherited correction after %s", async reason => {
    const hub = await runningHub();
    try {
      const viewer = await hub.pair("view", "android");
      const sibling = localDateString(localDayStartAt(hub.time(), -2));
      const source = localDateString(localDayStartAt(hub.time(), -1));
      const at = new Date(localDayStartAt(hub.time(), -1) - 30 * minute).toISOString();
      const raw = fixture({ source: "manual.note", t_start: at, title: "Garden gate" });
      const extra = fixture({ source: "manual.note", t_start: new Date(localDayStartAt(hub.time(), -1) + 10 * minute).toISOString(),
        title: "Delivery details" });
      expect(hub.db.ingest([raw, extra]).accepted).toBe(2);
      const store = new DistillStore(hub.db);
      const item = { id: "gate", t_start: at, t_end: at, active_seconds: 0, sources: [raw.source],
        apps: [], project_id: null, record_ids: [raw.id], title: raw.title, description: "Repaired the gate.",
        evidence: [{ id: raw.id, at, source: raw.source, title: raw.title }] };
      store.upsertDay({ date: sibling, detail: { record_ids: [raw.id], items: [item] } });
      store.upsertDay({ date: source, detail: { record_ids: [raw.id, extra.id], items: [item] } });
      const description = "Moved the delivery to the west gate.";
      expect((await hub.admin(`/v1/days/${source}/segments/gate`, "PATCH", { description })).status).toBe(200);
      const pull = async (cursor: number, epoch?: number) => {
        const response = await viewer.send<ProjectionPage>("projection.pull", { cursor, epoch });
        expect(response.status).toBe(200);
        return response.body;
      };
      const cached = await pull(0);
      for (const date of [source, sibling]) expect(cached.changes.find(c => c.kind === "day" && c.id === date)?.data)
        .toMatchObject({ detail: { items: [{ description }] } });

      if (reason === "private input") {
        const correction = fixture({ source: "manual.correction", corrects: extra.id, sensitivity: "private",
          t_start: new Date(hub.time()).toISOString() });
        expect((await (await hub.admin("/v1/records", "POST", correction)).json()).accepted).toBe(1);
      } else if (reason === "empty evidence") {
        store.upsertDay({ date: source, detail: { record_ids: [raw.id], items: [{ ...item, evidence: [] }] } });
      } else if (reason === "pending source") {
        store.upsertDay({ date: source, detail: { record_ids: [raw.id], items: [item], polished_segments: [
          { id: item.id, anchor: raw.id, start: Date.parse(at), end: Date.parse(at),
            record_ids: [raw.id], dependencies: [raw.id], pending: true },
        ] } });
      } else if (reason === "removed edit") {
        hub.db.db.prepare("DELETE FROM distill_state WHERE k=?").run("timeline_corrections:" + source);
      } else {
        hub.db.db.prepare("DELETE FROM days WHERE date=?").run(source);
      }
      const refreshed = await pull(cached.cursor, cached.epoch);
      expect(refreshed.changes.find(c => c.kind === "day" && c.id === sibling)?.data)
        .toMatchObject({ detail: { items: [{ description: item.description }] } });
      expect(JSON.stringify(refreshed.changes)).not.toContain(description);
      const queued = hub.db.db.prepare<[string], { urgent_seq: number }>(
        "SELECT urgent_seq FROM projection_changes WHERE kind='day' AND entity_id=?").get(sibling);
      expect(queued?.urgent_seq).toBeGreaterThan(cached.cursor);
      const full = await pull(0);
      expect(JSON.stringify(full.changes)).not.toContain(description);
    } finally { await hub.dispose(); }
  },
);

test("Agent 项目投影和查看端缓存按原文读取权限隔离", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view");
    const { admin, agent } = await localClients(hub);
    const store = new DistillStore(hub.db), cwd = "/synthetic/gallery", projectId = ulid(), threadId = ulid();
    store.upsertProject({ id: projectId, name: "合成展厅", keys: { repos: [cwd], hosts: [], chats: [] } });
    store.upsertThread({ id: threadId, domain: "work", project_id: projectId, status: "active", title: "合成排期", brief: "合成旧排期" });
    const evidence = reviewEvidence(store, threadId, hub.time() - minute);
    async function pull(client: DeviceClient, cursor = 0, epoch?: number) {
      const page = await client.send<{ cursor: number; epoch: number; changes: { kind: string; data?: { text: string; thread_ids: string[] } }[] }>(
        "projection.pull", { cursor, epoch });
      expect(page.status).toBe(200);
      return { ...page.body, context: page.body.changes.find(change => change.kind === "project_context")?.data };
    }
    expect((await pull(viewer)).context?.text).not.toContain(evidence.id);
    const live = await pull(agent);
    expect(live.context).toMatchObject({ thread_ids: [threadId] });
    expect(live.context?.text).toContain(`"id":"${evidence.id}"`);
    expect(await agent.send("agent.get", { tool: "codex", id: evidence.id, level: "detail" })).toMatchObject({ status: 200, body: { kind: "record", item: { id: evidence.id } } });
    expect((await viewer.send("agent.get", { tool: "codex", id: evidence.id })).status).toBe(403);
    expect((await pull(admin)).context?.text).not.toContain(evidence.id);
    expect((await pull(viewer)).context?.text).not.toContain(evidence.id);
    const legacy = await agent.send<{ text: string; cache: { result_ids: string[] } }>("agent.context", { tool: "codex", cwd, cache: true });
    expect(legacy.body.text).not.toContain(evidence.id);
    expect(legacy.body.cache.result_ids).toEqual([threadId]);

    const correction = fixture({ source: "manual.correction", corrects: evidence.id, sensitivity: "private", body: "合成私密内容" });
    expect(hub.db.ingest([correction]).accepted).toBe(1);
    const found = await agent.send<{ records: { id: string }[] }>("agent.search", { tool: "codex", source: "manual.note" });
    expect(found.body.records).toEqual([]);
    for (const client of [agent, admin]) {
      expect(await client.send("agent.get", { tool: "codex", id: `v:${evidence.id}`, level: "detail" }))
        .toEqual({ status: 200, body: { kind: "private_record" } });
    }
    const refreshed = await pull(agent, live.cursor, live.epoch);
    expect(refreshed.changes).toContainEqual(expect.objectContaining({ kind: "project_context" }));
    expect(JSON.stringify(refreshed.changes)).not.toContain(evidence.id);
    expect(JSON.stringify(refreshed.changes)).not.toContain(correction.id);
  } finally { await hub.dispose(); }
});

test("最近范围删除经设备协议核对时间边界、权限和跨设备额度", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view"), admin = await hub.pair("admin");
    hub.advance((1000 - hub.time() % 1000) % 1000);
    const start = hub.time() - 15 * minute;
    const rows = Array.from({ length: 200 }, () => fixture({ device: viewer.device!, t_start: toLocalIso(start) }));
    const endsAtStart = fixture({ kind: "span", t_start: toLocalIso(start - minute), t_end: toLocalIso(start) });
    const correction = fixture({ source: "manual.correction", corrects: rows[0]!.id });
    expect(hub.db.ingest([...rows, endsAtStart, correction]).accepted).toBe(202);
    expect((await viewer.send("privacy.forget.preview", { minutes: 15 })).status).toBe(403);
    const first = await admin.send("privacy.forget.preview", { minutes: 15 });
    expect(first.status).toBe(200);
    expect(first.body.count).toBe(201);
    const { to, selection } = first.body;
    const body = { minutes: 15, to, selection };
    expect((await viewer.send("privacy.forget", body)).status).toBe(403);
    expect((await admin.send("privacy.forget", body)).status).toBe(429);
    expect(hub.db.get(rows[0]!.id)).not.toBeNull();
    const { admin: local } = await localClients(hub);
    expect(await local.send("privacy.forget", body)).toEqual({ status: 200, body: { deleted: 201 } });
    expect(hub.db.get(endsAtStart.id)).not.toBeNull();
    const sync = await viewer.send("sync", { cursor: 0 });
    expect(sync.body.changes).toContainEqual(expect.objectContaining({ kind: "delete", id: rows[0]!.id }));
  } finally { await hub.dispose(); }
});

test("设备段删除校验成员并和普通删除共用限额", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const admin = await hub.pair("admin");
    const rows = Array.from({ length: 501 }, () => fixture({ device: phone.device! }));
    const correction = fixture({ source: "manual.correction", corrects: rows[0]!.id });
    expect(hub.db.ingest([...rows, correction]).accepted).toBe(502);
    const date = "2026-11-08";
    const body = { date, id: "segment:trail", t_start: rows[0]!.t_start, expected_description: "校对步道入口。", record_ids: rows.slice(0, 199).map(row => row.id) };
    new DistillStore(hub.db).upsertDay({ date, detail: { items: [{
      id: body.id, record_ids: body.record_ids, title: "步道校对", description: body.expected_description, t_start: body.t_start, t_end: body.t_start,
      active_seconds: 0, sources: ["mac.screen"], apps: [], project_id: null,
      evidence: [{ id: rows[1]!.id, at: body.t_start, source: rows[1]!.source, title: "步道入口" }],
    }] } });
    expect((await phone.send("segment.delete", body)).status).toBe(403);
    expect((await admin.send("segment.delete", { ...body, record_ids: body.record_ids.slice(1) })).status).toBe(409);
    expect(await admin.send("segment.delete", body)).toEqual({ status: 200, body: { deleted: 200 } });
    expect(hub.db.get(correction.id)).toBeNull();
    expect((await admin.send("delete", { ids: [rows[199]!.id], expected_version_id: rows[199]!.id })).status).toBe(429);
    const { admin: local } = await localClients(hub);
    const localBody = { date, id: "segment:local", record_ids: rows.slice(201).map(row => row.id) };
    new DistillStore(hub.db).upsertDay({ date, detail: { items: [{
      ...localBody, title: "本机样例", description: "复核步道地图。", t_start: rows[201]!.t_start, t_end: rows[201]!.t_start,
      active_seconds: 0, sources: ["mac.screen"], apps: [], project_id: null, evidence: [],
    }] } });
    expect(await local.send("segment.delete", localBody)).toEqual({ status: 200, body: { deleted: 300 } });
    expect(hub.db.db.prepare("SELECT detail_code FROM security_audit WHERE action='local.delete' AND actor_device=?").all(local.device))
      .toEqual([{ detail_code: "300" }]);
  } finally { await hub.dispose(); }
});

type Bootstrap = { mac_device_id: string; agent_device_id: string; hub_id: string; hub_pk: string; endpoint: string };
async function bootstrapKeys() {
  const [mac, agent] = await Promise.all([identityFromRaw(randomBytes(32).toString("hex")), identityFromRaw(randomBytes(32).toString("hex"))]);
  return { mac, agent, body: { mac_pk: mac.publicKey.toString("base64url"), agent_pk: agent.publicKey.toString("base64url") } };
}

test("an upgraded Windows recorder keeps its history and can manage a paired administrator", async () => {
  const hub = await runningHub();
  try {
    const id = "win-abcdefgh";
    writeFileSync(join(hub.dir, "windows-device.json"), JSON.stringify({ device: id }));
    const old = fixture({ device: id, source: "windows.screen", body: "Reviewed the trail map." });
    hub.db.ingest([old]);
    const other = await hub.pair("admin");
    expect((await hub.settings("/" + other.device, "DELETE")).status).toBe(409);
    await hub.restart();

    const keys = await bootstrapKeys();
    const path = "/v1/settings/devices/local-windows";
    const body = { device_id: id, windows_pk: keys.body.mac_pk };
    expect((await fetch(hub.origin + path, { method: "POST", body: JSON.stringify(body) })).status).toBe(401);
    expect((await fetch(hub.lan + path, {
      method: "POST", headers: { Authorization: `Bearer ${hub.config.token}` }, body: JSON.stringify(body),
    })).status).toBe(404);
    const first = await hub.settings("/local-windows", "POST", body);
    expect(first.status).toBe(200);
    const link = await first.json() as { windows_device_id: string; hub_pk: string; endpoint: string };
    expect(link.windows_device_id).toBe(id);
    expect(link.endpoint).toBe(hub.origin + "/v1/device");
    expect(await (await hub.settings("/local-windows", "POST", body)).json()).toEqual(link);
    expect((await hub.settings("/local-windows", "POST", { ...body, windows_pk: keys.body.agent_pk })).status).toBe(409);
    expect((await hub.settings("/local-windows", "POST", { ...body, device_id: "win-hgfedcba" })).status).toBe(409);

    const local = new DeviceClient(await suite.kem.deserializePublicKey(Buffer.from(link.hub_pk, "base64url")), keys.mac.keys, hub.origin);
    local.device = id;
    expect((await local.send("status.get", {})).status).toBe(200);
    const { current_device_id, devices } = await (await hub.settings()).json() as { current_device_id: string; devices: object[] };
    expect(current_device_id).toBe(id);
    expect(devices).toContainEqual(expect.objectContaining({ id, platform: "windows", role: "admin", records: 1 }));
    expect(hub.db.db.prepare("SELECT local_only FROM devices WHERE id=?").get(id)).toEqual({ local_only: 1 });
    expect((await hub.settings("/" + other.device + "/role", "PUT", { role: "view" })).status).toBe(200);
    expect((await hub.settings("/" + other.device, "DELETE")).status).toBe(200);
    const next = fixture({ device: id, source: "windows.screen", body: "Updated the trail map." });
    const saved = await hub.admin("/v1/ingest", "POST", { device: id, records: [next] });
    expect(await saved.json()).toMatchObject({ accepted: 1, rejected: [] });
    expect(hub.db.db.prepare("SELECT COUNT(*) AS total FROM records WHERE device=?").get(id)).toEqual({ total: 2 });
  } finally { await hub.dispose(); }
});

test("本机登记可接续单独 Agent，同一对公钥幂等，其余冲突拒绝", async () => {
  const hub = await runningHub();
  try {
    const { body } = await bootstrapKeys();
    const path = "/v1/settings/devices/local-bootstrap";
    const bootstrap = (input = body) => hub.settings("/local-bootstrap", "POST", input);
    const unauth = await fetch(hub.origin + path, { method: "POST", body: JSON.stringify(body) });
    expect(unauth.status).toBe(401);
    const alias = await fetch(hub.origin.replace("127.0.0.1", "localhost") + path, {
      method: "POST", headers: { Authorization: "Bearer " + hub.config.token }, body: JSON.stringify(body),
    });
    expect(alias.status).toBe(403);
    const agentToken = await fetch(hub.origin + path, {
      method: "POST", headers: { Authorization: "Bearer " + hub.config.agentToken }, body: JSON.stringify(body),
    });
    expect(agentToken.status).toBe(403);
    const first = await bootstrap();
    expect(first.status).toBe(200);
    const previous = await first.json() as Bootstrap;
    expect(previous).toEqual({
      hub_id: expect.stringMatching(/^[a-z2-7]{26}$/), hub_pk: expect.stringMatching(/^[\w-]{43}$/),
      mac_device_id: expect.stringMatching(/^mac-[a-z2-7]{8}$/), agent_device_id: expect.stringMatching(/^agent-[a-z2-7]{8}$/),
      endpoint: hub.origin + "/v1/device",
    });
    expect(await (await bootstrap()).json()).toEqual(previous);
    const second = (await bootstrapKeys()).body;
    expect((await bootstrap({ ...body, agent_pk: second.agent_pk })).status).toBe(409);
    expect((await bootstrap({ ...body, mac_pk: second.mac_pk })).status).toBe(409);
    expect((await bootstrap({ mac_pk: body.agent_pk, agent_pk: body.mac_pk })).status).toBe(409);
    const localAgent = (agent_pk: string) => hub.settings("/local-agent", "POST", { agent_pk });
    const installed = await localAgent(second.agent_pk);
    expect(installed.status).toBe(200);
    const standalone = await installed.json() as Omit<Bootstrap, "mac_device_id">;
    expect(await (await localAgent(second.agent_pk)).json()).toEqual(standalone);
    expect((await localAgent(body.mac_pk)).status).toBe(409);
    const upgraded = await bootstrap(second);
    expect(upgraded.status).toBe(200);
    const upgradedPair = await upgraded.json() as Bootstrap;
    expect(upgradedPair).toEqual({ ...standalone, mac_device_id: expect.stringMatching(/^mac-[a-z2-7]{8}$/) });
    expect(await (await bootstrap(second)).json()).toEqual(upgradedPair);
    expect(await (await localAgent(second.agent_pk)).json()).toEqual(standalone);
    expect((await bootstrap({ ...second, mac_pk: (await bootstrapKeys()).body.mac_pk })).status).toBe(409);
    expect(hub.db.db.prepare("SELECT COUNT(*) AS count FROM devices").get()).toEqual({ count: 4 });
    expect(hub.db.db.prepare("SELECT bootstrap_agent_id FROM devices WHERE id=?").get(upgradedPair.mac_device_id))
      .toEqual({ bootstrap_agent_id: standalone.agent_device_id });
    expect(hub.db.db.prepare("SELECT COUNT(*) AS count FROM security_audit WHERE action='device.local_register' AND ok=1").get()).toEqual({ count: 4 });
    expect((await (await hub.settings()).json() as { lan: { open: boolean } }).lan.open).toBe(false);
    expect((await fetch(hub.origin + "/v1/device/hello")).status).toBe(200);
    await expect(fetch(hub.lan + "/v1/device/hello")).rejects.toThrow();
    await hub.invite();
    expect((await fetch(hub.lan + "/v1/device/hello")).status).toBe(200);
    expect((await fetch(hub.lan + path, {
      method: "POST", headers: { Authorization: "Bearer " + hub.config.token }, body: JSON.stringify(body),
    })).status).toBe(404);
  } finally { await hub.dispose(); }
});

test("设备 Agent 查询沿用旧接口语义，写入和审计记录调用设备", async () => {
  const hub = await runningHub();
  try {
    const keys = await bootstrapKeys();
    const link = await (await hub.settings("/local-bootstrap", "POST", keys.body)).json() as Bootstrap;
    const publicKey = await suite.kem.deserializePublicKey(Buffer.from(link.hub_pk, "base64url"));
    const mac = new DeviceClient(publicKey, keys.mac.keys, hub.origin), agent = new DeviceClient(publicKey, keys.agent.keys, hub.origin);
    mac.device = link.mac_device_id;
    agent.device = link.agent_device_id;
    const row = fixture({ device: mac.device, title: "枫叶账本样例", source: "mac.screen" });
    const ingest = await mac.send("ingest", { records: [row, fixture({ device: mac.device, source: "android.app" })] });
    expect(ingest).toMatchObject({ status: 200, body: { accepted: 1, rejected: [{ index: 1, errors: ["/source 不支持此设备来源"] }] } });
    expect((await agent.send("ingest", { records: [fixture({ device: agent.device, source: "manual.note" })] })).status).toBe(403);

    const store = new DistillStore(hub.db);
    const project = ulid(), cwd = "/tmp/tacit-maple-ledger", now = Date.now();
    store.upsertProject({ id: project, name: "枫叶账本", keys: { repos: [cwd], hosts: [], chats: [] } });
    store.upsertThread({ id: ulid(), title: "对账", brief: "完成第一轮虚构对账", status: "active", domain: "work", project_id: project, last_ms: now });
    for (const [kind, args] of [
      ["context", { cwd, event: "startup" }], ["now", {}], ["get", { id: row.id, level: "detail" }],
      ["search", { q: "枫叶账本" }], ["timeline", { device: mac.device }],
    ] as const) {
      const params = { tool: "codex", ...args } as Record<string, string>;
      const legacy = await fetch(hub.origin + `/v1/agent/${kind}?${new URLSearchParams(params)}`, {
        headers: { Authorization: "Bearer " + hub.config.agentToken },
      });
      const device = await agent.send(`agent.${kind}`, params);
      expect(legacy.status).toBe(200);
      expect(device).toEqual({ status: legacy.status, body: await legacy.json() });
    }
    const append = await agent.send<{ id: string }>("agent.append", { tool: "codex", title: "写入虚构条目", body: "拿来做协议回归" });
    expect(append.status).toBe(200);
    expect(hub.db.get(append.body.id)?.device).toBe(agent.device);
    const audit = hub.db.db.prepare("SELECT kind FROM agent_reads WHERE json_extract(args,'$.agent_device')=? ORDER BY kind").all(agent.device);
    expect(audit).toEqual(["append", "context", "get", "now", "search", "timeline"].map(kind => ({ kind })));
    await hub.invite();
    const offMachine = new DeviceClient(publicKey, keys.agent.keys, hub.lan);
    offMachine.device = agent.device;
    await expect(offMachine.send("agent.now", { tool: "codex" })).rejects.toThrow("401");
  } finally { await hub.dispose(); }
});

test("本机 Agent 可申请媒体上传，配对设备包括管理员均被拒绝", async () => {
  const hub = await runningHub();
  try {
    const { agent } = await localClients(hub);
    const request = () => ({
      tool: "codex", channel: "mcp", group_id: crypto.randomUUID(), file_name: "展台.png", size: 68,
    });
    expect(await agent.send("agent.import", request())).toMatchObject({ status: 200, body: { upload: expect.any(String) } });
    for (const [role, platform] of [["admin", "windows"], ["view", "windows"], ["collect", "android"]] as const) {
      const paired = await hub.pair(role, platform);
      expect((await paired.send("agent.import", request())).status).toBe(403);
    }
  } finally { await hub.dispose(); }
});

test("Agent 跨系统查询按客户端路径或唯一仓库标识限定项目，离线审计也能补送", async () => {
  const hub = await runningHub();
  try {
    const { agent } = await localClients(hub);
    const store = new DistillStore(hub.db), id = ulid(), other = ulid(), remote = "example.test/maple/ledger";
    const keys = { repos: ["/synthetic/maple/book", "D:\\Maple\\Book"], hosts: [], chats: [], remotes: [remote] };
    store.upsertProject({ id, name: "虚构账本", keys });
    store.upsertProject({ id: other, name: "虚构导览", keys: { ...keys, repos: ["D:/Maple"], remotes: [] } });
    const body = { tool: "codex", session: "synthetic", cwd: "E:\\Work\\Ledger", remote };
    const context = (cwd: string, origin?: string) =>
      agent.send<{ project_id: string | null }>("agent.context", { tool: "codex", cwd, remote: origin });
    expect(await context(body.cwd, remote)).toMatchObject({ status: 200, body: { project_id: id } });
    expect(await context("\\\\share\\team\\book", remote)).toMatchObject({ status: 200, body: { project_id: id } });
    expect(await context("d:\\MAPLE\\book\\src")).toMatchObject({ status: 200, body: { project_id: id } });
    expect(await context("D:/maple/book-copy", remote)).toMatchObject({ body: { project_id: other } });
    expect(await context("/synthetic/maple/book/src")).toMatchObject({ body: { project_id: id } });
    expect(await context("/synthetic/maple/BOOK")).toMatchObject({ body: { project_id: null } });
    expect(await context("C:/synthetic/maple/book")).toMatchObject({ body: { project_id: null } });
    for (const cwd of ["relative", "D:relative"]) expect((await context(cwd, remote)).status).toBe(400);
    for (const op of ["agent.search", "agent.timeline", "agent.tasks"]) {
      const res = await agent.send(op, { ...body, scope: "project", ...(op === "agent.search" && { q: "虚构" }) });
      expect(res.status).toBe(200);
      const audit = hub.db.db.prepare("SELECT json_extract(args,'$.project') AS project FROM agent_reads WHERE kind=? ORDER BY rowid DESC LIMIT 1");
      expect(audit.get(op.slice(6))).toEqual({ project: id });
    }
    const entry = { id: ulid(), at: new Date().toISOString(), tool: "codex", cwd: body.cwd,
      project_id: id, result_ids: [], cached: true };
    expect(await agent.send("agent.audit_sync", { entries: [entry] })).toMatchObject({ status: 200, body: { accepted: 1 } });
    store.setState("ignored_project_keys", { ...keys, repos: ["E:/work/ledger"], remotes: [] });
    expect(await context(body.cwd, remote)).toMatchObject({ body: { project_id: null } });
    store.setState("ignored_project_keys", { ...keys, repos: [] });
    expect(await context("F:/other", remote)).toMatchObject({ body: { project_id: null } });
    store.setState("ignored_project_keys", { ...keys, repos: [], remotes: [] });
    store.upsertProject({ id: other, name: "虚构导览", keys: { ...keys, repos: [] } });
    expect(await context(body.cwd, remote)).toMatchObject({ body: { project_id: null } });
  } finally { await hub.dispose(); }
});

test("AI 主动查项目进展：设备身份按 git remote 认出另一台 Mac 上的项目，旧的离线摘要缓存被删掉", async () => {
  const hub = await runningHub();
  try {
    const secrets = fileAgentSecrets(hub.dir);
    const env = { RA_DATA_DIR: hub.dir, RA_PORT: new URL(hub.origin).port };
    const link = await ensureAgentIdentity({ env, secrets });
    const repoPath = join(hub.dir, "hub-side-repo"), checkout = join(hub.dir, "other-mac-repo");
    mkdirSync(checkout);
    for (const args of [["init", "-q"], ["remote", "add", "origin", "git@example.test:maple/ledger.git"]]) {
      expect(Bun.spawnSync(["git", "-C", checkout, ...args]).exitCode).toBe(0);
    }
    updateGeneral(hub.db, { language: "zh" });
    const store = new DistillStore(hub.db), projectId = ulid(), threadId = ulid();
    store.upsertProject({ id: projectId, name: "枫叶账本", keys: {
      repos: [repoPath], remotes: ["example.test/maple/ledger"], hosts: [], chats: [],
    } });
    store.upsertThread({ id: threadId, project_id: projectId, status: "active", domain: "work", title: "对账", brief: "合成对账完成" });
    const pending = reviewEvidence(store, threadId);
    // 撤下会话开始带入前（2026-11-27）留在磁盘上的加密项目摘要。
    const cacheDir = join(hub.dir, "agent-context-cache", `${link.hub_id}-${link.device_id}`), leftover = join(cacheDir, `${projectId}.enc`);
    mkdirSync(cacheDir, { recursive: true }); writeFileSync(leftover, "synthetic");
    const remote = await gitOrigin(checkout, AbortSignal.timeout(1000));
    expect(remote).toBe("example.test/maple/ledger");
    const result = await readHub("context", new URLSearchParams({ tool: "codex", cwd: checkout, remote: remote!, session: "fictional-session" }),
      AbortSignal.timeout(2000), undefined, { env, secrets }) as { text: string; project_id: string };
    expect(result.project_id).toBe(projectId);
    expect(result.text).toContain("合成对账完成");
    expect(result.text).toContain(`"id":"${pending.id}"`);
    expect(await readHub("get", new URLSearchParams({ tool: "codex", id: pending.id, level: "detail" }),
      AbortSignal.timeout(2000), undefined, { env, secrets })).toMatchObject({ kind: "record", item: { id: pending.id, body: expect.any(String) } });
    expect(existsSync(leftover)).toBe(false);
    const row = hub.db.db.prepare("SELECT args, result_ids FROM agent_reads WHERE kind='context'").get() as { args: string; result_ids: string };
    expect(JSON.parse(row.args)).toMatchObject({ cwd: checkout, project: projectId, session: "fictional-session", agent_device: link.device_id });
    expect(JSON.parse(row.args)).not.toHaveProperty("event");
    expect(JSON.parse(row.result_ids)).toEqual([threadId, pending.id]);
  } finally { await hub.dispose(); }
});

async function localClients(hub: Awaited<ReturnType<typeof runningHub>>) {
  const keys = await bootstrapKeys();
  const response = await hub.settings("/local-bootstrap", "POST", keys.body);
  expect(response.status).toBe(200);
  const link = await response.json() as Bootstrap;
  const publicKey = await suite.kem.deserializePublicKey(Buffer.from(link.hub_pk, "base64url"));
  const admin = new DeviceClient(publicKey, keys.mac.keys, hub.origin);
  const agent = new DeviceClient(publicKey, keys.agent.keys, hub.origin);
  admin.device = link.mac_device_id;
  agent.device = link.agent_device_id;
  return { admin, agent };
}

test("查看窗口的所有 op 沿用原 HTTP 状态和响应形状", async () => {
  const hub = await runningHub();
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/models") return Response.json({ data: [{ id: "fixture-model" }] });
    if (new URL(request.url).pathname === "/v1/hello") return Response.json({
      tacit_relay: 1, tacit_sync: 1, limits: { space_bytes: 1000000, message_bytes: 100000, retention_days: 30 },
    });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }] });
  } });
  try {
    const { admin } = await localClients(hub);
    const store = new DistillStore(hub.db);
    const pair = async (op: string, method: string, path: string, args: object = {}, payload?: object,
                        normalize: (v: any) => unknown = v => v, status = 200) => {
      const response = await hub.admin(path, method, payload);
      const expected = { status: response.status, body: normalize(await response.json()) };
      expect(expected.status).toBe(status);
      const actual = await admin.send(op, args);
      expect({ status: actual.status, body: normalize(actual.body) }).toEqual(expected);
      return actual.body;
    };
    const record = fixture({ source: "manual.note" });
    const createPath = "/v1/records";
    const originalCreate = await hub.admin(createPath, "POST", record);
    expect(originalCreate.status).toBe(200);
    const created = await originalCreate.json();
    const peer = fixture({ source: "manual.note" });
    expect(await admin.send("records.create", peer)).toEqual({ status: 200, body: created });
    expect(hub.db.get(peer.id)?.body).toBe(peer.body);
    // 格式错误的补写：两条通道都返回逐字段的 rejected，不入库（C3 联调发现设备协议曾只回一句 400）。
    const malformed = (id: string) => ({ ...fixture({ source: "manual.note" }), id, capture: { method: "manual", extra: true } });
    const badHTTP = await (await hub.admin(createPath, "POST", malformed(ulid()))).json();
    const badDevice = await admin.send("records.create", malformed(ulid()));
    expect(badDevice).toEqual({ status: 200, body: badHTTP });
    expect(badHTTP.rejected[0].errors.length).toBeGreaterThan(0);

    const date = "2026-11-08", id = "segment:fixture";
    const dayPath = `/v1/days/${date}/segments/${id}`;
    const seedSegment = (recordID: string) => store.upsertDay({ date, detail: { items: [{
      id, title: "核对苗圃", description: "检查标签。", t_start: record.t_start, t_end: record.t_start,
      active_seconds: 0, sources: ["manual.note"], apps: [], project_id: null, evidence: [], record_ids: [recordID],
    }] } });
    seedSegment(record.id);
    await pair("segment.correct", "PATCH", dayPath, { date, id, description: "校对苗圃标签。" }, { description: "校对苗圃标签。" });
    const httpSegment = await hub.admin(dayPath, "DELETE", { record_ids: [record.id] });
    seedSegment(peer.id);
    expect(await admin.send("segment.delete", { date, id, record_ids: [peer.id] }))
      .toEqual({ status: httpSegment.status, body: await httpSegment.json() });
    expect(httpSegment.status).toBe(200);
    expect(hub.db.get(peer.id)).toBeNull();

    const [first, second] = [fixture(), fixture()];
    expect(hub.db.ingest([first, second]).accepted).toBe(2);
    await pair("delete", "DELETE", createPath, { ids: [second.id] }, { ids: [first.id] });
    expect(hub.db.get(second.id)).toBeNull();

    const projects = [ulid(), ulid()];
    for (const project of projects) store.upsertProject({ id: project, name: "样例苗圃", keys: { repos: [], hosts: [], chats: [] } });
    const now = new Date().toISOString();
    const pending = projects.map(project_id => ({ id: ulid(), kind: "project" as const, payload: { project_id }, created_at: now }));
    for (const item of pending) store.createPending(item);
    await pair("pending.list", "GET", "/v1/pending");
    await pair("pending.resolve", "POST", "/v1/pending/" + pending[0]!.id, { id: pending[1]!.id, action: "confirm" }, { action: "confirm" });
    expect(store.project(projects[1]!)?.confirmed).toBe(1);
    await pair("project.remove", "DELETE", "/v1/projects/" + projects[0], { id: projects[1]! });
    expect(store.project(projects[1]!)).toBeNull();

    const thread = ulid();
    store.upsertThread({ id: thread, title: "苗圃", status: "active", domain: "work" });
    const evidence = fixture({ source: "manual.note" });
    expect(hub.db.ingest([evidence]).accepted).toBe(1);
    const factBody = { kind: "decision", text: "保留蓝色标签", evidence: [evidence.id], thread_id: thread, valid_at: now };
    const httpFact = await hub.admin("/v1/facts", "POST", factBody);
    expect(httpFact.status).toBe(200);
    const fact = await httpFact.json() as { id: string; created_at: string };
    const deviceFact = await admin.send("facts.create", factBody);
    expect(deviceFact.status).toBe(200);
    expect(deviceFact.body).toEqual({ ...fact, id: expect.any(String), created_at: expect.any(String) });
    await pair("facts.detach", "POST", `/v1/facts/${fact.id}/detach`, { id: deviceFact.body.id });
    expect(store.facts("thread_id", thread)).toEqual([]);

    const distillPath = "/v1/distill/requests";
    const request = { kind: "round" };
    const queued = await admin.send("distill.request", request);
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ kind: "round", status: "queued" });
    await pair("distill.request", "POST", distillPath, request, request);
    await pair("distill.list", "GET", distillPath);

    const audioPath = "/v1/audio/settings";
    await pair("audio.settings.put", "PUT", audioPath, { retention_days: 9 }, { retention_days: 9 });
    await pair("audio.settings.get", "GET", audioPath);
    await pair("audio.purge", "POST", "/v1/audio/purge", {}, undefined, v => ({ purge_before: typeof v.purge_before }));
    await pair("speakers.list", "GET", "/v1/speakers");
    const sample = Buffer.from("synthetic-audio-sample"), sampleId = ulid();
    hub.db.db.prepare("INSERT INTO voice_samples VALUES (?,?,?,?,?,?)").run(sampleId, ulid(), ulid(), "audio/ogg", sample, now);
    const clip = await hub.admin("/v1/audio/samples/" + sampleId);
    expect(clip.status).toBe(200);
    expect(await admin.send("audio.sample.get", { id: sampleId })).toEqual({
      status: 200, body: { mime: clip.headers.get("content-type"), data_base64: Buffer.from(await clip.arrayBuffer()).toString("base64") },
    });

    await pair("status.get", "GET", "/v1/status", {}, undefined, v => {
      const { generated_at, ...rest } = v;
      return { ...rest, hub: { ...rest.hub, uptime_s: 0, started_at: "" }, devices: rest.devices.map((d: any) => ({ ...d, last_seen: "" })) };
    });
    // 2026-11-24 虚拟机联调回归：Mac 探测连接时带 read_nonce，后台不能当成未登记参数拒绝。
    expect((await admin.send("status.get", { read_nonce: "probe-0001" })).status).toBe(200);
    expect((await admin.send("status.get", { unknown_field: 1 })).status).toBe(400);
    await pair("diagnostics.get", "GET", "/v1/runtime/background?source=hub");
    await pair("runtime.background", "GET", "/v1/runtime/background?source=distill", { source: "distill" });
    await pair("audit.list", "GET", "/v1/audit?limit=1&tool=codex", { limit: 1, tool: "codex" });

    const settings = "/v1/settings";
    await pair("settings.hub.put", "PUT", settings + "/hub", { port: 49001 }, { port: 49001 });
    await pair("settings.hub.get", "GET", settings + "/hub");
    const provider = "openai-compatible", url = model.url.origin;
    const config = { provider, base_url: url, model: "fixture-model" };
    const tiers = { tiers: { minute: config, hour: config, day: config } };
    const key = { key: "synthetic-model-key-0123456789" };
    await pair("settings.keys.put", "PUT", settings + "/keys/" + provider, { provider, ...key }, key);
    await pair("settings.models.put", "PUT", settings + "/models", tiers, tiers);
    await pair("settings.models.get", "GET", settings + "/models");
    await pair("settings.models.local", "POST", settings + "/models/local", { base_url: url }, { base_url: url });
    const modelTest = { tier: "minute", config };
    await pair("settings.models.test", "POST", settings + "/models/test", modelTest, modelTest, v => {
      expect(v).toMatchObject({ ok: true, error: null });
      return { ...v, ms: 0 };
    });
    const logs = await pair("runtime.models", "GET", "/v1/runtime/models?limit=1", { limit: 1 }) as { calls: { id: string }[] };
    await pair("runtime.call", "GET", "/v1/runtime/calls/" + logs.calls[0]!.id, { id: logs.calls[0]!.id });
    const httpKeyDelete = await hub.admin(settings + "/keys/" + provider, "DELETE");
    await admin.send("settings.keys.put", { provider, ...key });
    expect(await admin.send("settings.keys.delete", { provider })).toEqual({ status: httpKeyDelete.status, body: await httpKeyDelete.json() });

    await pair("settings.general.put", "PUT", settings + "/general", { archive_days: 15 }, { archive_days: 15 });
    await pair("settings.general.get", "GET", settings + "/general");
    await pair("settings.relay.put", "PUT", settings + "/relay", { mode: "off" }, { mode: "off" });
    await pair("settings.relay.get", "GET", settings + "/relay");
    await pair("settings.relay.test", "POST", settings + "/relay/test", { url }, { url });
    await pair("devices.pairing.create", "POST", settings + "/devices/pairing", { role: "view" }, { role: "view" }, v => ({
      role: decodePairing(v.uri).role, expires_at: v.expires_at,
    }));
    await pair("devices.list", "GET", settings + "/devices", {}, undefined, v => ({
      ...v, current_device_id: null, devices: v.devices.map((d: any) => ({ ...d, last_seen: "" })),
    }));
    await pair("devices.pairing.cancel", "DELETE", settings + "/devices/pairing");
    expect((await (await hub.settings()).json()).pairing).toBeNull();

    const target = await hub.pair("view");
    await pair("devices.role.update", "PUT", settings + `/devices/${target.device}/role`, { id: target.device, role: "collect" }, { role: "collect" });
    const otherTarget = await hub.pair("view");
    await pair("devices.remove", "DELETE", settings + "/devices/" + target.device, { id: otherTarget.device });
    expect(hub.db.db.prepare("SELECT id FROM devices WHERE id=?").get(otherTarget.device)).toBeUndefined();
  } finally {
    await model.stop(true);
    await hub.dispose();
  }
}, 15_000);

test("查看窗口 op 拒绝无效路径、额外字段以及查看与 Agent 越权", async () => {
  const hub = await runningHub();
  try {
    const { admin, agent } = await localClients(hub);
    const viewer = await hub.pair("view");
    for (const [op, args] of [
      ["segment.correct", { date: "2026-11-08", id: "../123", description: "样例" }],
      ["segment.delete", { date: "2026-11-08", id: "%2F", record_ids: [ulid()] }],
      ["segment.correct", { date: "2026-02-31", id: "segment", description: "样例" }],
      ["project.remove", { id: ".." }],
      ["settings.keys.put", { provider: "unknown", key: "synthetic-key" }],
      ["devices.remove", { id: viewer.device, force: true }],
      ["settings.models.put", { tiers: {}, path: "/v1/records" }],
      ["settings.general.get", { method: "DELETE" }],
      ["audio.settings.put", { retention_days: 5, extra: true }],
      ["settings.unregistered", {}],
      ["constructor", {}],
    ] as const) expect((await admin.send(op, args)).status).toBe(400);
    for (const client of [viewer, agent]) {
      for (const op of ["records.create", "segment.correct", "segment.delete", "project.remove", "facts.create",
        "settings.hub.put", "settings.models.put", "settings.keys.put", "settings.relay.put", "audio.settings.put",
        "audio.purge", "audio.sample.get", "devices.pairing.create", "devices.remove"]) {
        expect((await client.send(op, {})).status).toBe(403);
      }
    }
  } finally { await hub.dispose(); }
});

test("项目编辑仅管理设备可写，查看设备增量收到改名、事项状态和并入", async () => {
  const hub = await runningHub();
  try {
    const { admin, agent } = await localClients(hub);
    const viewer = await hub.pair("view", "android"), collector = await hub.pair("collect");
    const store = new DistillStore(hub.db);
    for (const id of ["nursery", "garden"]) {
      store.upsertProject({ id, name: id, keys: { repos: [], hosts: [], chats: [] } });
    }
    store.upsertThread({ id: "labels", title: "校对标签", project_id: "nursery", status: "active", last_ms: hub.time() });
    reviewEvidence(store, "labels", hub.time());
    const first = await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 });
    const rename = { id: "nursery", name: "春季苗圃" };
    const status = { id: "labels", status: "done" };
    const merge = { id: "nursery", target: "garden" };
    for (const client of [collector, agent, viewer]) {
      expect((await client.send("project.rename", rename)).status).toBe(403);
      expect((await client.send("thread.status", status)).status).toBe(403);
      expect((await client.send("project.merge", merge)).status).toBe(403);
    }
    expect(await admin.send("project.rename", rename)).toMatchObject({ status: 200, body: { name: rename.name } });
    expect(await admin.send("thread.status", status)).toMatchObject({ status: 200, body: { status: "done" } });
    const edited = await viewer.send<ProjectionPage>("projection.pull", { cursor: first.body.cursor, epoch: first.body.epoch });
    expect(edited.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "project", id: "nursery", data: expect.objectContaining({ name: rename.name }) }),
      expect.objectContaining({ kind: "thread", id: "labels", data: expect.objectContaining({ status: "done" }) }),
    ]));
    expect(await admin.send("project.merge", merge)).toMatchObject({ status: 200, body: { id: "garden", thread_count: 1 } });
    const merged = await viewer.send<ProjectionPage>("projection.pull", { cursor: edited.body.cursor, epoch: edited.body.epoch });
    expect(merged.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "project", id: "nursery", op: "delete" }),
      expect.objectContaining({ kind: "thread", id: "labels", data: expect.objectContaining({ project_id: "garden" }) }),
    ]));
  } finally { await hub.dispose(); }
});

test("仅远端管理 Mac 能登记 AI 身份，父设备降权或移除时撤销并审计", async () => {
  const hub = await runningHub(undefined, { local: 48613, lan: 48612 });
  try {
    const parent = await hub.pair("admin"), another = await hub.pair("admin");
    const viewer = await hub.pair("view"), collector = await hub.pair();
    const { admin: local, agent: localAgent } = await localClients(hub);
    const keys = await suite.kem.generateKeyPair();
    const agent_pk = Buffer.from(await suite.kem.serializePublicKey(keys.publicKey)).toString("base64url");
    for (const client of [local, localAgent, viewer, collector]) {
      expect((await client.send("agent.enroll", { agent_pk })).status).toBe(403);
    }
    expect((await parent.send("agent.enroll", { agent_pk: "invalid" })).status).toBe(400);
    const enrollment = await parent.send<{ device_id: string; hub_id: string }>("agent.enroll", { agent_pk });
    const { device_id, hub_id } = enrollment.body;
    expect(enrollment).toEqual({ status: 200, body: {
      device_id: expect.stringMatching(/^agent-/), hub_id: (await (await hub.settings()).json()).hub_id,
    } });
    expect(hub.db.db.prepare("SELECT role,local_only FROM devices WHERE id=?").get(device_id)).toEqual({ role: "agent", local_only: 0 });
    expect(await parent.send("agent.enroll", { agent_pk })).toEqual(enrollment);
    expect((await another.send("agent.enroll", { agent_pk })).status).toBe(409);
    const invite = await hub.invite("admin");
    expect((await (await DeviceClient.fromInvite(invite, hub.lan, keys)).pair(invite, "mac")).status).toBe(409);

    const agent = new DeviceClient(parent.hub, keys, hub.lan);
    agent.device = device_id;
    expect((await agent.send("agent.now", { tool: "codex" })).status).toBe(200);
    expect((await agent.send("agent.enroll", { agent_pk })).status).toBe(403);
    expect((await hub.settings(`/${device_id}/role`, "PUT", { role: "admin" })).status).toBe(403);

    expect((await another.send("devices.role.update", { id: parent.device, role: "view" })).status).toBe(200);
    expect((await parent.send("agent.enroll", { agent_pk })).status).toBe(403);
    await expect(agent.send("agent.now", { tool: "codex" })).rejects.toMatchObject({ status: 401 });
    const renewed = await another.send<{ device_id: string; hub_id: string }>("agent.enroll", { agent_pk });
    const replacement = renewed.body.device_id;
    expect(renewed).toEqual({ status: 200, body: { device_id: expect.stringMatching(/^agent-/), hub_id } });
    expect(replacement).not.toBe(device_id);
    agent.device = replacement;
    expect((await agent.send("agent.now", { tool: "codex" })).status).toBe(200);
    expect((await hub.settings(`/${another.device}`, "DELETE")).status).toBe(200);
    await expect(agent.send("agent.now", { tool: "codex" })).rejects.toMatchObject({ status: 401 });

    expect(hub.db.db.prepare("SELECT target FROM security_audit WHERE action='device.remove' AND detail_code='parent_revoked' ORDER BY rowid").all())
      .toEqual([{ target: device_id }, { target: replacement }]);
  } finally { await hub.dispose(); }
});

test("私密原文仅对直连管理设备显式开放，整理投影依旧隔离", async () => {
  const hub = await runningHub();
  try {
    const { admin: local } = await localClients(hub);
    const remote = await hub.pair("admin");
    const viewer = await hub.pair("view");
    const marker = "合成私密河道名录";
    const start = new Date(hub.time() - 60_000).toISOString();
    const end = new Date(hub.time() - 30_000).toISOString();
    const normal = fixture({ source: "mac.audio", kind: "span", t_start: start, t_end: end });
    const privateAudio = fixture({ source: "mac.audio", kind: "span", t_start: start, t_end: end,
      title: marker, body: "[10:00:00] 我：" + marker, sensitivity: "private" });
    const correction = fixture({ source: "manual.correction", corrects: normal.id, body: marker + "修正", sensitivity: "private" });
    expect(hub.db.ingest([normal, privateAudio, correction]).accepted).toBe(3);
    const range = { from: start, to: end };
    const requests = [
      ["records.get", { ids: [normal.id, privateAudio.id], include_corrections: true }],
      ["records.list", { q: marker, body: true }],
      ["history.segments", range],
      ["conversations.detail", { record_id: privateAudio.id }],
    ] as const;
    for (const [op, args] of requests) {
      expect((await viewer.send(op, { ...args, include_private: true })).status).toBe(403);
      expect(JSON.stringify(await remote.send(op, args))).not.toContain(marker);
      for (const client of [local, remote]) {
        const reply = await client.send(op, { ...args, include_private: true });
        expect(reply.status).toBe(200);
        if (op === "history.segments") expect(JSON.stringify(reply.body)).toContain(privateAudio.id);
        else expect(JSON.stringify(reply.body)).toContain(marker);
      }
    }
    const privateHistory = await remote.send("history.segments", { ...range, include_private: true });
    expect(privateHistory.body).toEqual(await (await hub.admin("/v1/history/segments?" + new URLSearchParams(range))).json());
    expect((await remote.send("conversations.detail", { record_id: privateAudio.id, include_private: true })).body)
      .toEqual(await (await hub.admin("/v1/conversations/" + privateAudio.id)).json());
    const pull = await local.send("projection.pull", { cursor: 0 });
    expect(pull.status).toBe(200);
    expect(JSON.stringify(pull.body)).not.toContain(marker);
    const cached = hub.db.db.prepare("SELECT payload FROM project_context_cache UNION ALL SELECT result FROM relay_receipts").all();
    expect(JSON.stringify(cached)).not.toContain(marker);
  } finally { await hub.dispose(); }
});

test("设备日记和项目时间线下推精确区间，响应放不下时仍保留正文", async () => {
  const hub = await runningHub();
  try {
    const viewer = await hub.pair("view");
    const now = localDayStartAt(hub.time()) + 12 * 60 * minute;
    hub.advance(now - hub.time());
    const start = localDayStartAt(now, -1), today = localDateString(now), date = localDateString(start);
    const at = (minutes: number, ms: number) => new Date(start + minutes * minute + ms).toISOString();
    const intervals = [{ start: at(600, 123), end: at(603, 456) }, { start: at(605, 0), end: at(610, 0) }];
    const current = fixture({ source: "codex.session", source_ref: "lighthouse#1", kind: "span",
      t_start: new Date(now - minute).toISOString(), t_end: new Date(now - 234).toISOString(),
      title: "Codex · 灯塔 · 核对图纸", body: "[我] 已核对东侧灯塔图纸。", context: { app: "codex" } });
    const publicSource = (minutes: number) => fixture({ source: "manual.note", t_start: at(minutes, 123) });
    const precise = { ...publicSource(600), source: "mac.screen", title: "Lighthouse Planner · 东侧灯塔", context: { app: "org.example.planner" } };
    const legacy = publicSource(630), hidden = { ...publicSource(660), sensitivity: "private" as const };
    expect(hub.db.ingest([current, precise, legacy, hidden]).accepted).toBe(4);
    const store = new DistillStore(hub.db);
    const project_id = "lighthouse";
    store.upsertProject({ id: project_id, name: "合成灯塔", confirmed: 1, keys: { repos: [], hosts: [], chats: [] } });
    const item = (r: ReturnType<typeof fixture>): ReviewItem => ({
      id: r.id, title: "灯塔巡检", description: "核对了灯塔入口。", t_start: r.t_start,
      t_end: new Date(Date.parse(r.t_start) + 10 * minute - 123).toISOString(),
      active_seconds: 499, sources: [r.source], apps: [], project_id, record_ids: [r.id],
      evidence: [{ id: r.id, title: r.title, at: r.t_start, source: r.source }],
    });
    const nestedMarker = "不应传播的嵌套内容";
    const injected = [
      ...intervals.map(interval => ({ ...interval, internal: { text: nestedMarker } })),
      { start: { internal: nestedMarker }, end: at(611, 0) },
    ];
    store.upsertDay({ date, detail: { record_ids: [precise.id, legacy.id], items: [
      { ...item(precise), active_intervals: injected }, item(legacy),
      { ...item(hidden), active_intervals: [{ start: at(660, 0), end: at(670, 0) }] },
    ] } });
    store.upsertDay({ date: today, detail: { items: [] } });

    const timing = { ts: new Date(now).toISOString() };
    const synced = await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 }, timing);
    expect(synced).toMatchObject({ status: 200 });
    const previousChange = synced.body.changes.find(change => change.kind === "day" && change.id === date)!;
    const todayChange = synced.body.changes.find(change => change.kind === "day" && change.id === today)!;
    type DayPayload = { detail: { items: ReviewItem[] } | null; drafts?: DraftItem[] };
    const previous = previousChange.data as DayPayload;
    const live = todayChange.data as DayPayload;
    expect(previous.detail?.items.map(row => row.id)).toEqual([precise.id, legacy.id]);
    expect(previous.detail?.items[0]?.active_intervals).toEqual(intervals);
    expect(previous.detail?.items[0]?.devices).toEqual([precise.device]);
    expect(previous.detail?.items[0]?.apps).toEqual([{ source: "mac.screen", app: "org.example.planner", name: "Lighthouse Planner" }]);
    expect(previous.detail?.items[1]).not.toHaveProperty("active_intervals");
    expect(live.drafts).toMatchObject([{ id: current.id, active_intervals: [{ start: current.t_start, end: current.t_end }] }]);
    expect(live.drafts?.[0]?.devices).toEqual([current.device]);
    expect(live.drafts?.[0]?.apps).toEqual([{ source: "codex.session", app: "codex", name: "Codex" }]);
    expect(JSON.stringify(synced.body)).not.toContain(nestedMarker);

    const byProject = await viewer.send<{ days: { date: string; items: ReviewItem[] }[]; next_cursor: string | null }>(
      "timeline.query", { project_id }, timing);
    expect(byProject.status).toBe(200);
    expect(byProject.body.days).toEqual([{ date, items: [previous.detail!.items[1]!, previous.detail!.items[0]!] }]);

    const projection = new Projection(hub.db, now);
    // The hub's 250 ms projection timer may publish today's draft again after the pull above, as a newer
    // change. Compare against the current version, read synchronously so no timer can run in between.
    const latest = projection.pull(viewer.device!, { cursor: 0, epoch: synced.body.epoch, limit: 200 }).changes;
    for (const { kind, id } of [previousChange, todayChange]) {
      const full = latest.find(change => change.kind === kind && change.id === id)!;
      const compact = structuredClone(full);
      const payload = compact.data as DayPayload;
      for (const row of [...(payload.detail?.items ?? []), ...(payload.drafts ?? [])]) delete row.active_intervals;
      const max = 1024 + Buffer.byteLength(JSON.stringify(compact)) + 1;
      const small = projection.pull(viewer.device!, { cursor: full.seq - 1, epoch: synced.body.epoch, limit: 1 }, max);
      expect(small.changes).toEqual([compact]);
    }
    const expected = structuredClone(byProject.body);
    delete expected.days[0]!.items[1]!.active_intervals;
    const max = Buffer.byteLength(JSON.stringify({ status: 200, body: { ...expected, next_cursor: date } }));
    expect(projection.read("timeline.query", { project_id }, max)).toEqual(expected);
  } finally { await hub.dispose(); }
});

test("oversized remote search results include a matching passage only from a visible requested body", () => {
  const h = setup();
  try {
    const longBody = "Notes from the garden tour. ".repeat(450);
    const record = fixture({ title: "Garden archive", body: longBody + "The Maple sketch is ready. Violet is next." });
    const hidden = fixture({ title: "Private note", body: record.body + " Hidden greenhouse.", sensitivity: "private" });
    expect(h.db.ingest([record, hidden]).accepted).toBe(2);
    const projection = new Projection(h.db, Date.now());
    const max = 4096;
    const list = (q: string, body: boolean) => projection.read("records.list", { q, body }, max);
    const page = list("violet maple", true);
    expect(page).toMatchObject({ records: [{ id: record.id, body_truncated: true,
      search_snippet: { match: "Maple", after: " sketch is ready. Violet is next." } }], next_cursor: null });
    const json = JSON.stringify(page);
    expect(Buffer.byteLength(json)).toBeLessThan(max);
    expect(json).not.toContain('"body":');
    expect(json).not.toContain(hidden.id);
    expect(JSON.stringify(list("violet maple", false))).not.toContain("search_snippet");
    expect(list("archive", true)).toMatchObject({ records: [{ id: record.id, body_truncated: true }] });
    expect(JSON.stringify(list("archive", true))).not.toContain("search_snippet");
    expect(JSON.stringify(list("", true))).not.toContain("search_snippet");
  } finally { h.cleanup(); }
});

test("设备操作 days.active 遵守私密边界与权限控制，并与本机 HTTP 口径一致", async () => {
  const hub = await runningHub();
  try {
    const { admin: local } = await localClients(hub);
    const remote = await hub.pair("admin");
    const viewer = await hub.pair("view");
    const collector = await hub.pair("collect");
    const store = new DistillStore(hub.db);

    const localIso = (dayNum: number, hour = 10) => new Date(2026, 7, dayNum, hour, 0, 0, 0).toISOString();
    const pubRec = fixture({ source: "manual.note", t_start: localIso(3), title: "合成公开笔记", body: "核对灯塔巡检记录。" });
    const privOnlyRec = fixture({ source: "manual.note", t_start: localIso(5), title: "合成私密笔记", body: "私密内容。", sensitivity: "private" });
    const pubBaseRec = fixture({ source: "manual.note", t_start: localIso(7), title: "待修正记录", body: "初稿。" });
    const privCorrRec = fixture({ source: "manual.correction", corrects: pubBaseRec.id, t_start: localIso(7, 11), body: "改为私密。", sensitivity: "private" });
    const distilledPubRec = fixture({ source: "manual.note", t_start: localIso(9), title: "整理依据", body: "完成步道路线核对。" });
    expect(hub.db.ingest([pubRec, privOnlyRec, pubBaseRec, privCorrRec, distilledPubRec]).accepted).toBe(5);

    store.upsertDay({
      date: "2026-08-05",
      detail: {
        summary: "私密总结",
        record_ids: [privOnlyRec.id],
        items: [{
          id: "priv-seg", title: "私密段", description: "包含私密内容。", t_start: privOnlyRec.t_start, t_end: privOnlyRec.t_start,
          active_seconds: 60, sources: ["manual.note"], apps: [{ source: "manual.note", app: null }],
          record_ids: [privOnlyRec.id], project_id: null,
          evidence: [{ id: privOnlyRec.id, at: privOnlyRec.t_start, source: "manual.note", title: privOnlyRec.title }],
        }],
      },
    });
    store.upsertDay({
      date: "2026-08-09",
      detail: {
        summary: "完成了步道路线核对。",
        record_ids: [distilledPubRec.id],
        items: [{
          id: "pub-seg", title: "核对步道路线", description: "完成了石桥到林场的核对。", t_start: distilledPubRec.t_start, t_end: distilledPubRec.t_start,
          active_seconds: 120, sources: ["manual.note"], apps: [{ source: "manual.note", app: null }],
          record_ids: [distilledPubRec.id], project_id: null,
          evidence: [{ id: distilledPubRec.id, at: distilledPubRec.t_start, source: "manual.note", title: distilledPubRec.title }],
        }],
      },
    });

    // 普通查看态与未带 include_private 的远端管理态不泄露仅含私密记录（含私密修正）的日期
    expect(await viewer.send("days.active", { month: "2026-08" })).toEqual({
      status: 200,
      body: { month: "2026-08", dates: ["2026-08-03", "2026-08-09"] },
    });
    expect(await remote.send("days.active", { month: "2026-08" })).toEqual({
      status: 200,
      body: { month: "2026-08", dates: ["2026-08-03", "2026-08-09"] },
    });
    expect((await viewer.send("days.active", { month: "2026-08", include_private: true })).status).toBe(403);
    expect((await collector.send("days.active", { month: "2026-08" })).status).toBe(403);

    // 直连管理设备（本机/远端）带 include_private: true 与本机 HTTP 一致
    const httpBody = await (await hub.admin("/v1/days/active?month=2026-08")).json();
    expect(httpBody).toEqual({ month: "2026-08", dates: ["2026-08-03", "2026-08-05", "2026-08-07", "2026-08-09"] });
    expect(await local.send("days.active", { month: "2026-08", include_private: true })).toEqual({ status: 200, body: httpBody });
    expect(await remote.send("days.active", { month: "2026-08", include_private: true })).toEqual({ status: 200, body: httpBody });

    const time_zone = "Asia/Tokyo";
    const shiftedHttp = await (await hub.admin("/v1/days/active?month=2026-08&time_zone=Asia%2FTokyo")).json();
    expect(await local.send("days.active", { month: "2026-08", time_zone, include_private: true }))
      .toEqual({ status: 200, body: shiftedHttp });
    const tokyoDate = (instant: string) => new Intl.DateTimeFormat("en-CA", { timeZone: time_zone,
      year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(instant));
    expect(await viewer.send("days.active", { month: "2026-08", time_zone })).toEqual({ status: 200,
      body: { month: "2026-08", time_zone, dates: [pubRec, distilledPubRec].map(r => tokyoDate(r.t_start)) } });

    // 非法月份参数返回 400
    expect((await viewer.send("days.active", { month: "2026-13" })).status).toBe(400);
    expect((await viewer.send("days.active", {})).status).toBe(400);
  } finally { await hub.dispose(); }
});

test("管理设备只看到其他远程设备的安全事件，确认跨重启且只存事件 ID 与时间", async () => {
  const hub = await runningHub();
  const root = "/v1/settings/security-events";
  const list = "settings.security-events.list", ack = "settings.security-events.ack";
  try {
    const { admin: local, agent } = await localClients(hub);
    const remote = await hub.pair("admin");
    const viewer = await hub.pair("view");
    const phone = await hub.pair();
    const provider = "openai-compatible", key = "synthetic-key-123";
    const putKey = (client: DeviceClient) => client.send("settings.keys.put", { provider, key });
    const role = (client: DeviceClient, next: PairingRole) => client.send("devices.role.update", { id: viewer.device, role: next });

    expect(await (await hub.settings()).json()).toMatchObject({ current_device_id: local.device });
    expect(await remote.send("devices.list", {})).toMatchObject({ body: { current_device_id: remote.device } });
    expect((await (await hub.admin(root)).json()).events.map((event: { action: string }) => event.action)).toEqual(["pair.complete"]);
    expect(await remote.send(list, {})).toEqual({ status: 200, body: { events: [] } });

    expect((await putKey(local)).status).toBe(200);
    expect((await role(local, "collect")).status).toBe(200);
    expect((await hub.admin("/v1/settings/keys/" + provider, "PUT", { key })).status).toBe(200);
    expect((await hub.settings("/" + viewer.device + "/role", "PUT", { role: "view" })).status).toBe(200);
    expect((await role(remote, "collect")).status).toBe(200);
    expect((await putKey(remote)).status).toBe(200);

    const pending = await (await hub.admin(root)).json() as { events: { id: string; action: string; at: string }[] };
    expect(pending.events.map(x => x.action).sort()).toEqual(["device.role_change", "key.set", "pair.complete"]);
    const event = pending.events.find(x => x.action === "key.set")!;
    expect(Object.keys(event).sort()).toEqual(["action", "at", "id"]);
    expect(await local.send(list, {})).toEqual({ status: 200, body: pending });
    expect(await remote.send(list, {})).toEqual({ status: 200, body: { events: [] } });
    expect((await remote.send(ack, { id: event.id })).status).toBe(404);

    const ackPath = root + "/" + event.id + "/ack";
    for (const [path, method] of [[root, "GET"], [ackPath, "POST"]] as const) {
      const url = new URL(path, hub.origin);
      expect((await fetch(url, { method })).status).toBe(401);
      expect((await fetch(url, { method, headers: { Authorization: "Bearer " + hub.config.agentToken } })).status).toBe(403);
      expect((await fetch(hub.lan + path, { method })).status).toBe(404);
    }
    expect((await hub.settings("/" + viewer.device + "/role", "PUT", { role: "view" })).status).toBe(200);
    for (const client of [viewer, phone, agent]) {
      expect((await client.send(list, {})).status).toBe(403);
      expect((await client.send(ack, { id: event.id })).status).toBe(403);
    }

    // Removing the authenticated actor does not turn its older events into local events.
    expect((await hub.settings("/" + remote.device, "DELETE")).status).toBe(200);
    expect((await (await hub.admin(root)).json()).events).toEqual(pending.events);
    expect(await local.send(ack, { id: event.id })).toEqual({ status: 200, body: { ok: true } });
    const stored = hub.db.db.prepare("SELECT * FROM security_event_acknowledgements").all();
    expect(stored).toEqual([{ event_id: event.id, acknowledged_at: expect.any(String) }]);
    expect((await hub.admin(ackPath, "POST")).status).toBe(200);
    expect(hub.db.db.prepare("SELECT * FROM security_event_acknowledgements").all()).toEqual(stored);
    await hub.restart();
    expect(await (await hub.admin(root)).json()).toEqual({ events: pending.events.filter(x => x.id !== event.id) });
    const pairingEvent = pending.events.find(x => x.action === "pair.complete")!;
    expect((await hub.admin(root + "/" + pairingEvent.id + "/ack", "POST")).status).toBe(200);
    expect((await (await hub.admin(root)).json()).events.map((x: { action: string }) => x.action)).toEqual(["device.role_change"]);
    pruneSecurityAudit(hub.db.db, Date.now() + 91 * 24 * 60 * minute);
    expect(hub.db.db.prepare("SELECT * FROM security_event_acknowledgements").all()).toEqual([]);
  } finally { await hub.dispose(); }
});

test("写入模型密钥期间移除远程设备，仍会提示远程操作", async () => {
  const writing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const hub = await runningHub(async () => { writing.resolve(); await resume.promise; });
  try {
    await localClients(hub);
    const remote = await hub.pair("admin");
    const operation = remote.send("settings.keys.put", { provider: "openai-compatible", key: "synthetic-key-123" });
    await Promise.race([writing.promise, operation.then(() => { throw new Error("模型密钥写入未开始"); })]);
    expect((await hub.settings("/" + remote.device, "DELETE")).status).toBe(200);
    resume.resolve();
    expect((await operation).status).toBe(200);
    const pending = await (await hub.admin("/v1/settings/security-events")).json() as { events: { action: string }[] };
    expect(pending.events.map(x => x.action).sort()).toEqual(["key.set", "pair.complete"]);
  } finally {
    resume.resolve();
    await hub.dispose();
  }
});

test("历史导入仅远端管理 Mac 可用，拒绝冒充现有或导入授权后配对的设备", async () => {
  const hub = await runningHub(undefined, { local: 48620, lan: 48621 });
  try {
    const admin = await hub.pair("admin"), viewer = await hub.pair("view"), other = await hub.pair("admin");
    const { hub_id } = await (await hub.settings()).json() as { hub_id: string };
    const begin = { hub_id, snapshot_id: "b".repeat(64),
      identities: [{ device: "mac", kind: "mac", sources: ["mac.screen"] }] };
    expect((await viewer.send("history.import.begin", begin)).status).toBe(403);
    const moveToLocal = hub.db.db.prepare("UPDATE devices SET local_only=1 WHERE id=?");
    moveToLocal.run(other.device);
    const local = new DeviceClient(other.hub, other.keys, hub.origin);
    local.device = other.device;
    expect((await local.send("history.import.begin", begin)).status).toBe(403);
    expect(await admin.send("history.import.begin", { ...begin, identities: [{ ...begin.identities[0], device: other.device }] }))
      .toEqual({ status: 403, body: { error: "device_collision" } });
    const futureIdentity = "mac-zzzzzzzz";
    const started = await admin.send<{ session_id: string }>("history.import.begin", { ...begin,
      identities: [...begin.identities, { device: futureIdentity, kind: "mac", sources: ["mac.screen"] }] });
    expect(started.status).toBe(200);
    hub.db.db.prepare("INSERT INTO issued_device_ids VALUES(?)").run(futureIdentity);
    const record = fixture({ device: futureIdentity });
    expect(await admin.send("history.import.batch", { session_id: started.body.session_id, batch_number: 1, records: [{ ...record, distill_excluded: true }] }))
      .toMatchObject({ status: 200, body: { items: [{ id: record.id, status: "rejected", code: "device_collision" }] } });
    expect(hub.db.get(record.id)).toBeNull();
  } finally { await hub.dispose(); }
});

test("audio recovery confirms only the same saved transcript after a lost reply", async () => {
  const h = await runningHub();
  try {
    const pc = await h.pair("collect", "windows");
    const id = ulid();
    const audio = fixture({ id, device: pc.device!, source: "windows.audio", source_ref: id,
      capture: { method: "asr" }, body: "先检查冷库的温度。", kind: "span", t_end: "2026-11-08T10:02:00+08:00" });
    const payload = { device: pc.device, records: [audio], verify_audio_duplicate: true };
    expect(await pc.send("ingest", payload)).toMatchObject({ status: 200, body: { accepted: 1 } });
    const retry = await h.admin("/v1/ingest", "POST", payload);
    expect(await retry.json()).toMatchObject({ duplicates: 1, verified_duplicates: 1 });
    expect((await pc.send("ingest", { ...payload, records: [{ ...audio, body: "把温度记在值班表上。" }] })).body)
      .toMatchObject({ accepted: 0, duplicates: 1, verified_duplicates: 0 });
    const secondPC = await h.pair("collect", "windows");
    expect((await secondPC.send("ingest", { ...payload, records: [{ ...audio, device: secondPC.device }] })).body)
      .toMatchObject({ accepted: 0, duplicates: 1, verified_duplicates: 0 });
    expect((await pc.send("ingest", { records: [audio] })).body).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    expect((await pc.send("delete", { ids: [id] })).status).toBe(200);
    expect((await pc.send("ingest", payload)).body).toMatchObject({ accepted: 0, duplicates: 1, verified_duplicates: 0 });
    expect(h.db.get(id)).toBeNull();
  } finally { await h.dispose(); }
});

test("browsing by day lists only the sources this reader can search, including file plugins", async () => {
  const h = await runningHub();
  try {
    const when = "2026-11-26T10:00:00.000Z";
    const bounded = { from: "2026-11-26T00:00:00.000Z", to: "2026-11-26T23:59:59.999Z" };
    const wanted = fixture({ source: "mac.audio", t_start: when, body: "温室风机有低频共振。" });
    const other = fixture({ source: "plugin.field", t_start: bounded.to, body: "叶片已经展开。" });
    const privateRow = fixture({ source: "manual.note", t_start: when, sensitivity: "private" });
    const later = fixture({ source: "mac.screen", t_start: "2026-11-27T00:00:00.000Z" });
    expect(h.db.ingest([wanted, other, privateRow, later]).accepted).toBe(4);
    const before = await h.admin("/v1/records/sources?" + new URLSearchParams(bounded));
    expect(await before.json()).toEqual({ sources: ["mac.audio", "manual.note", "plugin.field"] });
    const reader = await h.pair("view");
    expect(await reader.send("records.sources", bounded)).toEqual({ status: 200, body: { sources: ["mac.audio", "plugin.field"] } });
    const browse = (await reader.send("records.list", { ...bounded, source: "mac.audio", body: true })).body as { records: { id: string; body: string }[] };
    expect(browse.records.map(row => [row.id, row.body])).toEqual([[wanted.id, wanted.body]]);
    expect((await reader.send("records.sources", { ...bounded, include_private: true })).status).toBe(403);
    const hidden = fixture({ source: "manual.correction", corrects: wanted.id, t_start: when, sensitivity: "private" });
    expect(h.db.ingest([hidden]).accepted).toBe(1);
    expect((await reader.send("records.sources", bounded)).body).toEqual({ sources: ["plugin.field"] });
    expect((await reader.send("records.sources", { from: bounded.to, to: bounded.from })).status).toBe(400);
  } finally { await h.dispose(); }
});

test("a paired admin can diagnose a rejected upload over the encrypted device protocol", async () => {
  const hub = await runningHub();
  try {
    const admin = await hub.pair("admin", "windows"), viewer = await hub.pair("view");
    const invalid = await viewer.send("ingest",{records:[{body:"fictional-private-record"}]});
    expect(invalid.status).toBe(200);
    const ticket = await admin.send<{id:string}>("diagnostic.case.create",{category:"sync",minutes:15});
    expect(ticket.status).toBe(201);
    const report = await admin.send("diagnostic.case.get",{id:ticket.body.id});
    expect(report.status).toBe(200);
    expect(report.body).toMatchObject({summary:{failures:[{operation:"ingest",error_code:"invalid_input"}]}});
    expect(JSON.stringify(report.body)).not.toContain("fictional-private-record");
    for (const op of ["operations.list","diagnostic.case.create","diagnostic.case.get"]) {
      expect((await viewer.send(op,op.endsWith(".get") ? {id:ticket.body.id} : {})).status).toBe(403);
    }
    const secondAdmin = await hub.pair("admin");
    expect((await secondAdmin.send("devices.role.update", { id: admin.device, role: "view" })).status).toBe(200);
    expect((await admin.send("diagnostic.case.get", {id:ticket.body.id})).status).toBe(403);
  } finally { await hub.dispose(); }
});

test("offline events join only their sender's upload, including late arrivals, retries and restart", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("collect","android");
    const desktop = await hub.pair("admin","windows");
    expect(await phone.send("operations.capabilities",{})).toMatchObject({
      status:200,body:recentDiagnostics.mixed_batches.new_capabilities,
    });
    const observation = {...recentDiagnostics.valid.find(e=>e.operation === "ui.button")!, at_ms:Date.now()};
    expect(await phone.send("operations.publish",{events:[observation]})).toMatchObject({status:200,body:{accepted:1,gaps:0}});
    expect(new OperationLog(hub.db).list(new URLSearchParams({operation:"ui.button"})).runs).toMatchObject([
      {device:phone.device,attrs:{button_id:"retry"}},
    ]);
    const trace_key = "a".repeat(32), operation = "sync.upload", now = Date.now()-2000;
    const context = (seq: number) => ({trace_key,operation,seq});
    const event = (seq: number, phase: string, outcome = "running", attrs = {}) => ({
      ...context(seq),at_ms:now+seq,phase,outcome,attrs,
    });
    const invalid = {records:[{body:"fictional private content"}],operation_context:context(3)};
    expect((await phone.send("ingest",invalid)).body).toMatchObject({accepted:0,rejected:[expect.anything()]});
    const log = new OperationLog(hub.db);
    const list = () => log.list(new URLSearchParams({operation}));
    const id = list().runs[0]!.trace_id;
    expect(log.trace(id)).toMatchObject({incomplete:true,root_causes:[],run:{device:phone.device,status:"running"}});
    expect(log.trace(id).events.map(e => e.operation)).toEqual(["ingest","ingest"]);

    const records = [fixture({device:phone.device!,source:"android.audio"})];
    expect((await phone.send("ingest",{records,operation_context:context(5)})).body).toMatchObject({accepted:1});
    const late = [event(7,"result","succeeded"),event(6,"state","running",{status:"acknowledged"}),event(1,"intent"),event(2,"accepted")];
    expect(await phone.send("operations.publish",{events:late})).toMatchObject({status:200,body:{accepted:4,gaps:0}});
    expect(log.trace(id).incomplete).toBe(true);
    await hub.restart();
    expect((await phone.send("operations.publish",{events:late})).body).toEqual({accepted:4,gaps:0});
    const retry = [event(3,"attempt","running",{status:"sending"}),event(4,"error","failed",{error_code:"invalid_input",retryable:true}),event(5,"attempt","running",{status:"sending"})];
    expect((await phone.send("operations.publish",{events:retry})).status).toBe(200);
    const trace = log.trace(id);
    expect(trace).toMatchObject({run:{status:"succeeded"},incomplete:false,root_causes:[]});
    const lastDevice = trace.events.filter(e => e.component === "collector");
    expect(lastDevice.map(e => e.producer_seq)).toEqual([1,2,3,4,5,6,7]);
    const acknowledged = lastDevice.find(e => e.attrs.status === "acknowledged")!;
    const accepted = trace.events.find(e => e.attrs.origin_seq === 5)!;
    const finished = trace.events.find(e => e.span_id === accepted.span_id && e.phase === "result")!;
    const order = trace.events.map(e => e.event_id);
    expect(order.indexOf(accepted.event_id)).toBeGreaterThan(order.indexOf(lastDevice[4]!.event_id));
    expect(order.indexOf(acknowledged.event_id)).toBeGreaterThan(order.indexOf(finished.event_id));

    const other = [event(1,"intent"),event(2,"accepted"),event(3,"result","failed",{error_code:"storage"})];
    expect((await desktop.send("operations.publish",{events:other})).status).toBe(200);
    expect(list().runs).toHaveLength(2);
    const own = list().runs.find(r => r.device === desktop.device)!;
    expect(log.trace(own.trace_id)).toMatchObject({incomplete:false,root_causes:[{attrs:{error_code:"storage"}}]});
    expect((await phone.send("operations.publish",{device:desktop.device,events:other})).status).toBe(400);
    const gap = {id:"b".repeat(32),from_ms:now,to_ms:Date.now(),dropped:3};
    expect((await phone.send("operations.publish",{events:[],gaps:[gap]})).body).toEqual({accepted:0,gaps:1});
    expect((await phone.send("operations.publish",{events:[],gaps:[gap]})).status).toBe(200);
    expect(log.trace(id).incomplete).toBe(true);
    const report = await desktop.send<{id:string}>("diagnostic.case.create",{minutes:15,trace_ids:[own.trace_id]});
    const detail = await desktop.send("diagnostic.case.get",{id:report.body.id});
    expect(detail.body).toMatchObject({summary:{dropped_events:0,incomplete:false,failures:[{error_code:"storage"}]}});
    const all = await desktop.send("diagnostic.case.create",{minutes:15,category:"sync"});
    expect(all.body).toMatchObject({summary:{dropped_events:3,incomplete:true}});
    for (const value of [trace,detail.body,all.body]) {
      expect(JSON.stringify(value)).not.toContain(trace_key);
      expect(JSON.stringify(value)).not.toContain("fictional private content");
    }
  } finally { await hub.dispose(); }
});

test("remote draft writes verify full membership and share the existing atomic delete limit", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair("view", "android");
    const admin = await hub.pair("admin");
    const start = localDayStartAt(hub.time(), -1) + 9 * 60 * minute, date = localDateString(start);
    const batch = (offset: number) => fixture({ device: phone.device!, source: "codex.session",
      source_ref: "fictional-path#" + offset, kind: "span", title: "检查合成步道",
      t_start: toLocalIso(start + offset * minute), t_end: toLocalIso(start + (offset + 1) * minute),
      body: "[我] 检查了虚构步道的方向标，已经标好入口。" });
    const first = batch(0), second = batch(2);
    expect(hub.db.ingest([first]).accepted).toBe(1);
    const getDraft = async (): Promise<DraftItem> => (await (await hub.admin(`/v1/days/${date}`)).json()).drafts[0];
    const draft = await getDraft();
    const body = { date, id: draft.id, t_start: draft.t_start, record_ids: draft.record_ids, expected_description: draft.excerpt };
    const description = "确认虚构步道东侧入口。";
    expect((await phone.send("segment.correct", { ...body, description })).status).toBe(403);
    expect((await phone.send("segment.delete", body)).status).toBe(403);
    expect(await admin.send("segment.correct", { ...body, description })).toMatchObject({ status: 200, body: { item: { excerpt: description } } });
    expect(hub.db.ingest([second]).accepted).toBe(1);
    expect((await admin.send("segment.correct", { ...body, description })).status).toBe(409);
    expect((await admin.send("segment.delete", body)).status).toBe(409);
    const current = { ...body, expected_description: description, record_ids: (await getDraft()).record_ids };
    expect(current.record_ids).toEqual([first.id, second.id]);
    auditSecurity(hub.db.db, "remote.delete", { actor: admin.device!, ok: true, code: "199", now: hub.time() });
    expect((await admin.send("segment.delete", current)).status).toBe(429);
    expect(hub.db.get(first.id)).not.toBeNull();
    expect(hub.db.get(second.id)).not.toBeNull();
    expect((await getDraft()).excerpt).toBe(description);
    hub.advance(minute + 1);
    expect(await admin.send("segment.delete", current)).toEqual({ status: 200, body: { deleted: 2 } });
    expect((await admin.send("segment.delete", current)).status).toBe(404);
  } finally { await hub.dispose(); }
});

test("手机问微信转发来自哪个群：查看设备拿到群名，只采集的设备被拒", async () => {
  const h = await runningHub();
  try {
    const chat = "合成苗圃群";
    const reads = ["温室三号棚的滴灌管今天换好了", "滴灌管换好后记得把阀门拧紧，不然会漏水"].map((body, i) =>
      weChatMessage({ chat, sender: "苗圃老周", at: `2026-12-10T10:0${i}:00+08:00`, body }));
    expect(h.db.ingest(reads).accepted).toBe(2);
    const messages = reads.map(record => ({ sender: "Grove Zhou", t: Date.parse(record.t_start), body: record.body }));
    const viewer = await h.pair("view", "android");
    expect(await viewer.send("wechat.forward.match", { messages })).toEqual({
      status: 200, body: { chat, speakers: { "Grove Zhou": "other" } },
    });
    expect((await viewer.send("wechat.forward.match", { messages: [] })).status).toBe(400);
    const collector = await h.pair("collect", "android");
    expect((await collector.send("wechat.forward.match", { messages })).status).toBe(403);
  } finally { await h.dispose(); }
});

test.skipIf(process.platform !== "darwin")("paired device receipts flush changed records only after the nonce transaction commits", async () => {
  const hub = await runningHub();
  try {
    const phone = await hub.pair();
    const records = [1, 2].map(() => fixture({ source: "android.audio", capture: { method: "asr" },
      device: phone.device!, source_ref: ulid() }));
    const committed: number[] = [];
    const sync = files.syncDirectory;
    const spy = spyOn(files, "syncDirectory").mockImplementation(path => {
      if (path === hub.dir && !hub.db.db.inTransaction) {
        committed.push(records.filter(record => hub.db.stored(record.id)).length);
      }
      sync(path);
    });
    try {
      expect((await phone.send("ingest", { records })).body).toMatchObject({ accepted: 2 });
      expect((await phone.send("ingest", { records })).body).toMatchObject({ duplicates: 2 });
      expect((await phone.send("delete", { ids: records.map(r => r.id) })).body).toMatchObject({ deleted: 2 });
      expect(committed).toEqual([2, 0]);
    } finally { spy.mockRestore(); }
  } finally { await hub.dispose(); }
});

test("audio.sync sends optional transcription terms only to the registered local Mac", async () => {
  const hub = await runningHub();
  try {
    const { admin } = await localClients(hub);
    const remote = await hub.pair("admin", "mac");
    const phone = await hub.pair("collect", "android");
    expect((await admin.send("audio.sync", {})).body).not.toHaveProperty("transcription_terms");
    expect((await admin.send("audio.sync", { local_terms: 1 })).body).toMatchObject({ transcription_terms: [] });
    for (const client of [remote, phone]) {
      const response = await client.send("audio.sync", { local_terms: 1 });
      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty("transcription_terms");
    }
  } finally { await hub.dispose(); }
});
