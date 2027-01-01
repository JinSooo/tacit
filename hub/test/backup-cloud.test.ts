import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { windowsSystemPath } from "../src/windows-env.ts";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import audioPack from "../../schema/fixtures/audio-pack.json";
import mediaStatus from "../../schema/fixtures/backup-media.json";
import backupScopes from "../../schema/fixtures/backup-scopes.json";
import cases from "../../schema/fixtures/cloud-backup.json";
import providers from "../../schema/fixtures/backup-providers.json";
import { defaultKeep, maxKeep, monthlyUploads, retentionCount, spaceWarning, storageReference } from "../src/backup-space.ts";
import { CloudStorage, cloudTarget, type CloudTarget } from "../src/backup-cloud.ts";
import { exportKeys, parseHistoryBackupKey } from "../src/keys.ts";
import { redactString } from "../../packages/record/redaction.ts";
import { cutBackupSuffix } from "../src/backup-cut-keys.ts";
import { seal, unseal } from "../src/backup-envelope.ts";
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

test("provider references distinguish storage and monthly upload, and keep counts reject invalid values", () => {
  expect(defaultKeep).toBe(providers.retention.defaultKeep);
  expect(maxKeep).toBe(providers.retention.maxKeep);
  expect(retentionCount("1")).toBe(providers.retention.minKeep);
  for (const bad of ["-1", "0", "3.5", "1e2", " 1", "100001"]) expect(() => retentionCount(bad)).toThrow();
  for (const preset of providers.presets) {
    const endpoint = preset.endpoint.replace("{account}", "a".repeat(32)).replace("{region}", "us-west-004") ||
      "https://sample.infini-cloud.net/dav/";
    const reference = storageReference({ provider: preset.provider as CloudTarget["provider"], endpoint });
    expect(reference).toEqual({ limit_bytes: preset.storageBytes || null, monthly_upload_bytes: preset.monthlyUploadBytes || null });
    expect(spaceWarning(0, 10, reference)).toBeNull();
    if (reference.limit_bytes) expect(spaceWarning(reference.limit_bytes * 0.89, reference.limit_bytes * 0.01, reference)).toBe("storage");
    else {
      expect(spaceWarning(90_000_000_000, 1, reference)).toBeNull();
      expect(spaceWarning(0, 900_000_000, reference)).toBe("upload");
      const used = monthlyUploads(undefined, 850_000_000, new Date(2026, 10, 1));
      expect(spaceWarning(0, 50_000_000, reference, undefined, used.bytes)).toBe("upload");
      expect(monthlyUploads(used, 100, new Date(2026, 10, 30)).bytes).toBe(850_000_100);
      expect(monthlyUploads(used, 100, new Date(2026, 11, 1)).bytes).toBe(100);
    }
  }
  expect(storageReference({ provider: "webdav", endpoint: "https://sample.teracloud.jp/dav/" }).limit_bytes).toBe(20_000_000_000);
  expect(storageReference({ provider: "webdav", endpoint: "https://dav.jianguoyun.com.example/" }).monthly_upload_bytes).toBeNull();
  expect(spaceWarning(0, 30, storageReference(), 29)).toBe("disk");
});

const pruneArgs = (space: { keep: number; plan: string }) => ["--keep", String(space.keep), "--plan", space.plan];

test("only a B2 rejection of conditional create allows rechecking an absent object before retry", async () => {
  const cloud = new CloudStorage(cloudTarget({ provider: "s3", endpoint: "https://s3.us-west-004.backblazeb2.com",
    username: "synthetic", password: generate(), bucket: "sample-library", region: "us-west-004" }));
  let exists = false, writes = 0, rejected = 501;
  const offlineFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const req = input as Request;
    if (req.method === "PUT") {
      if (req.headers.has("if-none-match") || req.headers.has("if-match")) return new Response(null, { status: rejected });
      writes++;
      return new Response(null, { status: 200 });
    }
    return req.method === "HEAD" ? new Response(null, { status: exists ? 200 : 404 }) : new Response("test");
  }, { preconnect: fetch.preconnect }));
  try {
    const put = () => cloud.put("store.json", Buffer.from("test"), true);
    await put();
    expect(writes).toBe(1);
    exists = true;
    await expect(put()).rejects.toThrow("backup_file_changed");
    exists = false;
    rejected = 412;
    await expect(put()).rejects.toThrow();
    rejected = 501;
    const prior = { bytes: Buffer.from("test"), tag: '"prior"', version: "4_zExample-01" };
    const guard = () => () => {};
    await expect(cloud.put("blocks/" + generate(), prior.bytes, prior.tag, guard, prior)).rejects.toThrow("backup_cloud_network");
    await expect(cloud.put("deletions.enc", prior.bytes, prior.tag, undefined, prior)).rejects.toThrow("backup_cloud_network");
    expect(writes).toBe(1);
  } finally { offlineFetch.mockRestore(); }
});

test("B2 cleanup signs DELETE for the exact verified version or stops before sending it", async () => {
  const cloud = new CloudStorage(cloudTarget({ provider: "s3", endpoint: "https://s3.us-west-004.backblazeb2.com",
    username: "synthetic", password: generate(), bucket: "sample-library", region: "us-west-004" }));
  const name = "blocks/" + generate(), deleted: Request[] = [];
  let version = "";
  const offlineFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const req = input as Request;
    if (req.method === "DELETE") { deleted.push(req); return new Response(null, { status: 204 }); }
    if (req.method === "HEAD") return new Response(null, { status: 404 });
    return new Response("test", { headers: { ETag: '"fixture"', "x-amz-version-id": version } });
  }, { preconnect: fetch.preconnect }));
  try {
    const remove = () => cloud.removeBackupObject(name, 4, data => data.toString() === "test");
    await expect(remove()).rejects.toThrow("backup_file_changed");
    version = "bad?file=2";
    await expect(remove()).rejects.toThrow("backup_file_changed");
    expect(deleted).toHaveLength(0);
    version = "4_fixture-O1_02";
    await remove();
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.url).toBe("https://s3.us-west-004.backblazeb2.com/sample-library/tacit-backups/" + name + "?versionId=" + version);
    expect(deleted[0]!.headers.has("If-Match")).toBe(false);
    expect(deleted[0]!.headers.has("authorization")).toBe(true);
  } finally { offlineFetch.mockRestore(); }
});

for (const s3 of [true, false]) test.skipIf(offline)((s3 ? "S3" : "WebDAV") + " cleanup keeps shared blocks and all retained restores usable", async () => {
  const remote = storage(s3), src = desktop(), dst = desktop();
  const { objects, target, state } = remote;
  const unrelated = blocks + generate();
  try {
    src.edit("older synthetic private data");
    const first = await src.call("estimate");
    expect(first.estimated_bytes).toBeGreaterThan(0);
    expect(state.requests).toBe(0);
    await src.call("save", target);
    const original = await src.call("space");
    expect(original).toMatchObject({ points: 1, keep: 3, removable_points: 0, reclaimable_bytes: 0, plan: null });
    expect(original.estimated_bytes).toBeLessThan(first.estimated_bytes);
    for (let i = 0; i < 3; ++i) {
      src.edit("synthetic change " + i);
      await src.call("save");
    }
    const listed = await src.call("points", target);
    const blockNames = (i: number): string[] => JSON.parse(objects.get(points + listed[i].id + ".json")!.toString()).blocks;
    const kept = new Set([...blockNames(0), ...blockNames(1), ...blockNames(2)]);
    const overlap = blockNames(3).filter(hash => kept.has(hash));
    expect(overlap.length).toBeGreaterThan(0);
    const old = objects.get(ledger)!;
    const stateBefore = src.config();
    const stored = () => [...objects].reduce((n, [name, bytes]) => n + ((name.startsWith(points) || name.startsWith(blocks)) &&
      name !== unrelated ? bytes.length : 0), 0);
    const used = stored();
    objects.set(unrelated, randomBytes(16));
    const preview = await src.call("space");
    expect(preview).toMatchObject({ points: 4, keep: 3, removable_points: 1, used_bytes: used });
    expect(preview.reclaimable_bytes).toBeGreaterThan(0);
    expect(state.deletes).toHaveLength(0);
    await src.call("prune", undefined, ["--keep", "1", "--plan", preview.plan], "backup_plan_changed");
    expect(state.deletes).toHaveLength(0);
    const result = await src.call("prune", undefined, pruneArgs(preview));
    expect(result).toEqual({ removed_points: 1, removed_bytes: preview.reclaimable_bytes, incomplete: false });
    expect(used - stored()).toBe(preview.reclaimable_bytes);
    expect(objects.has(unrelated)).toBe(true);
    expect(objects.get(ledger)).toBe(old);
    expect(state.deletes[0]).toBe(points + listed[3].id + ".json");
    expect(src.config()).toBe(stateBefore);
    for (const hash of kept) expect(objects.has(blocks + hash)).toBe(true);
    expect((await src.call("points", target))).toEqual(listed.slice(0, 3));
    await src.call("prune", undefined, pruneArgs(preview), "backup_plan_changed");
    const restored = await dst.call("restore-local", { ...target, secret: src.key }, ["--point", listed[0].id]);
    expect(restored.database.records).toBe(4);
  } finally { remote.close(); src.close(); dst.close(); }
}, 45_000);

test.skipIf(offline)("cleanup rechecks stale plans, damaged blocks, edited indices, and incomplete deletes", async () => {
  const remote = storage(true), src = desktop();
  const { objects, state, target } = remote;
  const preview = () => src.call("space", undefined, ["--keep", "1"]);
  try {
    await src.call("save", target);
    src.edit("older draft");
    await src.call("save");
    const old = await preview();
    src.edit("newer draft");
    await src.call("save");
    await src.call("prune", undefined, pruneArgs(old), "backup_plan_changed");
    const current = await preview();
    const latest = remote.names().sort().at(-1)!, point = objects.get(latest)!;
    const block = blocks + JSON.parse(point.toString()).blocks[0], data = objects.get(block)!;
    objects.set(block, randomBytes(data.length));
    await src.call("prune", undefined, pruneArgs(current), "backup_cleanup_unsafe");
    objects.set(block, data);
    const index = JSON.parse(point.toString());
    index.blocks[0] = generate();
    objects.set(latest, Buffer.from(JSON.stringify(index)));
    await src.call("prune", undefined, pruneArgs(current), "backup_file_changed");
    objects.set(latest, point);
    objects.set(points + "mystery.json", Buffer.from("{}"));
    await src.call("space", undefined, [], "backup_cleanup_unsafe");
    objects.delete(points + "mystery.json");
    expect(state.deletes).toEqual([]);
    state.ignoreDelete = true;
    expect(await src.call("prune", undefined, pruneArgs(current))).toMatchObject({ removed_points: 0, incomplete: true });
    expect(remote.names()).toHaveLength(3);
    state.ignoreDelete = false;
    state.failBlockDelete = true;
    const failed = await src.call("prune", undefined, pruneArgs(await preview()));
    expect(failed).toMatchObject({ removed_points: 2, incomplete: true });
    expect(remote.names()).toEqual([latest]);
    state.failBlockDelete = false;
    const retry = await preview();
    expect(retry.removable_points).toBe(0);
    expect(retry.reclaimable_bytes).toBeGreaterThan(0);
    const resumed = await src.call("prune", undefined, pruneArgs(retry));
    expect(resumed).toEqual({ removed_points: 0, removed_bytes: retry.reclaimable_bytes, incomplete: false });
    expect((await preview()).plan).toBeNull();
    expect(readdirSync(src.dir).some(name => name.startsWith(".backup-cleanup-"))).toBe(false);
  } finally { remote.close(); src.close(); }
}, 45_000);

test.skipIf(offline)("cleanup stops when another point reuses a block during removal and retires an empty receipt", async () => {
  const remote = storage(false), src = desktop();
  const { objects, state, target, names } = remote;
  const preview = () => src.call("space", undefined, ["--keep", "1"]);
  try {
    await src.call("save", target);
    const old = names()[0]!, manifest = objects.get(old)!;
    src.edit("new note for the cleanup race");
    await src.call("save");
    const plan = await preview();
    state.onBlockRead = () => {
      if (names().length === 1) objects.set(old, manifest);
    };
    const partial = await src.call("prune", undefined, pruneArgs(plan));
    expect(partial.incomplete).toBe(true);
    expect(state.deletes).toEqual([old]);
    for (const hash of JSON.parse(manifest.toString()).blocks) expect(objects.has(blocks + hash)).toBe(true);
    state.onBlockRead = undefined;
    state.loseFinalReply = true;
    expect(await src.call("prune", undefined, pruneArgs(await preview()))).toMatchObject({ removed_points: 1, incomplete: true });
    const hasReceipt = () => readdirSync(src.dir).some(name => name.startsWith(".backup-cleanup-"));
    expect(hasReceipt()).toBe(true);
    expect((await preview()).plan).toBeNull();
    expect(hasReceipt()).toBe(false);
  } finally { remote.close(); src.close(); }
}, 45_000);

test("local backup cleanup is limited to the configured library and verifies the remaining database", async () => {
  const src = desktop(), dst = desktop(), parent = mkdtempSync(join(tmpdir(), "tacit-clean-"));
  try {
    const { path } = await src.call("save", undefined, ["--output", parent]);
    writeFileSync(join(path, "points", ".DS_Store"), "unrelated");
    src.edit("retained local synthetic note");
    await src.call("save");
    const preview = await src.call("space", undefined, ["--keep", "1"]);
    expect(preview.removable_points).toBe(1);
    const args = pruneArgs(preview);
    await src.call("prune", undefined, args.concat(["--bundle", path]), "backup_bundle_invalid");
    await src.call("prune", undefined, ["--keep", "0", "--plan", preview.plan], "backup_cleanup_unsafe");
    const list = await src.call("points", undefined, ["--bundle", path]);
    if (process.platform !== "win32") {
      const index = join(path, "points", list[1].id + ".json");
      const bytes = readFileSync(index);
      const elsewhere = join(parent, "unrelated");
      writeFileSync(elsewhere, bytes);
      rmSync(index);
      symlinkSync(elsewhere, index);
      await src.call("prune", undefined, args, "backup_cleanup_unsafe");
      expect(readFileSync(elsewhere).equals(bytes)).toBe(true);
      rmSync(index);
      writeFileSync(index, bytes);
    }
    expect(await src.call("prune", undefined, args)).toEqual({
      removed_points: 1, removed_bytes: preview.reclaimable_bytes, incomplete: false,
    });
    const checked = await dst.call("verify", undefined, ["--bundle", parent, "--point", list[0].id, "--key-stdin"], undefined, src.key);
    expect(checked.database.records).toBe(1);
    expect(await src.call("points", undefined, ["--bundle", parent])).toHaveLength(1);
  } finally { src.close(); dst.close(); rmSync(parent, { recursive: true, force: true }); }
}, 45_000);

function storage(s3: boolean) {
  const objects = new Map<string, Buffer>();
  const user = randomUUID(), password = generate();
  const auth = "Basic " + Buffer.from(user + ":" + password).toString("base64");
  const names = () => [...objects.keys()].filter(name => name.startsWith(points));
  const state = { basic: auth, deny: false, full: false, redirect: false, redirectList: false, followed: false, requests: 0, uploads: 0,
    reads: 0, deletes: [] as string[], failBlockDelete: false, ignoreDelete: false,
    tags: (s3 ? "strong" : "none") as "strong" | "weak" | "none", davStatus: "", version: "",
    intercept: undefined as ((name: string, request: Request, apply: () => number) => number | undefined) | undefined,
    onRequest: undefined as ((method: string, name: string) => number | void) | undefined,
    onBlockRead: undefined as ((name: string) => void) | undefined,
    loseFinalReply: false };
  const base = s3 ? "/sample-library/" : "/dav/files/";
  const tag = (name: string) => {
    const bytes = objects.get(name);
    if (!bytes || state.tags === "none") return null;
    return (state.tags === "weak" ? "W/" : "") + '"' + createHash("sha256").update(bytes).digest("hex") + '"';
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    state.requests++;
    const url = new URL(req.url);
    if (url.pathname === "/bad") state.followed = true;
    if (state.redirect || (state.redirectList && (req.method === "PROPFIND" || url.searchParams.has("list-type")))) return new Response(null, { status: 307, headers: { Location: "/bad" } });
    const list = s3 && url.searchParams.get("list-type") === "2";
    const valid = s3 ? req.headers.get("authorization")?.includes("Credential=" + user) && !url.searchParams.has("X-Amz-Credential")
      : req.headers.get("authorization") === state.basic;
    if (!valid || state.deny) return new Response("forbidden", { status: 403 });
    if (list && url.searchParams.get("prefix") === points) {
      const token = url.searchParams.get("continuation-token");
      if (token && token !== "next+/=") return new Response(null, { status: 400 });
      const more = !token && names().length > 1;
      const page = token ? names().slice(1) : names().slice(0, 1);
      const items = (token ? page : [points, ...page]).map(key => "<Contents><Key>" + key + "</Key><Size>1</Size></Contents>").join("");
      const cursor = more ? "<NextContinuationToken>next+/=</NextContinuationToken>" : "";
      return new Response("<ListBucketResult><IsTruncated>" + more + "</IsTruncated>" + items + cursor + "</ListBucketResult>");
    }
    if (!url.pathname.startsWith(base)) return new Response(null, { status: 400 });
    const name = url.pathname.slice(base.length);
    const failure = state.onRequest?.(req.method, name);
    if (failure) return new Response(null, { status: failure });
    if (!s3 && req.method === "MKCOL") return new Response(null, { status: 201 });
    if (!s3 && req.method === "PROPFIND" && name === points && req.headers.get("Depth") === "1") {
      const items = names().map(key => "<D:response><D:href>" + base + key + "</D:href></D:response>").join("");
      const collection = '<D:response><D:href>' + base + points.slice(0, -1) +
        '</D:href><D:propstat><D:prop><D:owner><D:href>/users/owner/</D:href></D:owner></D:prop></D:propstat></D:response>';
      const status = state.davStatus && '<D:response><D:href>' + base + points + '</D:href>' + state.davStatus + '</D:response>';
      return new Response('<D:multistatus xmlns:D="DAV:">' + collection + items + status + '</D:multistatus>', { status: 207 });
    }
    // Evaluate preconditions when the server actually commits, including after a lost reply.
    const mutate = (commit: () => number) => {
      const apply = () => {
        if (req.headers.get("If-None-Match") === "*" && objects.has(name)) return 412;
        if (req.headers.has("If-Match") && req.headers.get("If-Match") !== tag(name)) return 412;
        return commit();
      };
      return new Response(null, { status: state.intercept?.(name, req, apply) ?? apply() });
    };
    if (req.method === "DELETE") {
      state.deletes.push(name);
      if (state.failBlockDelete && name.startsWith(blocks)) return new Response(null, { status: 503 });
      return mutate(() => {
        if (!state.ignoreDelete) objects.delete(name);
        if (state.loseFinalReply && name.startsWith(blocks)) {
          const referenced = new Set(names().flatMap(p => JSON.parse(objects.get(p)!.toString()).blocks.map((v: string) => blocks + v)));
          if (![...objects.keys()].some(key => key.startsWith(blocks) && !referenced.has(key))) return 503;
        }
        return 204;
      });
    }
    if (req.method === "PUT") {
      if (name.startsWith(blocks)) {
        if (state.full) return new Response(null, { status: 507 });
        state.uploads++;
      }
      const bytes = Buffer.from(await req.arrayBuffer());
      return mutate(() => { objects.set(name, bytes); return 201; });
    }
    const data = objects.get(name);
    if (name.startsWith(blocks) && req.method === "GET") {
      state.reads++;
      state.onBlockRead?.(name);
    }
    const etag = tag(name);
    return data ? new Response(new Uint8Array(data), { headers: { "Content-Length": String(data.length), ...(etag && { ETag: etag }),
      ...(state.version && { "x-amz-version-id": state.version }) } })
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

for (const s3 of [true, false]) {
  const provider = s3 ? "S3" : "WebDAV";
  test.skipIf(offline)(provider + " late ledger creation and failed preconditions never fall back to overwriting", async () => {
    const x = lab({ public: true }), src = desktop(x.dir, x.secret);
    const { target, names, state, objects, close } = storage(s3);
    state.tags = "strong";
    try {
      x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
      let late!: () => number;
      state.intercept = (name, _req, apply) => {
        if (name === ledger) { late = apply; return 504; }
      };
      await src.call("save", target, [], "backup_cloud_network");
      expect(names()).toHaveLength(0);
      state.intercept = undefined;
      await src.call("save", target);
      const initial = objects.get(ledger);
      x.commit();
      let writes = 0;
      state.intercept = name => { if (name === ledger) { ++writes; return 412; } };
      await src.call("scheduled", undefined, [], "backup_file_changed");
      expect(writes).toBe(1);
      expect(objects.get(ledger) === initial).toBe(true);
      expect(names()).toHaveLength(1);
      state.intercept = name => { if (name === ledger) { ++writes; return 501; } };
      await src.call("scheduled", undefined, [], "backup_cloud_network");
      expect(writes).toBe(2);
      state.intercept = undefined;
      await src.call("scheduled");
      const latest = objects.get(ledger);
      expect(latest === initial).toBe(false);
      expect(late()).toBe(412);
      expect(objects.get(ledger) === latest).toBe(true);
    } finally { close(); x.cleanup(); }
  }, 30_000);

  test.skipIf(offline)(provider + " late ledger writes cannot roll back a newer acknowledged deletion after restart", async () => {
    const x = lab({ public: true }), src = desktop(x.dir, x.secret);
    const { target, names, state, objects, close } = storage(s3);
    state.tags = "strong";
    const sequence = () => {
      const id = JSON.parse(objects.get("tacit-backups/store.json")!.toString()).id;
      const raw = unseal(objects.get(ledger)!.toString(), src.key, "cloud-ledger", id);
      return raw === null ? 0 : JSON.parse(String(raw)).seq;
    };
    try {
      x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
      await src.call("save", target);
      expect(sequence()).toBe(0);
      x.commit();
      let late!: () => number;
      state.intercept = (name, req, apply) => {
        if (name === ledger && req.method === "PUT") { late = apply; return 504; }
      };
      await src.call("scheduled", undefined, [], "backup_cloud_network");
      expect(sequence()).toBe(0);
      expect(names()).toHaveLength(1);
      state.intercept = undefined;
      await src.call("scheduled");
      expect(sequence()).toBe(1);
      x.sql.prepare(`INSERT INTO cut_ops SELECT ?,actor,scope,state,expires,request_mac,plan_mac,commit_mac,2,deleted_count
        FROM cut_ops WHERE seq=1`).run(ulid());
      await src.call("scheduled");
      expect(sequence()).toBe(2);
      const status = late();
      expect(sequence()).toBe(2);
      expect(status).toBe(412);
      expect(names()).toHaveLength(3);
    } finally { close(); x.cleanup(); }
  }, 30_000);

  test.skipIf(offline)(provider + " late block DELETE cannot break a new backup after restart", async () => {
    const src = desktop(), dst = desktop(), remote = storage(s3);
    const { target, names, state, objects } = remote;
    const output = mkdtempSync(join(tmpdir(), "tacit-late-delete-"));
    try {
      const f = syntheticMedia(src);
      const save = () => saveMedia(src, f.key, target, "frames");
      await save();
      const frame = [...objects].find(([name, b]) => name.startsWith(blocks) && b.length === f.photo.length + 28)![0];
      await src.call("save", undefined, ["--media", "exclude"]);
      const plan = await src.call("space", undefined, ["--keep", "1"]);
      let late!: () => number;
      state.intercept = (name, req, apply) => {
        if (name === frame && req.method === "DELETE") { late = apply; return 504; }
      };
      expect(await src.call("prune", undefined, pruneArgs(plan))).toMatchObject({ removed_points: 1, incomplete: true });
      expect(state.deletes).toContain(frame);
      expect(objects.has(frame)).toBe(true);
      state.intercept = undefined;
      const failed = await save().then(() => null, (error: Error) => error.message);
      expect(late()).toBe(204);
      if (!failed) expect(objects.has(frame)).toBe(true);
      expect(failed).toContain("backup_cleanup_unsafe");
      expect(names()).toHaveLength(1);
      await save();
      const latest = (await dst.call("points", target))[0].id;
      const result = await dst.call("export-media", { ...target, secret: src.key }, ["--point", latest, "--output", output]);
      expect(readFileSync(join(result.folder, "visual-frames", f.frame + ".jpg")).equals(f.photo)).toBe(true);
    } finally { remote.close(); src.close(); dst.close(); rmSync(output, { recursive: true, force: true }); }
  }, 30_000);
}

// Sign as B2, but deliver every request to the loopback fixture. Each attempt
// runs in a new process with only the synthetic desktop's sealed-file secrets.
async function saveB2(src: ReturnType<typeof desktop>, target: CloudTarget) {
  const script = `
    import { saveCloud } from "./hub/src/incremental-backup.ts";
    const target = await Bun.stdin.json(), local = new URL(target.endpoint), send = fetch;
    target.endpoint = "https://s3.us-west-004.backblazeb2.com";
    globalThis.fetch = (request, init) => {
      const url = new URL(request.url);
      if (url.origin !== target.endpoint || local.hostname !== "127.0.0.1") throw Error("unexpected destination");
      return send(local.origin + url.pathname + url.search,
        { ...init, method: request.method, headers: request.headers, body: request.body });
    };
    try { await saveCloud(process.env.RA_DATA_DIR, target); }
    catch (error) { console.log(error.code); process.exitCode = 1; }
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."), env: src.env, stdin: Buffer.from(JSON.stringify(target)), stdout: "pipe", stderr: "ignore",
  });
  const [status, code] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (status) throw Error(code.trim() || "B2 fixture failed");
}

for (const lost of [true, false]) test.skipIf(offline)("B2 ledger replacement fences a " +
  (lost ? "lost fallback" : "mismatched readback") + " across restarts", async () => {
  const x = lab({ public: true }), src = desktop(x.dir, x.secret);
  const { target, state, objects, names, close } = storage(true);
  const pending = () => readdirSync(src.dir).some(name => name.startsWith(".backup-cloud-write-"));
  const save = () => saveB2(src, target);
  const attempts: string[] = [];
  let settle!: () => number;
  state.version = "4_zExample-01";
  state.intercept = (name, req, apply) => {
    if (req.headers.has("If-None-Match")) return 501;
    if (name !== ledger || !objects.has(ledger)) return;
    if (req.headers.has("If-Match")) { attempts.push("conditional"); return 501; }
    attempts.push(pending() ? "guarded" : "unguarded");
    if (lost) { settle = apply; return 504; }
    // A successful PUT alone cannot retire the receipt. Expose the old bytes
    // again before readback, then make the exact PUT visible on a later run.
    const previous = objects.get(ledger)!;
    const status = apply(), written = objects.get(ledger)!;
    objects.set(ledger, previous);
    settle = () => { objects.set(ledger, written); return status; };
    return status;
  };
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    await save();
    const initial = objects.get(ledger)!;
    expect(pending()).toBe(false);
    x.commit();
    await expect(save()).rejects.toThrow(lost ? "backup_cloud_network" : "backup_file_changed");
    expect(attempts).toEqual(["conditional", "guarded"]);
    expect(pending()).toBe(true);
    expect(objects.get(ledger) === initial).toBe(true);
    await expect(save()).rejects.toThrow("backup_file_changed");
    expect(attempts).toHaveLength(2);
    expect(names()).toHaveLength(1);
    expect(settle()).toBe(201);
    await save();
    expect(pending()).toBe(false);
    expect(JSON.parse(src.config()).cutSeq).toBe(1);
    expect(names()).toHaveLength(2);
  } finally { close(); x.cleanup(); }
}, 30_000);

test.skipIf(offline)("B2 ledger replacement stops on conflicts, uncertain replies and changes during the 501 recheck", async () => {
  const x = lab({ public: true }), src = desktop(x.dir, x.secret), dst = desktop();
  const { target, state, objects, names, close } = storage(true);
  const save = () => saveB2(src, target);
  state.version = "4_zExample-01";
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    await save();
    const initial = objects.get(ledger)!, oldPoint = JSON.parse(src.config()).pointId;
    x.commit();
    let writes = 0;
    for (const status of [409, 412, 408, 504]) {
      state.intercept = (name, req) => {
        if (name === ledger && req.headers.has("If-Match")) return status;
        if (name === ledger) writes++;
      };
      await expect(save()).rejects.toThrow(status === 409 || status === 412 ? "backup_file_changed" : "backup_cloud_network");
    }
    for (const race of ["removed", "replaced", "weak", "version"]) {
      state.intercept = (name, req) => {
        if (name !== ledger) return;
        if (!req.headers.has("If-Match")) { writes++; return; }
        if (race === "removed") objects.delete(ledger);
        if (race === "replaced") objects.set(ledger, randomBytes(initial.length));
        if (race === "weak") state.tags = "weak";
        if (race === "version") state.version = "4_zExample-02";
        return 501;
      };
      await expect(save()).rejects.toThrow("backup_file_changed");
      expect(writes).toBe(0);
      objects.set(ledger, initial);
      state.tags = "strong";
      state.version = "4_zExample-01";
    }
    expect(names()).toHaveLength(1);
    state.intercept = (name, req) => {
      if (name !== ledger) return;
      if (req.headers.has("If-Match")) return 501;
      writes++;
      if (writes === 1) return 507;
    };
    await expect(save()).rejects.toThrow("backup_cloud_quota");
    expect(objects.get(ledger) === initial).toBe(true);
    await save();
    expect(writes).toBe(2);
    expect(objects.get(ledger) === initial).toBe(false);
    expect(JSON.parse(src.config()).cutSeq).toBe(1);
    expect(names()).toHaveLength(2);
    await dst.call("restore-local", { ...target, secret: src.key }, ["--point", oldPoint], "backup_cut_unverified");
  } finally { close(); x.cleanup(); dst.close(); }
}, 30_000);

test.skipIf(offline)("a weak ETag permits ordinary backup but a lost ledger PUT must settle before the next write", async () => {
  const x = lab({ public: true }), src = desktop(x.dir, x.secret);
  const { target, names, state, close } = storage(false);
  state.tags = "weak";
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    await src.call("save", target);
    await src.call("save");
    x.commit();
    state.intercept = name => name === ledger ? 507 : undefined;
    await src.call("scheduled", undefined, [], "backup_cloud_quota");
    let late!: () => number, writes = 0;
    state.intercept = (name, _req, apply) => {
      if (name === ledger) { late = apply; ++writes; return 504; }
    };
    await src.call("scheduled", undefined, [], "backup_cloud_network");
    await src.call("save", target, [], "backup_file_changed");
    expect(writes).toBe(1);
    expect(names()).toHaveLength(2);
    expect(late()).toBe(201);
    state.intercept = undefined;
    expect((await src.call("scheduled")).requires_cut_key).toBe(true);
    expect(names()).toHaveLength(3);
  } finally { close(); x.cleanup(); }
}, 30_000);

test.skipIf(offline)("an intervening ledger replacement during upload prevents publishing a point", async () => {
  const src = desktop(), { target, state, names, objects, close } = storage(true);
  try {
    await src.call("save", target);
    src.edit("synthetic change while backing up");
    const original = objects.get(ledger)!;
    state.onRequest = (method, name) => {
      if (method === "PUT" && name.startsWith(blocks)) objects.set(ledger, randomBytes(original.length));
    };
    await src.call("save", undefined, [], "backup_file_changed");
    expect(objects.get(ledger) === original).toBe(false);
    expect(names()).toHaveLength(1);
    objects.set(ledger, original);
    await src.call("scheduled");
    expect(names()).toHaveLength(2);
    state.onRequest = (method, name) => {
      if (method === "PUT" && name.startsWith(points)) objects.delete(ledger);
    };
    await src.call("save", undefined, [], "backup_file_missing");
    expect((await src.call("status")).error).toBe("backup_file_missing");
  } finally { close(); src.close(); }
}, 30_000);

test.skipIf(offline)("a cut during the last manifest PUT revokes stale points before returning", async () => {
  const x = lab({ public: true }), src = desktop(x.dir, x.secret), dst = desktop();
  const { target, state, names, objects, close } = storage(true);
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    await src.call("save", target);
    const old = (await dst.call("points", target))[0].id;
    const prior = objects.get(ledger);
    state.intercept = name => { if (name.startsWith(points)) x.commit(); };
    await src.call("save", undefined, [], "backup_file_changed");
    expect(objects.get(ledger) === prior).toBe(false);
    await dst.call("restore-local", { ...target, secret: src.key }, ["--point", old], "backup_cut_unverified");
    state.intercept = undefined;
    expect((await src.call("scheduled")).requires_cut_key).toBe(true);
    expect(names()).toHaveLength(3);
  } finally { close(); x.cleanup(); dst.close(); }
}, 30_000);

test.skipIf(offline)("a timed-out manifest may still publish its references after another save", async () => {
  const src = desktop(), remote = storage(true);
  const { target, state, names, objects } = remote;
  try {
    const f = syntheticMedia(src);
    await saveMedia(src, f.key, target, "frames");
    const frame = [...objects].find(([name, b]) => name.startsWith(blocks) && b.length === f.photo.length + 28)![0];
    let late!: () => number;
    state.intercept = (name, req, apply) => {
      if (name.startsWith(points) && req.method === "PUT") { late = apply; return 504; }
    };
    await expect(saveMedia(src, f.key, target, "frames")).rejects.toThrow("backup_cloud_network");
    state.intercept = undefined;
    await src.call("save", undefined, ["--media", "exclude"]);
    expect(names()).toHaveLength(2);
    const plan = await src.call("space", undefined, ["--keep", "1"]);
    await src.call("prune", undefined, pruneArgs(plan), "backup_cleanup_unsafe");
    expect(state.deletes).toHaveLength(0);
    expect(late()).toBe(201);
    expect(objects.has(frame)).toBe(true);
    const next = await src.call("space", undefined, ["--keep", "2"]);
    expect(await src.call("prune", undefined, pruneArgs(next))).toMatchObject({ removed_points: 1, incomplete: false });
    expect(objects.has(frame)).toBe(true);
  } finally { remote.close(); src.close(); }
}, 30_000);

test.skipIf(offline)("the strong-tag fast path waits for DELETE verification, including after a manual retry", async () => {
  const remote = storage(true), cloud = new CloudStorage(remote.target);
  const bytes = randomBytes(100), hash = createHash("sha256").update(bytes).digest("hex");
  const remove = () => cloud.removeBackupObject("blocks/" + hash, bytes.length, value => value.equals(bytes));
  try {
    const { tag } = await cloud.saveBlock(hash, bytes);
    expect(tag).toBeTruthy();
    let late!: () => number;
    remote.state.intercept = (_name, req, apply) => {
      if (req.method === "DELETE") { late = apply; return 204; }
    };
    await expect(remove()).rejects.toThrow("backup_file_changed");
    remote.state.intercept = undefined;
    await expect(cloud.saveBlock(hash, bytes, tag!)).rejects.toThrow("backup_cleanup_unsafe");
    remote.state.tags = "weak";
    await expect(remove()).rejects.toThrow("backup_cleanup_unsafe");
    expect(remote.state.deletes).toHaveLength(1);
    remote.state.tags = "strong";
    await remove();
    expect(remote.objects.has(blocks + hash)).toBe(false);
    await expect(cloud.saveBlock(hash, bytes)).rejects.toThrow("backup_cleanup_unsafe");
    expect(late()).toBe(204);
    expect(remote.objects.has(blocks + hash)).toBe(false);
  } finally { remote.close(); }
});

// Old writers persisted only an encrypted list of authorized pairs, before any DELETEs.
function legacyCleanup(src: ReturnType<typeof desktop>) {
  const files = readdirSync(src.dir), prefix = ".backup-cleanup-";
  const file = files.find(name => name.startsWith(prefix))!, binding = file.slice(prefix.length);
  const path = join(src.dir, file);
  const entries = unseal(readFileSync(path, "utf8"), src.key, "prune-receipt", binding) as [string, number][];
  writeFileSync(path, seal(entries.map(([hash, size]) => [hash, size]), src.key, "prune-receipt", binding));
  for (const name of files.filter(n => n.startsWith(".backup-block-deletes-"))) rmSync(join(src.dir, name));
  return entries.map(([hash]) => blocks + hash);
}

for (const scenario of ["new login", "absent after retry"] as const) {
  test.skipIf(offline)("an old WebDAV removal stays isolated across " + scenario, async () => {
    const src = desktop(), remote = storage(false);
    const { target, state, objects, names } = remote;
    try {
      const f = syntheticMedia(src);
      await saveMedia(src, f.key, target, "audio");
      await src.call("save", undefined, ["--media", "exclude"]);
      const plan = await src.call("space", undefined, ["--keep", "1"]);
      let late!: () => number;
      let delayed!: string;
      state.intercept = (name, req, apply) => {
        if (name.startsWith(blocks) && req.method === "DELETE") {
          delayed = name;
          late = apply;
          return 504;
        }
      };
      expect(await src.call("prune", undefined, pruneArgs(plan))).toMatchObject({ removed_points: 1, incomplete: true });
      state.intercept = undefined;
      expect(legacyCleanup(src)).toContain(delayed);
      const before = names();
      let config = target;
      if (scenario === "new login") {
        // Same folder, same key, same data, new login after disconnecting.
        rmSync(join(src.dir, "incremental-backup.json"));
        config = { ...target, username: randomUUID() };
        state.basic = "Basic " + Buffer.from(config.username + ":" + config.password).toString("base64");
      } else {
        // A retry deleted the same object while the original request was delayed.
        // The app stopped between that deletion and retiring the old plan.
        for (const name of objects.keys()) if (name.startsWith(blocks) &&
          !names().some(p => JSON.parse(objects.get(p)!.toString()).blocks.includes(name.slice(blocks.length)))) objects.delete(name);
        expect(objects.has(delayed)).toBe(false);
      }
      const result = await saveMedia(src, f.key, config, "audio").then(() => "published", (e: Error) => e.message);
      expect(late()).toBe(204);
      expect(result).toContain("backup_cleanup_unsafe");
      expect(names()).toEqual(before);
      expect(objects.has(delayed)).toBe(false);
      await expect(saveMedia(src, f.key, config, "audio")).rejects.toThrow("backup_cleanup_unsafe");
      // A legacy plan never authorizes deletion under another account.
      expect(state.deletes.filter(n => n.startsWith(blocks))).toEqual([delayed]);
    } finally { remote.close(); src.close(); }
  }, 30_000);
}

test.skipIf(offline)("an interrupted legacy cleanup cannot silently reuse a possibly deleted block after upgrade", async () => {
  const src = desktop(), remote = storage(false);
  try {
    const f = syntheticMedia(src);
    const save = () => saveMedia(src, f.key, remote.target, "frames");
    await save();
    await src.call("save", undefined, ["--media", "exclude"]);
    const plan = await src.call("space", undefined, ["--keep", "1"]);
    let late!: () => number;
    remote.state.intercept = (name, req, apply) => {
      if (name.startsWith(blocks) && req.method === "DELETE") { late = apply; return 504; }
    };
    expect(await src.call("prune", undefined, pruneArgs(plan))).toMatchObject({ removed_points: 1, incomplete: true });
    remote.state.intercept = undefined;
    const entries = legacyCleanup(src);
    expect(entries.map(name => remote.state.deletes.includes(name))).toEqual([true, false]);
    await expect(save()).rejects.toThrow("backup_cleanup_unsafe");
    expect(late()).toBe(204);
    // The receipt cannot prove the second request was never dispatched.
    await expect(save()).rejects.toThrow("backup_cleanup_unsafe");
    expect(remote.objects.delete(entries[1]!)).toBe(true);
    // Even the disappearance of every object (and retirement of the
    // original plan) cannot disambiguate multiple unguarded attempts.
    await src.call("space", undefined, ["--keep", "1"]);
    expect(readdirSync(src.dir).some(name => name.startsWith(".backup-cleanup-"))).toBe(false);
    await expect(save()).rejects.toThrow("backup_cleanup_unsafe");
    expect(await src.call("save", undefined, ["--media", "exclude"])).toBeDefined();
  } finally { remote.close(); src.close(); }
}, 30_000);

test.skipIf(offline)("legacy reupload of an earlier block cannot hide a later in-flight DELETE", async () => {
  const src = desktop(), remote = storage(false), replacement = storage(false);
  const { target, state, objects, names } = remote;
  const output = mkdtempSync(join(tmpdir(), "tacit-legacy-export-"));
  try {
    const f = syntheticMedia(src);
    const save = (scope: string) => saveMedia(src, f.key, target, scope);
    await save("include");
    await src.call("save", undefined, ["--media", "exclude"]);
    const plan = await src.call("space", undefined, ["--keep", "1"]);
    let late!: () => number, count = 0;
    state.intercept = (name, req, apply) => {
      // Audio and its metadata, then the frame, then its time index.
      if (req.method === "DELETE" && name.startsWith(blocks) && ++count === 4) { late = apply; return 504; }
    };
    expect(await src.call("prune", undefined, pruneArgs(plan))).toMatchObject({ removed_points: 1, incomplete: true });
    state.intercept = undefined;
    const order = state.deletes.filter(name => name.startsWith(blocks));
    expect(order.map(name => objects.has(name))).toEqual([false, false, false, true]);
    expect((await save("audio")).media.recordings).toBe(1);
    expect(order.map(name => objects.has(name))).toEqual([true, true, false, true]);
    expect(legacyCleanup(src)).toEqual(order);
    const before = names();
    // A failed scan must not mark the unexamined suffix as tracked.
    state.onRequest = (method, name) => { if (method === "HEAD" && name === order[3]) return 503; };
    await src.call("space", undefined, ["--keep", "1"], "backup_cloud_network");
    state.onRequest = undefined;
    const failed = await save("frames").then(() => null, (error: Error) => error.message);
    expect(late()).toBe(204);
    expect(objects.has(order[3]!)).toBe(false);
    expect(names()).toEqual(before);
    expect(failed).toContain("backup_cleanup_unsafe");
    await expect(save("frames")).rejects.toThrow("backup_cleanup_unsafe");
    expect(objects.has(order[3]!)).toBe(false);
    expect((await saveMedia(src, f.key, replacement.target, "frames")).media.frames).toBe(1);
    expect((await saveMedia(src, f.key, replacement.target, "frames")).written_bytes).toBe(0);
    const point = JSON.parse(src.config()).pointId;
    const result = await src.call("export-media", { ...replacement.target, secret: src.key }, ["--point", point, "--output", output]);
    expect(readFileSync(join(result.folder, "visual-frames", f.frame + ".jpg")).equals(f.photo)).toBe(true);
  } finally { replacement.close(); remote.close(); src.close(); rmSync(output, { recursive: true, force: true }); }
}, 30_000);

test.skipIf(offline)("WebDAV distinguishes unavailable properties from a failed collection or member", async () => {
  const { state, target, objects, close } = storage(false);
  const cloud = new CloudStorage(target);
  try {
    objects.set(points + "fixture.json", Buffer.alloc(1));
    state.davStatus = "<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
      "<D:propstat><D:prop><D:displayname/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>";
    expect(await cloud.points()).toEqual(["fixture.json"]);
    state.davStatus = '<status xmlns="DAV:">HTTP/1.1 403 Forbidden</status>';
    await expect(cloud.points()).rejects.toThrow("backup_cloud_access");
    state.davStatus = "<D:status>unknown</D:status>";
    await expect(cloud.points()).rejects.toThrow("backup_bundle_invalid");
  } finally { close(); }
});

test.skipIf(offline)("WebDAV rejects a partial 207 listing with a collection-level 507 before cleanup", async () => {
  const src = desktop(), { target, state, close } = storage(false);
  try {
    await src.call("save", target);
    src.edit("second synthetic entry");
    await src.call("save");
    const plan = await src.call("space", undefined, ["--keep", "1"]);
    expect(plan.removable_points).toBe(1);
    state.davStatus = "<D:status>HTTP/1.1 507 Insufficient Storage</D:status><D:error><D:number-of-matches-within-limits/></D:error>";
    await src.call("prune", undefined, pruneArgs(plan), "backup_cloud_quota");
    expect(state.deletes).toHaveLength(0);
  } finally { close(); src.close(); }
}, 30_000);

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
async function saveMedia(src: ReturnType<typeof desktop>, audioKey: Buffer, destination: string | CloudTarget,
  scope = "include", action: "save" | "space" | "estimate" = "save") {
  const script = [
    'import { saveCloud, saveIncrementalBackup, manageBackupSpace } from "./hub/src/incremental-backup.ts";',
    'const {raw,dir,destination,scope,action}=await Bun.stdin.json();',
    'const source={audioKey:()=>Buffer.from(raw,"base64"),windows:false};',
    'if (action !== "save") console.log(JSON.stringify(await manageBackupSpace(dir,action,1,undefined,source))); else {',
    'const state = typeof destination === "string" ? saveIncrementalBackup(dir,destination,false,new Date(),scope,source)',
    '  : await saveCloud(dir,destination,false,scope,source);',
    'if(state.error) throw Error(state.error);',
    'console.log(JSON.stringify(state.last)); }',
  ].join("\n");
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: join(import.meta.dir, "../.."), env: src.env,
    stdin: Buffer.from(JSON.stringify({ raw: audioKey.toString("base64"), dir: src.dir, destination, scope, action })),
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

function librarySnapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => {
    const file = join(f.parentPath, f.name);
    return [file, createHash("sha256").update(readFileSync(file)).digest("hex")];
  }).sort();
}

test("recovery verification checks exactly the selected point and leaves a running library and credentials untouched", async () => {
  const src = desktop(), other = desktop(), parent = mkdtempSync(join(tmpdir(), "tacit-check-"));
  try {
    const bundle = join(parent, "full");
    await src.call("create", undefined, ["--output", bundle]);
    src.edit("private synthetic text for the first point");
    const store = (await src.call("save", undefined, ["--output", parent])).path;
    src.edit("later private synthetic text");
    await src.call("save");
    const [latest, old] = await src.call("points", undefined, ["--bundle", parent]);
    const verify = (id: string, key: string, failure?: string) =>
      src.call("verify-recovery", undefined, ["--bundle", parent, "--point", id, "--key-stdin", "--format", "sealed"], failure, key);
    const live = new HubDB(join(src.dir, "history.db"), src.key);
    try {
      // Make temporary database cleanup observable on both success and failure.
      const scratch = join(other.dir, "verification");
      mkdirSync(scratch);
      Object.assign(src.env, { TMPDIR: scratch, TEMP: scratch, TMP: scratch });
      const before = librarySnapshot(src.dir), backup = librarySnapshot(parent);
      const legacy = await src.call("verify-recovery", undefined, ["--bundle", bundle, "--format", "sealed", "--key-stdin"], undefined, src.master);
      expect(legacy).toMatchObject({ key_verified: true, database: { records: 0 }, deletions: "unknown", media_check: "none" });
      expect(await verify(old.id, src.master)).toMatchObject({ database: { records: 1 }, key_verified: true, deletions: "unknown" });
      expect((await verify(latest.id, src.master)).database.records).toBe(2);
      const mac = exportKeys(account => ({ status: 0, value: account === "db-key" ? src.key : generate() })).text.replaceAll("\n", "");
      const macArgs = ["--bundle", parent, "--point", old.id, "--key-stdin"];
      expect((await src.call("verify-recovery", undefined, macArgs, undefined, mac)).database.records).toBe(1);
      await src.call("verify-recovery", undefined, macArgs, "backup_key_invalid", mac + " " + mac);
      const originalCLI = await src.call("verify", undefined, ["--bundle", parent, "--point", latest.id, "--key-stdin"], undefined, src.key);
      expect(Object.keys(originalCLI).sort()).toEqual(["database", "key_verified"]);
      await verify(latest.id, other.master, "backup_key_invalid");
      await src.call("verify-recovery", undefined, ["--bundle", parent, "--point", latest.id], "backup_bundle_invalid");
      await src.call("verify-recovery", undefined, ["--bundle", parent, "--point", latest.id, "--key-stdin", "--output", parent],
        "backup_bundle_invalid", src.key);
      expect(librarySnapshot(parent)).toEqual(backup);
      const index = JSON.parse(readFileSync(join(store, "points", latest.id + ".json"), "utf8"));
      const hash = index.blocks.at(-1);
      const file = join(store, "blocks", hash.slice(0, 2), hash);
      const block = readFileSync(file);
      rmSync(file);
      await verify(latest.id, src.master, "backup_file_missing");
      writeFileSync(file, Buffer.alloc(block.length));
      await verify(latest.id, src.master, "backup_file_changed");
      expect(readdirSync(scratch).filter(name => name.startsWith("tacit-verify-"))).toEqual([]);
      expect(librarySnapshot(src.dir)).toEqual(before);
      expect(live.db.prepare("SELECT count(*) FROM records").pluck().get()).toBe(2);
    } finally { live.close(); }
  } finally { src.close(); other.close(); rmSync(parent, { recursive: true, force: true }); }
}, 40_000);

test("recovery verification separates failed local media from a usable text library", async () => {
  const src = desktop(), parent = mkdtempSync(join(tmpdir(), "tacit-check-media-"));
  try {
    const f = syntheticMedia(src);
    const saved = await saveMedia(src, f.key, parent);
    const [{ id }] = await src.call("points", undefined, ["--bundle", parent]);
    const args = ["--bundle", parent, "--point", id, "--key-stdin"];
    const verify = () => src.call("verify-recovery", undefined, args, undefined, src.key);
    const before = librarySnapshot(src.dir);
    expect(await verify()).toMatchObject({ database: { records: 2 }, media_check: "verified", media: saved.media });
    const root = join(saved.path, "blocks");
    const block = readdirSync(root).flatMap(group => readdirSync(join(root, group)).map(name => join(root, group, name)))
      .find(path => readFileSync(path).length === f.audio.length + 28)!;
    writeFileSync(block, randomBytes(f.audio.length + 28));
    expect(await verify()).toMatchObject({ database: { records: 2 }, media_check: "failed" });
    await src.call("verify", undefined, args, "backup_file_changed", src.key);
    expect(librarySnapshot(src.dir)).toEqual(before);
  } finally { src.close(); rmSync(parent, { recursive: true, force: true }); }
}, 25_000);

for (const s3 of [true, false]) test.skipIf(offline)((s3 ? "S3" : "WebDAV") +
  " recovery verification downloads only the chosen text and ledger, without writes or media reads", async () => {
  const src = desktop(), dst = desktop(), remote = storage(s3);
  try {
    const f = syntheticMedia(src);
    const saved = await saveMedia(src, f.key, remote.target);
    const [{ id }] = await dst.call("points", remote.target);
    src.edit("later synthetic note");
    await saveMedia(src, f.key, remote.target);
    const args = ["--point", id, "--format", "sealed"];
    const verify = (secret: string, error?: string) =>
      dst.call("verify-recovery", { ...remote.target, secret }, args, error);
    const index = JSON.parse(remote.objects.get(points + id + ".json")!.toString());
    const read: string[] = [], methods = new Set<string>();
    remote.state.onRequest = (method, name) => { methods.add(method); read.push(name); };
    const before = librarySnapshot(dst.dir), uploads = remote.state.uploads;
    await verify(dst.master, "backup_key_invalid");
    expect(read.filter(name => name.startsWith(blocks))).toHaveLength(0);
    read.length = 0;
    expect(await verify(src.master)).toMatchObject({
      key_verified: true, database: { records: 2 }, deletions: "none", media_check: "index_only", media: saved.media,
    });
    expect(read.sort()).toEqual(["tacit-backups/store.json", points + id + ".json", ledger, ledger,
      ...index.blocks.map((hash: string) => blocks + hash)].sort());
    const key = blocks + index.blocks[0], original = remote.objects.get(key)!;
    remote.objects.delete(key);
    await verify(src.master, "backup_file_missing");
    remote.objects.set(key, Buffer.alloc(original.length));
    await verify(src.master, "backup_file_changed");
    remote.objects.set(key, original);
    remote.objects.delete(ledger);
    await verify(src.master, "backup_cut_unverified");
    remote.objects.set(ledger, randomBytes(32));
    await verify(src.master, "backup_cut_unverified");
    expect([...methods]).toEqual(["GET"]);
    expect(remote.state.uploads).toBe(uploads);
    expect(remote.state.deletes).toHaveLength(0);
    expect(librarySnapshot(dst.dir)).toEqual(before);
  } finally { remote.close(); src.close(); dst.close(); }
}, 30_000);

for (const cloud of [false, true]) test.skipIf(cloud && offline)((cloud ? "cloud" : "folder") +
  " recovery verification on the original desktop requires both portable cut keys and an independent current ledger", async () => {
  const x = lab({ public: true }), src = desktop(x.dir, x.secret), dst = desktop();
  const parent = mkdtempSync(join(tmpdir(), "tacit-check-cuts-"));
  const remote = cloud ? storage(false) : null;
  try {
    x.sql.prepare("INSERT INTO distill_state VALUES('device_hub_id',json_quote(?))").run("lab");
    const path = (await src.call("save", remote?.target, cloud ? [] : ["--output", parent])).path;
    const latest = async () => (await src.call("points", remote?.target, cloud ? [] : ["--bundle", parent]))[0].id;
    const verify = (id: string, secret: string, error?: string, machine = src, action = "verify-recovery") =>
      machine.call(action, remote ? { ...remote.target, secret } : undefined,
        ["--point", id, "--format", "sealed", ...(remote ? [] : ["--bundle", parent, "--key-stdin"])],
        error, remote ? undefined : secret);
    const old = await latest();
    const previous = remote?.objects.get(ledger);
    x.commit();
    for (const [version, key] of x.keys) src.secrets.create("cut-fingerprint-" + version, key.toString("hex"));
    src.secrets.create("cut-plan", x.hooks.planKey.toString("hex"));
    const extra = cutBackupSuffix(x.dir, src.secrets);
    const full = windowsBackupLines(Buffer.from(src.master, "hex"), randomBytes(32)).join(" ") + extra;
    const mac = exportKeys(account => ({ status: 0, value:
      account === "audio-key-hex" || account === "device-key" ? generate() : src.secrets.read(account)! }), new Date(), x.dir);
    // The disconnected copy still knows nothing about the cut. The source must veto it.
    await verify(old, src.master, "backup_cut_unverified");
    // On another machine the full key backup alone reveals that this point is stale.
    await verify(old, full, "backup_cut_unverified", dst);
    // The restore command creates a persistent, empty lock file even on failure.
    const destination = () => librarySnapshot(dst.dir).filter(([file]) => file !== join(dst.dir, ".restore-work-access"));
    const fresh = destination();
    await verify(old, full, "backup_cut_unverified", dst, "restore-local");
    expect(destination()).toEqual(fresh);
    await src.call("save");
    const current = await latest(), before = librarySnapshot(src.dir), untouched = librarySnapshot(dst.dir);
    await verify(old, full, "backup_cut_unverified", dst);
    await verify(current, src.master, "backup_cut_unverified");
    await verify(current, src.master, "backup_cut_unverified", src, "verify");
    await verify(current, full.slice(0, -5), "backup_cut_unverified");
    expect((await verify(current, full)).deletions).toBe("matched");
    expect((await verify(current, full, undefined, dst)).deletions).toBe("matched");
    const macInput = mac.text.replaceAll("\n", "");
    const result = await src.call("verify-recovery", remote ? { ...remote.target, secret: macInput } : undefined,
      ["--point", current, ...(remote ? [] : ["--bundle", parent, "--key-stdin"])], undefined, remote ? undefined : macInput);
    expect(result.deletions).toBe("matched");
    if (remote) {
      let reads = 0;
      remote.state.onRequest = (_method, name) => {
        if (name === ledger && ++reads === 2) remote.objects.set(ledger, previous!);
      };
      await verify(current, full, "backup_cut_unverified");
      expect(reads).toBe(2);
    } else {
      const mirror = join(path, "tacit-cut-ledger.json");
      writeFileSync(mirror, "damaged");
      await verify(current, full, "backup_cut_unverified");
      rmSync(mirror);
    }
    await verify(current, full, "backup_cut_unverified");
    expect(librarySnapshot(src.dir)).toEqual(before);
    expect(librarySnapshot(dst.dir)).toEqual(untouched);
    expect(dst.secrets.has("cut-fingerprint-1")).toBe(false);
  } finally { remote?.close(); x.cleanup(); dst.close(); rmSync(parent, { recursive: true, force: true }); }
}, 45_000);

for (const provider of ["folder", "s3", "webdav"]) test.skipIf(offline && provider !== "folder")(
  provider + " binds desktop expansion to the reviewed backup selection", async () => {
    const src = desktop(), parent = mkdtempSync(join(tmpdir(), "tacit-expand-"));
    const remote = provider === "folder" ? null : storage(provider === "s3");
    const bind = (value: string) => Object.assign(src.env, { RA_BACKUP_SELECTION: value });
    try {
      await src.call("save", remote?.target, remote ? [] : ["--output", parent]);
      expect((await src.call("status")).selection_id).toBeUndefined();
      bind("inspect");
      const first = await src.call("status");
      expect(first.selection_id).toMatch(/^[a-f0-9]{64}$/);
      // Same display path, different configuration while the confirmation is open.
      await src.call("save", undefined, ["--media", "frames"]);
      const changed = await src.call("status");
      expect(changed.path).toBe(first.path);
      expect(changed.selection_id).not.toBe(first.selection_id);
      const before = src.config(), requests = remote?.state.requests ?? 0;
      bind(first.selection_id);
      await src.call("save", undefined, ["--media", "include"], "backup_selection_changed");
      expect(src.config()).toBe(before);
      if (remote) expect(remote.state.requests).toBe(requests);
      bind(changed.selection_id);
      const saved = await src.call("save", undefined, ["--media", "include"]);
      expect(saved.include_media).toBe(true);
      expect(saved.selection_id).toBeUndefined();
    } finally { src.close(); remote?.close(); rmSync(parent, { recursive: true, force: true }); }
  }, 30_000);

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

test("the local library backup excludes both desktop layouts for recordings from remote bindings", async () => {
  const src = desktop(), target = mkdtempSync(join(tmpdir(), "tacit-audio-scope-"));
  try {
    const f = syntheticMedia(src);
    expect((await saveMedia(src, f.key, target, "audio")).media).toEqual({ frames: 0, recordings: 1, pending: 1 });
    const binding = join(src.dir, "remote-abcdefghijklmnopqrstuvwxyz");
    const mac = join(binding, "audio-generation-7", "audio"), windows = join(binding, "audio-generation-8");
    mkdirSync(join(binding, "audio-generation-7"), { recursive: true });
    renameSync(join(src.dir, "audio"), mac);
    for (const path of [mac, windows]) {
      if (path === windows) renameSync(mac, windows);
      const before = librarySnapshot(path);
      expect((await saveMedia(src, f.key, target, "audio")).media).toEqual({ frames: 0, recordings: 0, pending: 0 });
      expect(librarySnapshot(path)).toEqual(before);
    }
  } finally { src.close(); rmSync(target, { recursive: true, force: true }); }
}, 20_000);

test("audio left before its first metadata write is reported as incomplete and never exported", async () => {
  const src = desktop(), dst = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-incomplete-audio-"));
  try {
    const f = syntheticMedia(src);
    const day = join("audio", "2026-11-08");
    for (const name of [f.clip, "audio.pack", null]) {
      const dir = join(src.dir, day, ulid());
      mkdirSync(dir);
      if (name) writeFileSync(join(dir, name), randomBytes(96));
    }
    // One open session and two unfinished writes. The empty folder is not audio.
    expect((await saveMedia(src, f.key, temp, "audio")).media).toEqual({ frames: 0, recordings: 1, pending: 3 });
    const id = (await dst.call("points", undefined, ["--bundle", temp]))[0].id;
    const result = await dst.call("export-media", undefined,
      ["--point", id, "--output", temp, "--format", "sealed", "--bundle", temp, "--key-stdin"], undefined, src.master);
    expect(readdirSync(join(result.folder, day))).toEqual([f.id]);
    expect(readFileSync(join(result.folder, f.path, "mic-0001.aac")).equals(f.audio)).toBe(true);
  } finally { src.close(); dst.close(); rmSync(temp, { recursive: true, force: true }); }
}, 45_000);

test("Mac audio packs preserve portable AAC and reject damaged packs even with a leftover loose file", async () => {
  const src = desktop(), dst = desktop(), temp = mkdtempSync(join(tmpdir(), "tacit-packed-test-"));
  try {
    const { id, name, testKeyByte, audio, pack } = audioPack;
    const key = Buffer.alloc(32, testKeyByte), date = "2026-11-08";
    const path = join("audio", date, id), dir = join(src.dir, path);
    mkdirSync(dir, { recursive: true });
    const times = { t_start: date + "T10:00:00+08:00", t_end: date + "T10:01:00+08:00" };
    const meta = { ...times, id, status: "done", segments: [{ ...times, file: name, track: "mic" }] };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    const data = Buffer.from(pack, "base64"), archive = join(dir, "audio.pack");
    writeFileSync(archive, data);
    const save = () => saveMedia(src, key, temp, "audio");
    expect((await save()).media.recordings).toBe(1);
    const point = (await dst.call("points", undefined, ["--bundle", temp]))[0].id;
    const result = await dst.call("export-media", undefined,
      ["--bundle", temp, "--point", point, "--key-stdin", "--output", temp], undefined, src.key);
    const folder = join(result.folder, path);
    expect(readdirSync(folder).sort()).toEqual(["meta.json", "mic-0001.aac"]);
    expect(readFileSync(join(folder, "mic-0001.aac")).toString("base64")).toBe(audio);
    writeFileSync(join(dir, name), data.subarray(0, 28 + Buffer.from(audio, "base64").length));
    for (const i of [0, data.length - 5, data.length - 1]) {
      const bad = Buffer.from(data);
      bad[i] = bad[i]! ^ 1;
      writeFileSync(archive, bad);
      await expect(save()).rejects.toThrow();
    }
    rmSync(archive);
    expect((await save()).written_bytes).toBe(0);
  } finally { src.close(); dst.close(); rmSync(temp, { recursive: true, force: true }); }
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

test.skipIf(offline)("cleanup counts shared media once and verifies retained originals before removing old ones", async () => {
  const src = desktop(), dst = desktop(), remote = storage(true);
  const output = mkdtempSync(join(tmpdir(), "tacit-media-space-"));
  try {
    const f = syntheticMedia(src);
    const run = (action: "save" | "space" | "estimate") => saveMedia(src, f.key, remote.target, "include", action);
    const first = await run("estimate");
    expect(remote.state.requests).toBe(0);
    const start = await run("save");
    expect(first.estimated_bytes).toBeGreaterThanOrEqual(start.written_bytes);
    const original = [...remote.objects].find(([name, b]) => name.startsWith(blocks) && b.length === f.photo.length + 28)!;
    const audio = [...remote.objects].find(([name, b]) => name.startsWith(blocks) && b.length === f.audio.length + 28)!;
    rmSync(join(src.dir, "visual-frames", f.frame + ".frame"));
    await run("save");
    const preview = await run("space");
    expect(preview.reclaimable_bytes).toBeGreaterThan(original[1].length);
    expect(preview.estimated_bytes).toBeLessThan(first.estimated_bytes);
    // The regular sealed-file CLI does not have our synthetic recorder key.
    const unavailable = await src.call("space", undefined, ["--keep", "1"]);
    expect(unavailable.estimated_bytes).toBeNull();
    expect(unavailable.plan).toBe(preview.plan);
    remote.objects.set(audio[0], randomBytes(audio[1].length));
    await src.call("prune", undefined, pruneArgs(preview), "backup_cleanup_unsafe");
    expect(remote.state.deletes).toHaveLength(0);
    remote.objects.set(audio[0], audio[1]);
    expect(await src.call("prune", undefined, pruneArgs(preview))).toMatchObject({ removed_points: 1, incomplete: false });
    expect(remote.objects.has(original[0])).toBe(false);
    expect(remote.objects.has(audio[0])).toBe(true);
    const latest = (await dst.call("points", remote.target))[0].id;
    const result = await dst.call("export-media", { ...remote.target, secret: src.key }, ["--point", latest, "--output", output]);
    expect(readFileSync(join(result.folder, f.path, "mic-0001.aac")).equals(f.audio)).toBe(true);
  } finally { remote.close(); src.close(); dst.close(); rmSync(output, { recursive: true, force: true }); }
}, 45_000);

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
    const extract = async (id: string, input: string, error?: string) => dst.call("export-media",
      { ...remote.target, secret: input }, ["--point", id, "--output", output], error);
    // A disconnected backup still has the pre-cut ledger. The supplied recovery
    // material already proves this point cannot safely export its original audio.
    await extract(old, secret, "backup_cut_unverified");
    expect(readdirSync(output)).toEqual([]);
    await saveMedia(src, f.key, remote.target);
    const latest = (await dst.call("points", remote.target))[0].id;
    await extract(old, secret, "backup_cut_unverified");
    await extract(latest, src.key, "backup_cut_unverified");
    expect(readdirSync(output)).toEqual([]);
    const authenticated = remote.objects.get(ledger)!;
    const plan = await saveMedia(src, f.key, remote.target, "include", "space");
    remote.objects.delete(ledger);
    await src.call("prune", undefined, pruneArgs(plan), "backup_file_missing");
    expect(remote.state.deletes).toHaveLength(0);
    remote.objects.set(ledger, authenticated);
    expect(await src.call("prune", undefined, pruneArgs(plan))).toMatchObject({ removed_points: 1, incomplete: false });
    expect(remote.objects.get(ledger)).toBe(authenticated);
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
