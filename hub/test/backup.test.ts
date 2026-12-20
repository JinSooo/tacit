import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "../src/backup.ts";
import { HubDB } from "../src/db.ts";
import { resolveTimezone } from "../src/hub-json.ts";
import { sealedFileStore } from "../src/secrets/sealed-file.ts";
import { fixture, setup } from "./helpers.ts";

test("creates a versioned backup bundle and verifies its encrypted history", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef", record = fixture({ source: "manual.note", source_ref: "backup-note" });
  ctx.db.close();
  rmSync(ctx.file);
  const db = new HubDB(ctx.file, key);
  db.ingest([record]);
  writeFileSync(join(ctx.dir, "models.json"), JSON.stringify({ tiers: {
    minute: { provider: "claude-cli", model: "haiku" },
    hour: { provider: "claude-cli", model: "sonnet" },
    day: { provider: "claude-cli", model: "sonnet" },
  } }) + "\n");
  db.close();
  const bundle = join(ctx.dir, "backup.tacitbackup");
  try {
    const manifest = createBackup(ctx.dir, bundle, key, new Date("2026-12-03T08:00:00.000Z"));
    expect(manifest.format).toBe("tacit-backup");
    expect(manifest.version).toBe(1);
    expect(manifest.database.records).toBe(1);
    expect(manifest.included.models).toBe(true);
    expect(manifest.included.audio).toBe(false);
    expect(existsSync(join(bundle, "history.db"))).toBe(true);
    expect(existsSync(join(bundle, "checksums.sha256"))).toBe(true);
    expect(verifyBackup(bundle, key)).toMatchObject({ key_verified: true, manifest });
    expect(readFileSync(join(bundle, "manifest.json"), "utf8")).not.toContain(key);
  } finally { ctx.cleanup(); }
});

test("creates a consistent bundle while the hub database is open", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef";
  ctx.db.close();
  rmSync(ctx.file);
  ctx.db = new HubDB(ctx.file, key);
  ctx.db.ingest([fixture({ source: "manual.note", source_ref: "open-backup-note" })]);
  const bundle = join(ctx.dir, "open-backup.tacitbackup");
  try {
    const manifest = createBackup(ctx.dir, bundle, key);
    expect(manifest.database.records).toBe(1);
    expect(verifyBackup(bundle, key).key_verified).toBe(true);
  } finally { ctx.cleanup(); }
});

test("restores a verified bundle into an empty data directory and preserves record ids", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef", record = fixture({ source: "manual.note", source_ref: "restore-note" });
  ctx.db.close();
  rmSync(ctx.file);
  const db = new HubDB(ctx.file, key);
  db.ingest([record]);
  db.close();
  const bundle = join(ctx.dir, "backup.tacitbackup"), target = join(ctx.dir, "restored");
  try {
    createBackup(ctx.dir, bundle, key);
    const manifest = restoreBackup(bundle, target, key);
    expect(manifest.database.records).toBe(1);
    const restored = new HubDB(join(target, "history.db"), key);
    try { expect(restored.get(record.id)?.body).toBe(record.body); }
    finally { restored.close(); }
    expect(existsSync(join(target, "backup-manifest.json"))).toBe(true);
  } finally { ctx.cleanup(); }
});

test("restores a fixed Hub timezone and lets an unconfigured Hub follow the new machine", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef";
  const priorTZ = process.env.TZ;
  try {
    delete process.env.TZ;
    ctx.db.close();
    rmSync(ctx.file);
    new HubDB(ctx.file, key).close();
    const configFile = join(ctx.dir, "hub.json");
    writeFileSync(configFile, JSON.stringify({ timezone: "Pacific/Auckland", port: 51234 }));
    for (const timezone of ["Pacific/Auckland", null]) {
      if (timezone === null) rmSync(configFile);
      const name = timezone ? "fixed" : "automatic";
      const bundle = join(ctx.dir, name + "-backup"), target = join(ctx.dir, name + "-restored");
      createBackup(ctx.dir, bundle, key);
      restoreBackup(bundle, target, key);
      expect(resolveTimezone({}, target)).toEqual({ timezone, source: timezone ? "file" : "unset" });
      if (timezone) expect(JSON.parse(readFileSync(join(target, "hub.json"), "utf8"))).toEqual({ timezone });
    }
  } finally {
    if (priorTZ === undefined) delete process.env.TZ;
    else process.env.TZ = priorTZ;
    ctx.cleanup();
  }
});

test("keeps sealed server secrets in the bundle and verifies them with the separate root key", () => {
  const ctx = setup();
  const dbKey = "0123456789abcdef0123456789abcdef";
  const rootKey = Buffer.alloc(32, 47);
  ctx.db.close();
  rmSync(ctx.file);
  const db = new HubDB(ctx.file, dbKey);
  db.ingest([fixture({ source: "manual.note", source_ref: "sealed-backup-note" })]);
  db.close();
  sealedFileStore({ dataDir: ctx.dir }, rootKey).write("db-key", dbKey);
  const bundle = join(ctx.dir, "sealed-backup.tacitbackup");
  try {
    createBackup(ctx.dir, bundle, dbKey);
    expect(verifyBackup(bundle, rootKey.toString("hex"), "sealed")).toMatchObject({ key_verified: true });
    expect(existsSync(join(bundle, "secrets.enc"))).toBe(true);
  } finally { rootKey.fill(0); ctx.cleanup(); }
});

test("a competing restore preserves the first completed copy in the destination", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef";
  const record = fixture({ source: "manual.note", source_ref: "competing-restore" });
  const bundle = join(ctx.dir, "bundle"), target = join(ctx.dir, "restored");
  try {
    ctx.db.close();
    rmSync(ctx.file);
    ctx.db = new HubDB(ctx.file, key);
    ctx.db.ingest([record]);
    createBackup(ctx.dir, bundle, key);
    mkdirSync(target);
    let otherCompleted = false;
    const parse = JSON.parse;
    // Finish the other restore after this one sees an empty target and starts verifying the manifest.
    const readingManifest = spyOn(JSON, "parse").mockImplementationOnce((text, reviver) => {
      readingManifest.mockRestore();
      const manifest = parse(text, reviver);
      expect(manifest.format).toBe("tacit-backup");
      restoreBackup(bundle, target, key);
      otherCompleted = true;
      return manifest;
    });
    try { expect(() => restoreBackup(bundle, target, key)).toThrow(expect.objectContaining({ code: "backup_target_not_empty" })); }
    finally { readingManifest.mockRestore(); }
    expect(otherCompleted).toBe(true);
    expect(existsSync(join(target, "backup-manifest.json"))).toBe(true);
    const restored = new HubDB(join(target, "history.db"), key, { fileMustExist: true });
    try { expect(restored.get(record.id)?.body).toBe(record.body); }
    finally { restored.close(); }
  } finally { ctx.cleanup(); }
});

test("rejects changed bundles and non-empty restore targets", () => {
  const ctx = setup();
  const key = "0123456789abcdef0123456789abcdef";
  ctx.db.close();
  rmSync(ctx.file);
  new HubDB(ctx.file, key).close();
  const bundle = join(ctx.dir, "backup.tacitbackup"), target = join(ctx.dir, "target");
  try {
    createBackup(ctx.dir, bundle, key);
    writeFileSync(join(bundle, "settings.json"), "changed\n");
    expect(() => verifyBackup(bundle, key)).toThrow(expect.objectContaining({ code: "backup_file_changed" }));
    writeFileSync(join(bundle, "settings.json"), JSON.stringify({ mode: "mac" }));
    mkdirSync(target);
    writeFileSync(join(target, "existing"), "keep");
    expect(() => restoreBackup(bundle, target, key)).toThrow(expect.objectContaining({ code: "backup_target_not_empty" }));
    // Windows opens the same folder under any letter case, so it must not be taken for another one.
    if (process.platform === "win32") {
      expect(() => restoreBackup(bundle, bundle.toUpperCase(), key)).toThrow(expect.objectContaining({ code: "backup_target_is_source" }));
    }
  } finally { ctx.cleanup(); }
});
