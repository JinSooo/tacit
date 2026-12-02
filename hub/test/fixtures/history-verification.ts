// Desktop process tests run this with a fresh temporary directory.
import { copyFileSync, mkdirSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { HubDB } from "../../src/db.ts";
import { exportKeysForBackend } from "../../src/keys.ts";
import { restoreDpapiRoot } from "../../src/secrets/dpapi.ts";
import { sealedFileStore } from "../../src/secrets/sealed-file.ts";
import { fixture } from "../helpers.ts";

const dir = process.argv[2]!;
const active = join(dir, "active"), offline = join(dir, "offline");
mkdirSync(active);
mkdirSync(offline);
const file = join(active, "history.db"), key = "2f".repeat(32);
const db = new HubDB(file, key);
try {
  const result = db.ingest([
    fixture({ t_start: "2026-10-03T03:00:00.000Z" }),
    fixture({ t_start: "2026-10-05T03:00:00.000Z" }),
  ]);
  if (result.accepted !== 2) throw new Error("Could not create the synthetic verification fixture");
} finally { db.close(); }
copyFileSync(file, join(offline, "history.db"));
copyFileSync(file, join(offline, "truncated.db"));
truncateSync(join(offline, "truncated.db"), 4097);

const root = Buffer.alloc(32, 0x34);
sealedFileStore({ dataDir: offline }, root).write("db-key", key);
if (process.platform === "win32") {
  // Simulate the old Windows installation separately. The offline copy has no DPAPI file.
  restoreDpapiRoot(active, root);
  copyFileSync(join(offline, "secrets.enc"), join(active, "secrets.enc"));
  const keyBackup = exportKeysForBackend({ ...process.env, RA_DATA_DIR: active, RA_SECRET_BACKEND: "dpapi" });
  if (keyBackup.missing.length || keyBackup.text.split("\n")[1] !== root.toString("hex")) {
    throw new Error("Could not export the synthetic Windows master key");
  }
}
root.fill(0);
