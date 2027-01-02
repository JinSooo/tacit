import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import { linkedBackup } from "../src/linked-backup.ts";
import { restoreDpapiRoot } from "../src/secrets/dpapi.ts";
import { recordingSecret } from "../src/linked-archive.ts";
import { base32, suite } from "../src/devices/envelope.ts";
import { listBackupPoints } from "../src/incremental-backup.ts";
import type { DeviceClient } from "../src/devices/client.ts";
import type { HubDB } from "../src/db.ts";
import { fixture } from "./helpers.ts";

export async function checkLinkedRecordings(folder: string, path: string, db: HubDB, client: DeviceClient, slot: string, windows: boolean) {
  const source = join(folder, "source"), fresh = join(folder, "new"), restored = join(folder, "restored");
  for (const dir of [source, fresh, restored]) mkdirSync(dir, { mode: 0o700 });
  const key = randomBytes(32), device = client.device!, generation = 3;
  const pk = Buffer.from(await suite.kem.serializePublicKey(client.hub));
  const hub_id = base32(createHash("sha256").update(pk).digest().subarray(0, 16)), hub_pk = pk.toString("base64url");
  const remote = { hub_id, hub_pk, dir: "remote-" + hub_id };
  const route = join(source, remote.dir), active = join(route, "audio-generation-" + generation);
  mkdirSync(route);
  const bind = (phase: string) => writeFileSync(join(source, "hub-binding.json"),
    JSON.stringify({ version: 1, target: "remote", generation, phase, remote }), { mode: 0o600 });
  bind("committed");
  writeFileSync(join(route, "collector-link.json"), JSON.stringify({ hub_id, hub_pk, mode: "remote", role: "admin", device_id: device }),
    { mode: 0o600 });
  const root = windows ? active : join(active, "audio");
  const media = Buffer.concat([windows ? Buffer.from("fLaC") : Buffer.from([255, 241]), randomBytes(545_000)]);
  const seal = (value: Buffer, aad = "") => {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
  };
  const exampleDay = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  function add(base: string, kind: "done" | "cut" | "alien" | "open", date = exampleDay) {
    const id = ulid(), record = windows ? id : ulid();
    const dir = join(base, date, id), times = { t_start: date + "T10:00:00+08:00", t_end: date + "T10:01:00+08:00" };
    mkdirSync(dir, { recursive: true });
    const meta = { ...times, id, status: kind === "open" ? kind : "done", segments: [{ ...times, file: "mic-0001.enc", track: "mic" }],
      transcript_device: kind === "alien" ? "win-aaaaaaaa" : device, saved_transcript_id: kind === "alien" ? ulid() : record };
    writeFileSync(join(dir, "meta.json"), Buffer.concat([Buffer.from("RAAE1"), seal(Buffer.from(JSON.stringify(meta)), "meta.json")]));
    writeFileSync(join(dir, "mic-0001.enc"), seal(media));
    if (kind === "cut") writeFileSync(join(dir, ".cut-fence"), "");
    const row = fixture({ id: record, source: windows ? "windows.audio" : "mac.audio", device, source_ref: id,
      kind: "span", ...times, capture: { method: "asr" } });
    expect(db.ingest([row]).accepted).toBe(1);
    return { id, dir, record };
  }
  const original = add(root, "done");
  const expired = add(root, "done", new Date(Date.now() - 18 * 86_400_000).toISOString().slice(0, 10));
  writeFileSync(join(expired.dir, "retention.enc"), seal(Buffer.from("true")));
  add(root, "alien"); add(root, "cut"); add(root, "open");
  add(join(source, "audio"), "done");
  add(join(route, "audio-generation-2", windows ? "" : "audio"), "done");
  const identity = { generation, hub_id, device_id: device };
  // On Windows also exercise the production path with a synthetic DPAPI
  // key in the temporary directory. Never read or provision a Mac keychain.
  const winNative = windows && process.platform === "win32";
  if (winNative) restoreDpapiRoot(source, randomBytes(32), undefined, key);
  async function pipe(action: "status" | "prepare" | "enable") {
    const command = spawn(process.execPath, ["--no-env-file", join(import.meta.dir, "../src/cli.ts"),
      "backup", "linked", "--data-dir", source], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, RA_DATA_DIR: source, RA_HUB_MODE: "mac",
        RA_SECRET_BACKEND: windows ? "dpapi" : "sealed-file" },
      stdio: "pipe", timeout: 15_000,
    });
    const finished = once(command, "exit");
    const frames: string[] = [];
    let response: Awaited<ReturnType<typeof linkedBackup>> | undefined;
    try {
      command.stdin.write(JSON.stringify({ ...identity, action, ...(action !== "status" ? { slot } : {}) }) + "\n");
      for await (const line of createInterface({ input: command.stdout })) {
        const row = JSON.parse(line);
        if (row.send) {
          frames.push(row.send.action);
          command.stdin.write(JSON.stringify(await client.send("backup.transfer", row.send)) + "\n");
        } else {
          expect(!!row.result.secret).toBe(action === "prepare");
          response = row.result;
          expect(response?.slot === slot && response?.enabled === (action === "enable") && response?.available).toBe(true);
          frames.push("result");
          command.stdin.end();
        }
      }
      expect((await finished)[0]).toBe(0);
      expect(frames).toEqual(action === "enable" ? ["status", "proof", "begin", "chunk", "chunk", "finish", "result"] : ["status", "result"]);
      if (!response) throw Error("missing linked result");
      return response;
    } finally { if (command.exitCode === null) command.kill(); }
  }
  if (windows === (process.platform === "win32")) await pipe("status");
  const calls: string[] = [];
  let change: ((action: string) => void) | undefined;
  const call = (action: string, tag?: string) => linkedBackup(source, { ...identity, action, slot: tag },
    async request => {
      calls.push(String(request.action));
      change?.(String(request.action));
      const reply = await client.send("backup.transfer", request);
      if (request.action === "proof") expect(reply.body).not.toHaveProperty("through");
      return reply;
    }, { audioKey: () => Buffer.from(key), windows });
  const summary = await call("status");
  expect(summary.slot).toBe(slot);
  expect(summary.library_backup?.target).toBe("drive");
  const readOwn = (library_backup: unknown) => linkedBackup(source, { ...identity, action: "status" }, async () =>
    ({ status: 200, body: { available: false, library_backup } }), { audioKey: () => Buffer.from(key), windows });
  const saved = { target: "cloud", last: new Date().toISOString(), records: 1 } as const;
  expect((await readOwn({ ...saved, path: "unrelated", account: "hidden" })).library_backup).toEqual(saved);
  expect((await readOwn({ ...saved, records: -1 })).library_backup).toBeUndefined();
  expect((await call("enable", slot)).enabled).toBe(false);
  expect((await call("prepare", crypto.randomUUID())).secret).toBeUndefined();
  const prepared = winNative ? await pipe("prepare") : await call("prepare", slot);
  expect(!!prepared.secret).toBe(true);
  const secret = prepared.secret!;
  expect(prepared.enabled).toBe(false);
  expect(existsSync(join(source, "linked-audio-backup.json"))).toBe(false);
  expect(readFileSync(join(source, "linked-audio-key.json"), "utf8").includes(secret)).toBe(false);
  expect((await call("scheduled")).enabled).toBe(false);
  expect(calls.includes("begin")).toBe(false);
  const first = winNative ? await pipe("enable") : await call("enable", slot);
  expect(first).toMatchObject({ enabled: true, available: true, recordings: 1, pending: 3 });
  expect(first.secret).toBeUndefined();
  expect(readFileSync(join(source, "linked-audio-backup.json"), "utf8").includes(secret)).toBe(false);
  if (!winNative) expect(calls.filter(x => x === "chunk").length).toBeGreaterThan(1);
  const target = join(path, "Devices", first.file!);
  const bytes = readFileSync(target);
  const setting = db.db.prepare("INSERT OR REPLACE INTO audio_settings(k,v) VALUES('retention_days',?)");
  const proof = async () => (await client.send("backup.transfer", { action: "proof", slot })).body as
    { allowed: { id: string }[]; expired: { id: string }[] };
  expect((await proof()).expired.map(row => row.id)).toEqual([expired.id]);
  setting.run("0");
  expect((await proof()).allowed.some(row => row.id === expired.id)).toBe(true);
  setting.run("7");
  expect(bytes.includes(secret) || bytes.includes(device) || bytes.includes(media.subarray(0, 32))).toBe(false);
  const count = calls.length;
  expect((await call("scheduled")).enabled).toBe(true);
  expect(calls.length).toBe(count);
  // The original is in scope at the start, but not when the receiver
  // rechecks the proof immediately before replacing the daily file.
  change = action => { if (action === "finish") setting.run("1"); };
  expect((await call("run")).issue).toBe("changed");
  expect(readFileSync(target).equals(bytes)).toBe(true);
  setting.run("7");
  change = action => {
    if (action === "finish") db.db.prepare("INSERT INTO cut_locks(owner,origin,op) VALUES(?,?,?)").run(device, original.id, "cut");
  };
  expect((await call("run")).issue).toBe("changed");
  expect(readFileSync(target).equals(bytes)).toBe(true);
  change = undefined;
  expect((await call("run")).issue).toBe("empty");
  db.db.prepare("DELETE FROM cut_locks WHERE op='cut'").run();
  change = action => {
    if (action === "chunk") writeFileSync(join(original.dir, ".cut-fence"), "");
  };
  expect((await call("run")).issue).toBe("failed");
  expect(readFileSync(target).equals(bytes)).toBe(true);
  rmSync(join(original.dir, ".cut-fence"));
  // Ongoing recording must not keep invalidating a slow upload. New material
  // goes into the next snapshot, while edits above still stop publication.
  change = action => {
    if (action === "begin" || action === "finish") add(root, "done");
  };
  expect(await call("run")).toMatchObject({ enabled: true, recordings: 1, issue: undefined });
  change = undefined;
  expect(await call("run")).toMatchObject({ enabled: true, recordings: 3, issue: undefined });
  bind("switching_back");
  expect((await call("run")).issue).toBe("changed");
  bind("committed");
  expect((await call("stop")).enabled).toBe(false);
  expect(existsSync(join(source, "linked-audio-backup.json"))).toBe(false);
  expect((await call("prepare", slot)).secret === secret).toBe(true);
  expect((await call("run")).issue).toBe("changed");
  expect((await call("scheduled")).enabled).toBe(false);
  expect(readdirSync(join(path, "Devices"))).toEqual([first.file!]);
  // The replacement computer has only the downloaded file and the separate key.
  rmSync(source, { recursive: true });
  const offline = join(folder, "download.tacit-backup");
  writeFileSync(offline, bytes);
  const [point] = listBackupPoints(offline);
  expect(point?.id).toBe("recordings");
  const verify = async (action: string, args: string[] = [], input = secret, reject = false) => {
    const processHandle = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
      "backup", action, "--data-dir", fresh, "--bundle", offline, "--point", point!.id!, "--key-stdin", "--format", "database", ...args],
      { stdin: Buffer.from(input), stderr: "pipe", stdout: "pipe", env: { PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot, RA_HUB_MODE: "mac", RA_SECRET_BACKEND: "sealed-file", RA_DATA_DIR: fresh } });
    const [code, out, err] = await Promise.all([processHandle.exited, new Response(processHandle.stdout).text(), new Response(processHandle.stderr).text()]);
    expect((out + err).includes(input)).toBe(false);
    if (reject) { expect(code).not.toBe(0); return; }
    if (code !== 0) throw Error(err.slice(-230));
    return JSON.parse(out);
  };
  await verify("verify-recovery", [], recordingSecret(), true);
  await verify("restore-local", [], secret, true);
  expect(existsSync(join(fresh, "history.db"))).toBe(false);
  expect(await verify("verify-recovery")).toMatchObject({ recordings_only: true, media_check: "verified", media: { recordings: 1 } });
  const [choice] = await verify("recordings");
  expect(choice).toMatchObject({ day: exampleDay, time: "10:00:00" });
  const output = await verify("export-media", ["--recording", choice.token, "--output", restored]);
  expect(readFileSync(join(output.folder, "mic-0001." + (windows ? "flac" : "aac"))).equals(media)).toBe(true);
  bytes[5] ^= 1;
  writeFileSync(offline, bytes);
  await verify("verify-recovery", [], secret, true);
  await verify("export-media", ["--recording", choice.token, "--output", restored], secret, true);
  expect(readdirSync(restored).length).toBe(1);
}
