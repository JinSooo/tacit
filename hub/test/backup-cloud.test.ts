import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { windowsSystemPath } from "../src/windows-env.ts";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mediaStatus from "../../schema/fixtures/backup-media.json";
import backupScopes from "../../schema/fixtures/backup-scopes.json";
import cases from "../../schema/fixtures/cloud-backup.json";
import { cloudTarget, type CloudTarget } from "../src/backup-cloud.ts";
import { exportKeys, parseHistoryBackupKey } from "../src/keys.ts";
import { redactString } from "../../packages/record/redaction.ts";
import { cutBackupSuffix } from "../src/backup-cut-keys.ts";
import { windowsBackupLines } from "../src/secrets/windows-backup.ts";
import { segmentCutKeys } from "../src/segment-cut-keys.ts";
import { committedCuts } from "../src/segment-cut-ledger-mirror.ts";
import { DeviceClient, decodePairing } from "../src/devices/client.ts";
import { DeviceService } from "../src/devices/service.ts";
import { ulid } from "../../packages/record/index.ts";
import { HubDB } from "../src/db.ts";
import { openSecretStore } from "../src/secrets/index.ts";
import { fixture, networkDenied } from "./helpers.ts";
import { lab } from "./segment-delete-fixture.ts";

const offline = await networkDenied();
const generate = () => randomBytes(32).toString("hex");
const points = "tacit-backups/points/";
const blocks = "tacit-backups/blocks/";
const ledger = "tacit-backups/deletions.enc";

test("only explicit storage accounts and HTTPS endpoints are accepted", () => {
  for (const item of cases) {
    const target = { ...item, username: "fixture", password: generate() };
    expect(cloudTarget(target).provider === item.provider).toBe(true);
    for (const endpoint of ["http://storage.example", "https://id@storage.example", "https://storage.example/?x", "file:///tmp"]) {
      expect(() => cloudTarget({ ...target, endpoint })).toThrow("backup_cloud_config");
    }
    expect(() => cloudTarget({ ...target, password: "" })).toThrow("backup_cloud_config");
    expect(() => cloudTarget(item.provider === "s3" ? { ...target, bucket: "../not-a-bucket" } :
      { ...target, username: "bad:name" })).toThrow("backup_cloud_config");
  }
});

function storage(s3: boolean) {
  const objects = new Map<string, Buffer>();
  const user = randomUUID(), password = generate();
  const auth = "Basic " + Buffer.from(user + ":" + password).toString("base64");
  const names = () => [...objects.keys()].filter(name => name.startsWith(points));
  const state = { deny: false, full: false, redirect: false, redirectList: false, followed: false, requests: 0, uploads: 0, reads: 0 };
  const base = s3 ? "/sample-library/" : "/dav/files/";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    state.requests++;
    const url = new URL(req.url);
    if (url.pathname === "/bad") state.followed = true;
    if (state.redirect || (state.redirectList && (req.method === "PROPFIND" || url.searchParams.has("list-type")))) return new Response(null, { status: 307, headers: { Location: "/bad" } });
    const list = s3 && url.searchParams.get("list-type") === "2";
    const valid = s3 ? req.headers.get("authorization")?.includes("Credential=" + user) && !url.searchParams.has("X-Amz-Credential")
      : req.headers.get("authorization") === auth;
    if (!valid || state.deny) return new Response("forbidden", { status: 403 });
    if (list && url.searchParams.get("prefix") === points) {
      const token = url.searchParams.get("continuation-token");
      if (token && token !== "next+/=") return new Response(null, { status: 400 });
      const more = !token && names().length > 1;
      const page = token ? names().slice(1) : names().slice(0, 1);
      const items = page.map(key => "<Contents><Key>" + key + "</Key><Size>1</Size></Contents>").join("");
      const cursor = more ? "<NextContinuationToken>next+/=</NextContinuationToken>" : "";
      return new Response("<ListBucketResult><IsTruncated>" + more + "</IsTruncated>" + items + cursor + "</ListBucketResult>");
    }
    if (!url.pathname.startsWith(base)) return new Response(null, { status: 400 });
    const name = url.pathname.slice(base.length);
    if (!s3 && req.method === "MKCOL") return new Response(null, { status: 201 });
    if (!s3 && req.method === "PROPFIND" && name === points && req.headers.get("Depth") === "1") {
      const items = names().map(key => "<D:response><D:href>" + base + key + "</D:href></D:response>").join("");
      return new Response('<D:multistatus xmlns:D="DAV:">' + items + '</D:multistatus>', { status: 207 });
    }
    if (req.method === "PUT") {
      if (req.headers.get("If-None-Match") === "*" && objects.has(name)) return new Response(null, { status: 412 });
      if (name.startsWith(blocks)) {
        if (state.full) return new Response(null, { status: 507 });
        state.uploads++;
      }
      objects.set(name, Buffer.from(await req.arrayBuffer()));
      return new Response(null, { status: 201 });
    }
    const data = objects.get(name);
    if (name.startsWith(blocks) && req.method === "GET") state.reads++;
    const tag: Record<string, string> = data && s3 ? { ETag: '"' + createHash("sha256").update(data).digest("hex") + '"' } : {};
    return data ? new Response(new Uint8Array(data), { headers: { "Content-Length": String(data.length), ...tag } })
      : new Response(null, { status: 404 });
  } });
  const target = cloudTarget({ ...cases[s3 ? 0 : 1], endpoint: server.url.origin + (s3 ? "" : base), username: user, password });
  return { target, names, state, objects, close: () => server.stop(true) };
}

function desktop(dir = mkdtempSync(join(tmpdir(), "tacit-cloud-test-")), key = generate()) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, RA_DATA_DIR: dir, RA_SECRET_BACKEND: "sealed-file",
    RA_MASTER_KEY: generate(), RA_HUB_MODE: "mac", RA_WITHOUT_AUDIO: "1", LANG: "en_US.UTF-8" };
  const secrets = openSecretStore({ dataDir: dir, env });
  secrets.create("db-key", key);
  const db = new HubDB(join(dir, "history.db"), key);
  db.close();
  const config = () => readFileSync(join(dir, "incremental-backup.json"), "utf8");
  const call = async (action: string, target?: CloudTarget & { secret?: string }, args: string[] = [], error?: string, localSecret?: string) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
      "backup", action, "--data-dir", dir, ...args, ...(target ? ["--cloud-stdin"] : [])], {
      env, stdin: target ? Buffer.from(JSON.stringify(target)) : localSecret ? Buffer.from(localSecret) : "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [status, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    for (const value of [target?.username, target?.password, target?.secret, localSecret, key, env.RA_MASTER_KEY]) {
      if (value && (out + err).includes(value)) throw Error("sensitive CLI output");
    }
    if (error) {
      expect(status).not.toBe(0);
      expect(err).toContain(error);
      return;
    }
    if (status) throw Error(err.slice(-300));
    return JSON.parse(out);
  };
  const edit = (body: string) => {
    const db = new HubDB(join(dir, "history.db"), key);
    try { expect(db.ingest([fixture({ source: "manual.note", body, sensitivity: "private" })]).accepted).toBe(1); }
    finally { db.close(); }
  };
  return { key, call, edit, secrets, config, dir, env, master: env.RA_MASTER_KEY, close: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const s3 of [true, false]) test.skipIf(offline)((s3 ? "S3" : "WebDAV") + " incremental backup and recovery in separate desktop libraries", async () => {
  const { target, names, state, objects, close } = storage(s3);
  const src = desktop(), dst = desktop();
  try {
    const note = "private synthetic note " + randomUUID();
    src.edit(note);
    const start = await src.call("save", target);
    expect(start.cloud).toBe(true);
    expect(start.last.records).toBe(1);
    expect(start.last.written_bytes).toBeGreaterThan(0);
    expect(await src.call("status")).toEqual(start);
    const contents = Buffer.concat([...objects.values(), Buffer.from(src.config())]);
    for (const value of [note, target.password, target.username, src.key, src.master]) expect(contents.includes(value)).toBe(false);
    const config = src.config(), requests = state.requests, uploads = state.uploads, reads = state.reads;
    expect(await src.call("scheduled")).toEqual(start);
    expect(state.requests).toBe(requests);
    state.deny = true;
    await src.call("save", target, [], "backup_cloud_access");
    expect(src.config()).toEqual(config);
    state.deny = false;
    state.redirect = true;
    await src.call("save", target, [], "backup_cloud_config");
    expect(state.followed).toBe(false);
    state.redirect = false;
    state.redirectList = true;
    await src.call("points", target, [], "backup_cloud_config");
    expect(state.followed).toBe(false);
    state.redirectList = false;
    expect((await src.call("save")).last.written_bytes).toBe(0);
    expect(state.uploads).toBe(uploads);
    if (s3) expect(state.reads).toBe(reads);
    else expect(state.reads).toBeGreaterThan(reads);
    expect(names()).toHaveLength(2);
    src.edit("another synthetic entry");
    state.full = true;
    await src.call("save", undefined, [], "backup_cloud_quota");
    expect(names()).toHaveLength(2);
    expect((await src.call("status")).error).toBe("backup_cloud_quota");
    state.full = false;
    const next = await src.call("scheduled");
    expect(next.last.records).toBe(2);
    expect(next.error).toBeUndefined();
    await dst.call("save", target, [], "backup_destination_other_library");
    const list = await dst.call("points", target);
    expect(list).toHaveLength(3);
    const args = ["--point", list[0].id, "--format", "sealed"];
    const restore = { ...target, secret: src.master };
    await dst.call("restore-local", { ...target, secret: dst.master }, args, "backup_key_invalid");
    const path = blocks + JSON.parse(objects.get(points + list[0].id + ".json")!.toString()).blocks[0];
    const block = objects.get(path)!;
    objects.set(path, Buffer.alloc(block.length));
    await dst.call("restore-local", restore, args, "backup_file_changed");
    const repair = await src.call("save");
    expect(repair.last.written_bytes).toBe(block.length);
    expect(objects.get(path)?.equals(block)).toBe(true);
    const watermark = objects.get(ledger)!;
    objects.delete(ledger);
    await dst.call("restore-local", restore, args, "backup_file_missing");
    objects.set(ledger, watermark);
    expect((await dst.call("restore-local", restore, args)).database.records).toBe(2);
    await dst.call("restore-local", restore, args, "backup_target_not_empty");
    await src.call("disconnect-cloud");
    expect(await src.call("scheduled")).toBeNull();
    expect(names()).toHaveLength(4);
  } finally { close(); src.close(); dst.close(); }
}, 45_000);

test.skipIf(offline)("a committed cut blocks the old cloud point even if the new block upload fails", async () => {
  const x = lab({ public: true });
  const src = desktop(x.dir, x.secret), dst = desktop();
  const { target, names, state, objects, close } = storage(false);
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    await src.call("save", target);
    const before = objects.get(ledger)!;
    const old = (await dst.call("points", target))[0].id;
    expect(cutBackupSuffix(x.dir, src.secrets)).toBe("");
    x.commit();
    state.full = true;
    await src.call("scheduled", undefined, [], "backup_cloud_quota");
    expect(names()).toHaveLength(1);
    expect(objects.get(ledger)!.equals(before)).toBe(false);
    const restore = { ...target, secret: src.key };
    await dst.call("restore-local", restore, ["--point", old], "backup_cut_unverified");
    state.full = false;
    await src.call("scheduled");
    expect(names()).toHaveLength(2);
    expect((await src.call("status")).requires_cut_key).toBe(true);
    expect(x.sql.prepare("SELECT 1 FROM distill_state WHERE k='cut_mirror_pending'").get()).toBeUndefined();
    const latest = (await dst.call("points", target))[0].id;
    // A matching watermark alone is insufficient without the fingerprint verifier.
    await dst.call("restore-local", restore, ["--point", latest], "backup_cut_unverified");
    for (const [version, key] of x.keys) src.secrets.create("cut-fingerprint-" + version, key.toString("hex"));
    src.secrets.create("cut-plan", x.hooks.planKey.toString("hex"));
    const extra = cutBackupSuffix(x.dir, src.secrets);
    expect(extra.length).toBeGreaterThan(100);
    expect(Buffer.concat(Array.from(objects.values())).includes(extra.trim())).toBe(false);
    const mac = exportKeys(account => ({ status: 0, value:
      account === "audio-key-hex" || account === "device-key" ? generate() : src.secrets.read(account)! }), new Date(), x.dir);
    const full = { ...target, secret: mac.text.replaceAll("\n", "") };
    expect(parseHistoryBackupKey(full.secret, "database") === src.key).toBe(true);
    expect(redactString(extra).text.includes(extra.slice(-20))).toBe(false);
    await dst.call("restore-local", full, ["--point", old], "backup_cut_unverified");
    await dst.call("restore-local", { ...full, secret: full.secret.replace(/TACIT_CUT_V1_SECRET=..../, "TACIT_CUT_V1_SECRET=") }, ["--point", latest], "backup_cut_unverified");
    expect(dst.secrets.has("cut-fingerprint-1")).toBe(false);
    const other = desktop();
    try {
      expect((await other.call("restore-local", full, ["--point", latest])).database.records).toBeGreaterThan(0);
      expect(other.secrets.has("device-key")).toBe(false);
      expect(other.secrets.has("cut-fingerprint-1")).toBe(true);
    } finally { other.close(); }
    const [header, line] = windowsBackupLines(Buffer.from(src.master, "hex"), randomBytes(32));
    const portable = { ...target, secret: [header, line + extra].join(" ") };
    expect((await dst.call("restore-local", portable, ["--point", latest, "--format", "sealed"])).database.records).toBeGreaterThan(0);

    const db = new HubDB(join(dst.dir, "history.db"), dst.key);
    const verifier = segmentCutKeys(db, dst.dir, dst.env);
    const service = new DeviceService(db, 0, {
      keys: { read: () => dst.secrets.read("device-key"), write: v => dst.secrets.write("device-key", v) },
      addresses: () => ["127.0.0.1"], name: "Test desktop", segmentDelete: verifier,
    });
    try {
      const invite = decodePairing((await service.createPairing({ role: "admin" })).uri);
      const client = await DeviceClient.fromInvite(invite, "http://127.0.0.1:" + service.lanPort);
      expect((await client.pair(invite, "windows")).status).toBe(200);
      expect(verifier.keys.hub).toBe("lab");
      expect(committedCuts(db.db)?.seq).toBe(1);
      expect(db.ingest([{ ...x.records[0]!, id: ulid(), source_ref: ulid() }]).accepted).toBe(0);
      expect(db.stored(x.ids.m!)).toBeNull();
      expect(cutBackupSuffix(dst.dir, dst.secrets).length).toBeGreaterThan(100);
    } finally { await service.stop(true); db.close(); }
  } finally { close(); x.cleanup(); dst.close(); }
}, 30_000);

// Inject only the synthetic recorder key into an isolated process. No keychain
// access, profile modifications or plaintext temporary inputs on this machine.
async function saveMedia(src: ReturnType<typeof desktop>, audioKey: Buffer, destination: string | CloudTarget, scope = "include") {
  const script = [
    'import { saveCloud, saveIncrementalBackup } from "./hub/src/incremental-backup.ts";',
    'const {raw,dir,destination,scope}=await Bun.stdin.json();',
    'const source={audioKey:()=>Buffer.from(raw,"base64"),windows:false};',
    'const state = typeof destination === "string" ? saveIncrementalBackup(dir,destination,false,new Date(),scope,source)',
    '  : await saveCloud(dir,destination,false,scope,source);',
    'if(state.error) throw Error(state.error);',
    'console.log(JSON.stringify(state.last));',
  ].join("\n");
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."), env: src.env,
    stdin: Buffer.from(JSON.stringify({ raw: audioKey.toString("base64"), dir: src.dir, destination, scope })),
    stdout: "pipe", stderr: "pipe",
  });
  const [status, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status) throw Error(err.slice(-600));
  return JSON.parse(out);
}

function syntheticMedia(src: ReturnType<typeof desktop>, windows = false) {
  const key = randomBytes(32), id = ulid(), frame = ulid(), date = "2026-11-08";
  function box(bytes: Buffer, aad = "") {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  }
  const path = join("audio", date, id), dir = join(src.dir, path);
  const images = join(src.dir, "visual-frames");
  mkdirSync(images);
  const photo = Buffer.concat([Buffer.from([255, 216, 255]), randomBytes(900)]);
  const audio = Buffer.concat([windows ? Buffer.from("fLaC") : Buffer.from([255, 241]), randomBytes(4096)]);
  const clip = "mic-0001.enc", sealed = box(audio);
  const session = (id: string, status: string) => {
    const location = join(src.dir, "audio", date, id);
    mkdirSync(location, { recursive: true });
    const times = { t_start: date + "T10:00:00+08:00", t_end: date + "T10:01:00+08:00" };
    const meta = { ...times, id, status, segments: [{ ...times, file: clip, track: "mic" }] };
    writeFileSync(join(location, "meta.json"), Buffer.concat([Buffer.from("RAAE1"), box(Buffer.from(JSON.stringify(meta)), "meta.json")]));
    writeFileSync(join(location, clip), sealed);
  };
  session(id, "done"); session(ulid(), "open");
  writeFileSync(join(dir, "unknown.enc"), randomBytes(64));
  writeFileSync(join(images, ulid() + ".frame"), randomBytes(64));
  if (!windows) {
    writeFileSync(join(images, frame + ".frame"), box(photo, frame));
    const expired = ulid(), stale = join(images, expired + ".frame");
    writeFileSync(stale, box(photo, expired));
    const old = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(stale, old, old);
    const db = new HubDB(join(src.dir, "history.db"), src.key);
    try {
      expect(db.ingest([frame, expired].map(id => fixture({ id, context: { extra: { visual_frame: 1 } } }))).accepted).toBe(2);
    }
    finally { db.close(); }
  }
  return { audio, key, box, sealed, photo, frame, id, path, dir, clip };
}

test("desktop choices persist and match the actual backed-up files", async () => {
  const src = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-scope-"));
  try {
    const f = syntheticMedia(src);
    for (const choice of backupScopes) {
      const result = await saveMedia(src, f.key, temp, choice.argument);
      expect(result.media?.recordings ?? 0).toBe(Number(choice.recordings));
      expect(result.media?.frames ?? 0).toBe(Number(choice.screenshots));
      const status = await src.call("status");
      expect(status.media_scope).toBe(choice.status.media_scope);
      expect(status.include_media).toBe(choice.status.include_media);
    }
  } finally { src.close(); rmSync(temp, { recursive: true, force: true }); }
}, 45_000);

for (const provider of ["folder", "s3", "webdav"]) test.skipIf(offline && provider !== "folder")(
  provider + " preserves portable originals, skips open and unregistered files, reuses verified objects and extracts independently", async () => {
    const src = desktop(), dst = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-media-test-"));
    const remote = provider === "folder" ? null : storage(provider === "s3");
    try {
      const f = syntheticMedia(src), location = remote?.target ?? temp;
      const save = () => saveMedia(src, f.key, location);
      const point = async () => (await dst.call("points", remote?.target, remote ? [] : ["--bundle", temp]))[0].id;
      const extract = async (id: string, error?: string) => dst.call("export-media",
        remote ? { ...remote.target, secret: src.master } : undefined, ["--point", id, "--output", temp, "--format", "sealed",
          ...(remote ? [] : ["--bundle", temp, "--key-stdin"])], error, remote ? undefined : src.master);
      if (remote) await src.call("save", remote.target);
      else await src.call("save", undefined, ["--output", temp]);
      await extract(await point(), "backup_media_missing");
      const result = await save();
      expect(result.media).toEqual(mediaStatus.last.media);
      expect((await src.call("status")).include_media).toBe(true);
      expect((await save()).written_bytes).toBe(0);
      const latest = await point();
      const recovered = await extract(latest);
      expect(readFileSync(join(recovered.folder, f.path, "mic-0001.aac")).equals(f.audio)).toBe(true);
      expect(readFileSync(join(recovered.folder, "visual-frames", f.frame + ".jpg")).equals(f.photo)).toBe(true);
      expect(readdirSync(join(recovered.folder, f.path)).sort()).toEqual(["meta.json", "mic-0001.aac"]);
      if (remote) {
        const data = Buffer.concat([...remote.objects.values()]);
        for (const hidden of [f.audio, f.key, f.photo, f.sealed, f.id, f.frame]) expect(data.includes(hidden)).toBe(false);
        const block = [...remote.objects.entries()].find(([name, b]) => name.startsWith(blocks) && b.length === f.audio.length + 28)!;
        remote.objects.set(block[0], randomBytes(block[1].length));
        const before = readdirSync(temp);
        await extract(latest, "backup_file_changed");
        expect(readdirSync(temp)).toEqual(before);
        expect((await save()).written_bytes).toBe(block[1].length);
        await extract(latest);
      }
      if (remote) {
        remote.state.deny = true;
        await src.call("save", undefined, ["--media", "exclude"], "backup_cloud_access");
        expect((await src.call("status")).include_media).toBeUndefined();
        remote.state.deny = false;
        await src.call("scheduled"); // Must not touch the unavailable recorder key after opting out.
      } else {
        const args = ["--bundle", temp, "--point", latest, "--key-stdin"];
        expect((await dst.call("verify", undefined, args, undefined, src.key)).media).toEqual(result.media);
        await src.call("save", undefined, ["--media", "exclude"]);
      }
      expect((await src.call("status")).include_media).toBeUndefined();
      await extract(await point(), "backup_media_missing");
      await extract(latest);
    } finally { remote?.close(); src.close(); dst.close(); rmSync(temp, { recursive: true, force: true }); }
  }, 45_000);

test("completed Mac cuts export only the retained float samples, with silence for the deleted span", async () => {
  const src = desktop(), dst = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-cut-export-"));
  try {
    const f = syntheticMedia(src), fileID = randomUUID().toUpperCase();
    const prefix = "tacit/audio-cut/1/" + f.id + "/";
    const folder = join(f.dir, ".cut-1");
    mkdirSync(folder);
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("base64");
    const samples = Buffer.alloc(8);
    samples.writeFloatLE(0.75); samples.writeFloatLE(0.25, 4);
    const kept = f.box(samples, prefix + "f32le/" + f.clip + "/mic/1/0/2/" + fileID);
    writeFileSync(join(folder, fileID), kept);
    const timing = { input: 4, ciphertext: hash(f.sealed) };
    const block = { file: f.clip, generation: 1, track: "mic", timing, parts: [
      { type: "f32le", count: 2, startFrame: 0, fileID, generation: 1, ciphertext: hash(kept) },
      { type: "zero", count: 2, startFrame: 2, generation: 1 },
    ] };
    const manifest = f.box(Buffer.from(JSON.stringify({ generation: 1, blocks: { [f.clip]: block }, timings: { [f.clip]: timing } })), prefix + "manifest/1");
    writeFileSync(join(folder, "manifest"), manifest);
    writeFileSync(join(f.dir, ".cut-state"), f.box(Buffer.from(JSON.stringify({ active: { generation: 1, digest: hash(manifest) } })), prefix + "state"));
    const saved = await saveMedia(src, f.key, temp);
    expect(saved.media.recordings).toBe(1);
    const id = (await dst.call("points", undefined, ["--bundle", temp]))[0].id;
    const result = await dst.call("export-media", undefined, ["--bundle", temp, "--point", id, "--key-stdin", "--output", temp], undefined, src.key);
    const dir = join(result.folder, f.path);
    expect(readdirSync(dir).sort()).toEqual(["meta.json", "mic-0001.wav"]);
    const bytes = readFileSync(join(dir, "mic-0001.wav"));
    expect(bytes.subarray(44)).toEqual(Buffer.concat([samples, Buffer.alloc(8)]));
    writeFileSync(join(folder, fileID), randomBytes(36));
    await expect(saveMedia(src, f.key, temp)).rejects.toThrow("backup_media_unavailable");
  } finally { src.close(); dst.close(); rmSync(temp, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "win32")("Windows DPAPI audio and per-record PNG are recoverable without the old Windows account", async () => {
  const src = desktop(), dst = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-windows-media-"));
  function protect(bytes: Buffer, binding?: string) {
    const script = [
      "$ErrorActionPreference='Stop'", "Add-Type -AssemblyName System.Security",
      "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
      binding ? "$aad=[Text.Encoding]::UTF8.GetBytes('" + binding + "')" : "$aad=$null",
      "$data=[Security.Cryptography.ProtectedData]::Protect($bytes,$aad,'CurrentUser')",
      "[Console]::Out.Write([Convert]::ToBase64String($data))",
    ].join(";");
    const r = spawnSync(windowsSystemPath("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { input: bytes.toString("base64"), encoding: "utf8", windowsHide: true });
    if (r.status || !r.stdout) throw Error("fixture protection failed");
    return Buffer.from(r.stdout, "base64");
  }
  try {
    const f = syntheticMedia(src, true);
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(2056)]);
    const framePath = join(src.dir, "visual-frames", f.frame + ".frame");
    writeFileSync(framePath, protect(png, "tacit/visual-frame/v1/" + f.frame));
    writeFileSync(join(src.dir, "audio-key.dpapi"), protect(f.key, "tacit-windows-outbox-v1"));
    // Switch this synthetic library to a native DPAPI root, preserving its database key.
    writeFileSync(join(src.dir, "master-key.dpapi"), protect(Buffer.from(src.master, "hex")));
    const db = new HubDB(join(src.dir, "history.db"), src.key);
    try { expect(db.ingest([fixture({ id: f.frame, source: "windows.screen", context: { extra: { visual_frame: 1 } } })]).accepted).toBe(1); }
    finally { db.close(); }
    Object.assign(src.env, { RA_SECRET_BACKEND: "dpapi", RA_MASTER_KEY: "" });
    const state = await src.call("save", undefined, ["--output", temp, "--media", "include"]);
    expect(state.error).toBeUndefined();
    expect(state.last.media).toEqual(mediaStatus.last.media);
    const id = (await dst.call("points", undefined, ["--bundle", temp]))[0].id;
    const result = await dst.call("export-media", undefined, ["--bundle", temp, "--point", id, "--key-stdin", "--output", temp], undefined, src.key);
    expect(readFileSync(join(result.folder, f.path, "mic-0001.flac")).equals(f.audio)).toBe(true);
    expect(readFileSync(join(result.folder, "visual-frames", f.frame + ".png")).equals(png)).toBe(true);
    writeFileSync(framePath, protect(png, "tacit/visual-frame/v1/" + ulid()));
    const old = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(framePath, old, old);
    writeFileSync(join(src.dir, "visual-settings.json"), JSON.stringify({ days: 1 }));
    expect((await src.call("save")).last.media.frames).toBe(0);
    writeFileSync(join(src.dir, "visual-settings.json"), JSON.stringify({ days: 0 }));
    expect((await src.call("save")).error).toBe("backup_media_unavailable");
  } finally { src.close(); dst.close(); rmSync(temp, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(offline)("media extraction refuses an older point after a committed deletion, even with the new recovery material", async () => {
  const x = lab({ public: true });
  const src = desktop(x.dir, x.secret), dst = desktop(), remote = storage(false);
  const output = mkdtempSync(join(tmpdir(), "tacit-ledger-media-"));
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    const f = syntheticMedia(src);
    await saveMedia(src, f.key, remote.target);
    const old = (await dst.call("points", remote.target))[0].id;
    x.commit();
    for (const [version, key] of x.keys) src.secrets.create("cut-fingerprint-" + version, key.toString("hex"));
    src.secrets.create("cut-plan", x.hooks.planKey.toString("hex"));
    const secret = exportKeys(account => ({ status: 0, value:
      account === "audio-key-hex" || account === "device-key" ? generate() : src.secrets.read(account)! }), new Date(), x.dir).text;
    await saveMedia(src, f.key, remote.target);
    const latest = (await dst.call("points", remote.target))[0].id;
    const extract = async (id: string, input: string, error?: string) => dst.call("export-media",
      { ...remote.target, secret: input }, ["--point", id, "--output", output], error);
    await extract(old, secret, "backup_cut_unverified");
    await extract(latest, src.key, "backup_cut_unverified");
    expect(readdirSync(output)).toEqual([]);
    const restored = await extract(latest, secret);
    expect(readFileSync(join(restored.folder, f.path, "mic-0001.aac")).equals(f.audio)).toBe(true);
    expect(dst.secrets.has("cut-fingerprint-1")).toBe(false);
  } finally { remote.close(); x.cleanup(); dst.close(); rmSync(output, { recursive: true, force: true }); }
}, 45_000);

test.skipIf(offline)("reducing the desktop scope is durable offline and excluded files are never read", async () => {
  const src = desktop(), dst = desktop(), remote = storage(true);
  const temp = mkdtempSync(join(tmpdir(), "tacit-scope-test-"));
  try {
    const f = syntheticMedia(src);
    await saveMedia(src, f.key, remote.target);
    remote.state.deny = true;
    await src.call("save", undefined, ["--media", "frames"], "backup_cloud_access");
    expect((await src.call("status")).media_scope).toBe("frames");
    remote.state.deny = false;
    const clip = join(f.dir, f.clip), frame = join(src.dir, "visual-frames", f.frame + ".frame");
    const get = async () => {
      const id = (await dst.call("points", remote.target))[0].id;
      const result = await dst.call("export-media", { ...remote.target, secret: src.key }, ["--point", id, "--output", temp]);
      return readdirSync(result.folder);
    };
    writeFileSync(clip, randomBytes(48));
    expect((await saveMedia(src, f.key, remote.target, "frames")).media).toEqual({ frames: 1, recordings: 0, pending: 0 });
    expect(await get()).toEqual(["visual-frames"]);
    writeFileSync(clip, f.sealed);
    writeFileSync(frame, randomBytes(48));
    expect((await saveMedia(src, f.key, remote.target, "audio")).media).toEqual({ frames: 0, recordings: 1, pending: 1 });
    expect(await get()).toEqual(["audio"]);
  } finally { src.close(); dst.close(); remote.close(); rmSync(temp, { recursive: true, force: true }); }
}, 45_000);
