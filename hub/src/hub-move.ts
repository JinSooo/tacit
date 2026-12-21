// An offline transfer of a *single* authority. The backup never becomes a running
// hub by itself. A receipt names one staged destination and is stable across retries.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { copyPrivate, createBackup, fileHash, inspectDatabase, verifyBackup } from "./backup.ts";
import { HubDB } from "./db.ts";
import { identityFromRaw } from "./devices/envelope.ts";
import { resetProjection } from "./devices/projection-store.ts";
import { fullSync, hasOpenJournal, publishPrivateFile, replaceFile, syncDirectory, unlinkFile } from "./file-operations.ts";
import { acquireMoveAccess, moveFence, requireWritableHistory } from "./history-access.ts";
import { readHubBinding } from "./hub-binding.ts";
import { isValidTimeZone } from "./hub-json.ts";
import { openSecretStore, relayAccount, type SecretStore } from "./secrets/index.ts";
import { sealedFileStore } from "./secrets/sealed-file.ts";
import { cutIdentity } from "./segment-cut-keys.ts";
import { checkedKeys } from "./segment-cut-marks.ts";
import { committedCuts } from "./segment-cut-ledger-mirror.ts";

type Phase = "prepared" | "staged" | "released";
type State = { phase: Phase; id: string; digest: string; target?: string };
type Settings = { action: string; dir: string; bundle: string; keyFile: string };
const pending = ".incoming-history";
const failure = (code: string): never => { throw Object.assign(new Error(code), { code }); };
function check(condition: unknown, code = "move_invalid"): asserts condition {
  if (!condition) failure(code);
}
function json(file: string) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 16_384);
  return JSON.parse(readFileSync(file, "utf8"));
}
function note(path: string, value: object) {
  const data = JSON.stringify(value);
  if (!publishPrivateFile(path, data)) check(JSON.stringify(json(path)) === data, "move_mismatch");
}
function ticket(key: string, phase: Phase, id: string, digest: string, target = "") {
  return createHmac("sha256", key).update(JSON.stringify(["tacit/hub-move/v1", phase, id, digest, target])).digest("hex");
}

function requireSecret(store: SecretStore, name: string) {
  return store.read(name) ?? failure("move_secret_missing");
}

// Deliberately exclude provider credentials, collector keys, samples, audio and local API tokens.
async function requiredSecrets(file: string, source: SecretStore) {
  const key = requireSecret(source, "db-key");
  const db = new HubDB(file, key, { fileMustExist: true, frozen: true });
  try {
    const sql = db.db;
    const names = ["db-key"];
    const hub = sql.prepare("SELECT json_extract(v,'$') FROM distill_state WHERE k='device_hub_id'").pluck().get();
    if (hub) {
      check((await identityFromRaw(requireSecret(source, "device-key"))).hubID === hub, "move_wrong_identity");
      names.push("device-key");
    } else check(!sql.prepare("SELECT 1 FROM devices").get(), "move_wrong_identity");
    for (const { space } of sql.prepare<[], { space: string }>(
      "SELECT space FROM relay_spaces WHERE discarded=0 AND remote_deleted=0 ORDER BY space").all()) names.push(relayAccount(space));
    if (sql.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_ops'").get()) {
      check(!sql.prepare("SELECT 1 FROM cut_ops WHERE state='preview'").get(), "move_deletion_pending");
      committedCuts(sql);
      if (sql.prepare("SELECT 1 FROM cut_ops").get()) names.push("cut-plan");
      const known = checkedKeys(db, {
        hub: cutIdentity(sql) ?? "", read: v => Buffer.from(requireSecret(source, "cut-fingerprint-" + v), "hex"),
        current: () => failure("move_no_new_keys"),
      });
      for (const version of known.keys()) names.push("cut-fingerprint-" + version);
    }
    return new Map(names.map(name => [name, requireSecret(source, name)]));
  } finally { db.close(); }
}

function digestOf(bundle: string) {
  return fileHash(join(bundle, "history", "manifest.json")).sha256;
}

function matchBackup(file: string, expected: string) {
  const info = lstatSync(file);
  check(info.isFile() && info.nlink === 1 && !hasOpenJournal(file) &&
    fileHash(file).sha256 === expected, "move_snapshot_changed");
}

function readState(path: string): State {
  const state = json(path);
  check(["prepared", "staged", "released"].includes(state?.phase) && typeof state.id === "string" &&
    /^[a-f0-9]{64}$/.test(state.digest));
  return state;
}

function inside(parent: string, path: string) { return parent === path || path.startsWith(parent + sep); }

export async function moveHub({ action, dir, bundle, keyFile }: Settings, store?: SecretStore) {
  check(["prepare", "stage", "release", "activate", "cancel", "status"].includes(action), "move_action");
  check(isAbsolute(dir) && isAbsolute(bundle) && isAbsolute(keyFile), "move_paths");
  const marker = join(dir, moveFence), history = join(bundle, "history"), live = join(dir, "history.db");
  const staged = join(dir, pending);
  if (action === "status") {
    const phase = existsSync(marker) ? readState(marker).phase :
      existsSync(join(dir, ".hub-move-installed.json")) && existsSync(live) ? "active" : "inactive";
    return { phase };
  }
  if (action === "stage") mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(lstatSync(dir).isDirectory() && !inside(realpathSync(dir), resolve(bundle)), "move_paths");
  const unlock = acquireMoveAccess(dir);
  try {
    const identity = join(bundle, "transfer.json");
    const receipt = join(bundle, "ready.json"), release = join(bundle, "released.json");
    if (action !== "cancel") {
      readHubBinding(dir, true);
      check(!existsSync(join(dir, ".history-restore")), "move_restore_pending");
    }
    if (action === "prepare") {
      requireWritableHistory(dir);
      const source = store ?? openSecretStore({ dataDir: dir });
      const key = requireSecret(source, "db-key");
      check(!process.env.RA_DB_KEY || process.env.RA_DB_KEY === key, "move_secret_conflict");
      check(!inside(realpathSync(dir), realpathSync(dirname(bundle))), "move_paths");
      mkdirSync(bundle, { mode: 0o700 });
      const keyParent = realpathSync(dirname(keyFile));
      check(!inside(realpathSync(bundle), keyParent) && !inside(realpathSync(dir), keyParent), "move_paths");
      check(publishPrivateFile(keyFile, randomBytes(32)), "move_key_exists");
      const backup = createBackup(dir, history, key, new Date(), "hub-move");
      const secrets = await requiredSecrets(join(history, "history.db"), source);
      const portable = sealedFileStore({ dataDir: bundle, masterKeyFile: keyFile });
      for (const [name, value] of secrets) check(portable.create(name, value) && portable.read(name) === value);
      const id = randomUUID(), digest = digestOf(bundle);
      const prepared = { phase: "prepared", id, digest } as const;
      note(identity, { ...prepared, proof: ticket(key, "prepared", id, digest) });
      matchBackup(live, backup.files.find(f => f.path === "history.db")!.sha256);
      note(marker, prepared);
      return { phase: prepared.phase, records: backup.database.records };
    }

    if (action === "cancel") {
      const current = readState(marker);
      check(current.phase === "prepared" && (!existsSync(identity) || json(identity).id === current.id), "move_cannot_cancel");
      unlinkFile(marker);
      syncDirectory(dir);
      return { phase: "cancelled" };
    }

    check(lstatSync(bundle).isDirectory() && !inside(realpathSync(bundle), realpathSync(dir)), "move_paths");
    check(!inside(realpathSync(bundle), realpathSync(keyFile)) && !inside(realpathSync(dir), realpathSync(keyFile)), "move_paths");
    const portable = sealedFileStore({ dataDir: bundle, masterKeyFile: keyFile });
    const key = requireSecret(portable, "db-key");
    const { id, digest, proof } = json(identity);
    check(typeof id === "string" && digest === digestOf(bundle) && proof === ticket(key, "prepared", id, digest), "move_mismatch");
    const { manifest } = verifyBackup(history, key);
    const expected = manifest.files.find(f => f.path === "history.db")!.sha256;
    const current = existsSync(marker) ? readState(marker) : null;
    if (current) check(current.id === id && current.digest === digest, "move_mismatch");
    if (action === "release") {
      check(current?.phase === "prepared" || current?.phase === "released", "move_not_prepared");
      matchBackup(live, expected);
      const owner = store ?? openSecretStore({ dataDir: dir });
      check(requireSecret(owner, "db-key") === key, "move_secret_conflict");
      for (const [name, value] of await requiredSecrets(join(history, "history.db"), portable)) {
        check(requireSecret(owner, name) === value, "move_secret_conflict");
      }
      const claim = json(receipt);
      const target = claim.target;
      check(typeof target === "string" && target.length === 36 && (!current.target || current.target === target)
        && claim.proof === ticket(key, "staged", id, digest, target), "move_receiver_mismatch");
      const released = { phase: "released", id, digest, target } as const;
      // Persist the old writer's retirement *before* granting permission, including across power loss.
      const temp = marker + "." + randomUUID();
      note(temp, released);
      replaceFile(temp, marker);
      syncDirectory(dir);
      note(release, { ...released, proof: ticket(key, "released", id, digest, target) });
      return { phase: released.phase, records: manifest.database.records };
    }
    check(!current || current.phase === "staged", "move_wrong_side");
    if (!current) {
      check(action === "stage" && readdirSync(dir).every(name => name === ".history-access" || name === ".history-access-journal"), "move_target_not_empty");
      check(!existsSync(receipt) && !existsSync(release), "move_already_staged");
    }
    const secrets = await requiredSecrets(join(history, "history.db"), portable);
    const ready = join(dir, ".hub-move-installed.json");
    const target = current?.target ?? randomUUID();
    const staging = { phase: "staged", id, digest, target };
    check(!process.env.RA_DB_KEY || process.env.RA_DB_KEY === key, "move_secret_conflict");
    // DPAPI may create a local root on first open. Fence before creating it so
    // that an interrupted stage remains resumable in the same directory.
    if (!current && !store && process.platform === "win32") note(marker, staging);
    const destination = store ?? openSecretStore({ dataDir: dir });
    for (const [name, value] of secrets) {
      const previous = destination.read(name);
      check(previous === null || previous === value, "move_secret_conflict");
    }
    if (!current) note(marker, staging);
    if (action === "stage") {
      check(!existsSync(live), "move_target_not_empty");
      if (!existsSync(ready)) {
        const temp = staged + "." + randomUUID();
        copyPrivate(join(history, "history.db"), temp);
        try {
          matchBackup(temp, expected);
          const db = new HubDB(temp, key, { fileMustExist: true, frozen: true });
          try {
            db.db.transaction(() => {
              // Other devices keep their identity and permissions. Local-only tools and
              // invitations must not move to the receiving computer.
              db.db.exec("DELETE FROM devices WHERE local_only=1; DELETE FROM distill_state WHERE k='device_pairing_invite'");
              resetProjection(db.db, Date.now());
            }).immediate();
          } finally { db.close(); }
          check(JSON.stringify(inspectDatabase(temp, key)) === JSON.stringify(manifest.database), "move_snapshot_changed");
          const fd = openSync(temp, "r+");
          try { fullSync(fd); } finally { closeSync(fd); }
          replaceFile(temp, staged);
          syncDirectory(dir);
          note(ready, { id, installed: fileHash(staged).sha256 });
        } finally { if (existsSync(temp)) unlinkFile(temp); }
      }
      const saved = json(ready);
      check(saved.id === id);
      matchBackup(staged, saved.installed);
      note(receipt, { ...staging, proof: ticket(key, "staged", id, digest, target) });
      return { phase: staging.phase, records: manifest.database.records };
    }
    check(current?.target && current.phase === "staged", "move_not_staged");
    check(existsSync(release) && json(release).proof === ticket(key, "released", id, digest, current.target), "move_not_released");
    const saved = json(ready);
    check(saved.id === id);
    if (!existsSync(live)) matchBackup(staged, saved.installed);
    else if (existsSync(staged)) check(lstatSync(staged).ino === lstatSync(live).ino, "move_target_not_empty");
    else matchBackup(live, saved.installed);
    for (const [name, value] of secrets) {
      if (!destination.has(name)) destination.create(name, value);
      check(destination.read(name) === value, "move_secret_conflict");
    }
    if (!existsSync(live)) {
      linkSync(staged, live);
      syncDirectory(dir);
    }
    if (existsSync(staged)) unlinkFile(staged);
    matchBackup(live, saved.installed);
    const tz = json(join(history, "settings.json")).timezone;
    if (isValidTimeZone(tz)) note(join(dir, "hub.json"), { timezone: tz });
    syncDirectory(dir);
    unlinkFile(marker);
    syncDirectory(dir);
    return { phase: "active", records: manifest.database.records };
  } finally { unlock(); }
}

export async function runHubMove(args: string[]) {
  const { values } = parseArgs({ args: args.slice(1), options: {
    "data-dir": { type: "string" }, bundle: { type: "string" }, "key-file": { type: "string" },
  } });
  const action = args[0];
  check(values["data-dir"] && (action === "status" || (values.bundle && (action === "cancel" || values["key-file"]))), "move_arguments");
  const result = await moveHub({ action, dir: resolve(values["data-dir"]), bundle: resolve(values.bundle ?? "."),
    keyFile: resolve(values["key-file"] ?? ".") });
  console.log(JSON.stringify(result));
}
