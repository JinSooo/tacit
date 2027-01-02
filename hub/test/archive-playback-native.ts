// Isolated Swift integration fixture. The recorder created and encrypted all
// inputs under a fresh temporary directory. This process has no live backend.
import { existsSync, realpathSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import sample from "../../schema/fixtures/archive-playback.json";
import { archivePlayback } from "../src/archive-playback.ts";
import * as desktop from "../src/incremental-backup.ts";
import { openSecretStore } from "../src/secrets/index.ts";
import { openBytes } from "../src/backup-envelope.ts";
import { HubDB } from "../src/db.ts";
import { ingestLocalAudio } from "../src/record-sources.ts";
import { registerRecording } from "../src/segment-cut-registry.ts";
import { registrationSchema } from "../src/segment-cut-schema.ts";
import { fixture } from "./helpers.ts";

async function run() {
  const dir = realpathSync(process.env.RA_DATA_DIR!);
  const args = process.argv.slice(2);
  const lab = dirname(dir);
  if (basename(dir) !== "library" || dirname(lab) !== realpathSync(tmpdir()) || !/^ArchivePlaybackTest-[A-F0-9-]+$/i.test(basename(lab)) ||
      args.length !== 6 || args.slice(2, 5).join(" ") !== "backup archive-audio --data-dir" ||
      realpathSync(args[5]!) !== dir || process.env.RA_SECRET_BACKEND !== "sealed-file") throw new Error("not a test");
  const input = await Bun.stdin.json();
  const key = "a".repeat(64);
  const audioKey = () => Buffer.from(key, "hex");
  const sealed = readFileSync(join(dir, "registration.enc"));
  const registration = JSON.parse(openBytes(sealed, audioKey(), "test-only").toString());
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(registration.origin)) throw new Error("not a test recording");
  delete process.env.RA_MASTER_KEY_FILE;
  process.env.RA_MASTER_KEY = createHash("sha256").update(sealed).digest("hex");
  process.env.RA_HUB_MODE = "mac";
  process.env.RA_WITHOUT_AUDIO = "1";
  function command(action: string, plan?: string) {
    const child = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
      "backup", "archive-" + action, "--data-dir", dir, ...(plan ? ["--plan", plan] : [])],
      { env: { PATH: process.env.PATH, RA_DATA_DIR: dir, RA_SECRET_BACKEND: "sealed-file",
          RA_MASTER_KEY: process.env.RA_MASTER_KEY, RA_WITHOUT_AUDIO: "1", RA_HUB_MODE: "mac", LANG: "en_US.UTF-8" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (!child.success) throw new Error("command-" + action + "-" + (child.stderr.toString().match(/backup_[a-z_]+/)?.[0] ?? child.exitCode));
    return JSON.parse(child.stdout.toString());
  }
  if (existsSync(join(dir, "defer"))) {
    writeFileSync(join(dir, "waiting"), "");
    await Bun.sleep(30_000);
    throw new Error("expected cancellation");
  }
  const file = join(dir, "history.db");
  if (!existsSync(file)) {
    openSecretStore({ dataDir: dir }).create("db-key", key);
    const db = new HubDB(file, key);
    try {
      db.db.exec(registrationSchema);
      const record = fixture({ id: registration.root, source: "mac.audio", source_ref: registration.origin, device: "mac",
        t_start: sample.start, t_end: sample.end, kind: "span", capture: { method: "asr" }, body: sample.body });
      if (!ingestLocalAudio(db, "mac", () => db.ingest([record])).accepted) throw new Error("rejected");
      registerRecording(db, "local", registration);
      db.db.prepare("INSERT OR REPLACE INTO audio_settings VALUES('retention_days','0')").run();
    } finally { db.close(); }
    const source = { audioKey, windows: false, frameDays: () => 7 };
    const initial = desktop.saveIncrementalBackup(dir, lab, false, new Date(), "include", source);
    if (!initial || initial.error) throw new Error(initial?.error ?? "backup failed");
    command("enable", command("status").plan);
    const saved = desktop.saveIncrementalBackup(dir, undefined, true, new Date(), undefined, source);
    if (!saved || saved.error || command("status").recordings !== 1) throw new Error(saved?.error ?? "archive failed");
    // Only encrypted test inputs live here. Remove them after the real
    // archive is published. Subsequent playback must read the saved blocks.
    const root = join(dir, "audio", sample.start.slice(0, 10), registration.origin);
    if (realpathSync(root) !== root) throw new Error("unsafe test folder");
    for (const name of readdirSync(root)) unlinkSync(join(root, name));
  }
  const reply = await archivePlayback(dir, input, desktop, false, undefined, audioKey);
  if (input.selection) {
    const split = reply.indexOf(10);
    if (split < 1 || split > 512) throw new Error("invalid frame");
    writeFileSync(join(dir, "packet.sha256"), createHash("sha256").update(reply.subarray(split + 1)).digest());
  }
  if (input.selection && existsSync(join(dir, "withdraw-after-read"))) {
    if (command("disable", command("status").plan).enabled !== false) throw new Error("disable failed");
    writeFileSync(join(dir, "withdrawn"), "");
  }
  try { await Bun.write(Bun.stdout, reply); } finally { reply.fill(0); }
}

if (import.meta.main) await run().catch(() => { process.exitCode = 1; });
