import { statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openHistoryReadOnly } from "./db.ts";
import { acquireHistoryAccess } from "./history-access.ts";
import { applyTimezone, dataDirOf } from "./hub-json.ts";
import { openSecretStore } from "./secrets/index.ts";
import { exportError } from "./export/format.ts";

export async function runUserExportCommand(command: "export" | "import", argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      out: { type: "string" }, "include-private": { type: "boolean" },
    },
  });
  if (command === "export" ? positionals.length || !values.out : positionals.length !== 1 || !positionals[0] || values.out !== undefined || values["include-private"]) {
    throw exportError(command === "export" ? "export_requires_out" : "import_requires_directory");
  }
  const dataDir = values["data-dir"] || dataDirOf();
  const file = join(dataDir, "history.db");
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw exportError("record_library_unavailable");
  const key = process.env.RA_DB_KEY ?? openSecretStore({ dataDir }).read("db-key");
  if (!key) throw exportError("record_library_key_unavailable");
  applyTimezone(process.env, dataDir);
  if (command === "import") {
    const { readUserExport } = await import("./export/read.ts");
    console.log(JSON.stringify(await readUserExport(positionals[0]!, dataDir, key)));
    return;
  }
  const { writeUserExport } = await import("./export/write.ts");
  const release = acquireHistoryAccess(dataDir);
  try {
    const db = openHistoryReadOnly(file, key);
    try { console.log(JSON.stringify(await writeUserExport(db, values.out!, !!values["include-private"]))); }
    finally { db.close(); }
  } finally { release(); }
}
