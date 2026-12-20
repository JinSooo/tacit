// Called by the Windows recorder test with two isolated profiles. The key stays
// in the pipes between the processes, never in an argument, log or plain file.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import { HubDB, verifyDbKey } from "../../src/db.ts";
import { openSecretStore } from "../../src/secrets/index.ts";

const source = join(process.argv[2]!, "source"), target = join(process.argv[2]!, "target");
if (process.platform !== "win32" || process.env.RA_DATA_DIR !== source || process.env.RA_SECRET_BACKEND !== "dpapi") {
  throw new Error("Expected the isolated Windows recorder test");
}
mkdirSync(target);
const key = loadConfig(process.env, openSecretStore({ dataDir: source })).dbKey;
new HubDB(join(source, "history.db"), key).close();
for (const file of ["history.db", "secrets.enc"]) copyFileSync(join(source, file), join(target, file));
const cli = join(import.meta.dir, "../../src/cli.ts");
const backup = spawnSync(process.execPath, [cli, "keys", "export"], { windowsHide: true });
if (backup.status !== 0 || !backup.stdout.length) throw new Error("Key export failed");
const imported = spawnSync(process.execPath, [cli, "keys", "import-master-key"], {
  input: backup.stdout, env: { ...process.env, RA_DATA_DIR: target }, windowsHide: true,
});
backup.stdout.fill(0);
if (imported.status !== 0) throw new Error("Key import failed");
const restored = openSecretStore({ dataDir: target }).read("db-key");
if (!restored || !verifyDbKey(join(target, "history.db"), restored)) throw new Error("Restored database did not reopen");
