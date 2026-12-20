import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HubDB } from "../../../../../hub/src/db.ts";
import { startServer } from "../../../../../hub/src/server.ts";

const dir = process.argv[2]!;
const local = process.argv[3] === "local";
mkdirSync(dir);
const token = randomBytes(32).toString("hex");
writeFileSync(join(dir, "token"), token, { mode: 0o600 });
const master = join(dirname(dir), "master");
writeFileSync(master, randomBytes(32), { mode: 0o600 });
if (local) writeFileSync(join(dir, "windows-device.json"), JSON.stringify({ device: "win-abcdefgh" }));
const db = new HubDB(join(dir, "history.db"), randomBytes(32).toString("hex"));
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const lanPort = probe.port!;
await probe.stop(true);
const env = { RA_HUB_MODE: "mac", RA_DATA_DIR: dir, RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY_FILE: master };
let key: string | null = null;
const server = startServer({ db, token, port: 0, lanPort, env, settings: { dataDir: dir, env },
  deviceDeps: { name: "Cut fixture", addresses: () => ["127.0.0.1"], keys: { read: () => key, write: value => { key = value; } },
    relayKeys: { read: () => null, write: () => {}, remove: () => {} } },
});
try {
  const reply = await fetch(new URL("/v1/settings/devices/pairing", server.url), { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ role: "admin" }),
  });
  if (!reply.ok) throw Error(`Fixture pairing status ${reply.status}`);
  const { uri } = await reply.json() as { uri: string };
  console.log(JSON.stringify({ uri, base: server.url.origin, origin: `http://127.0.0.1:${lanPort}`, token }));
  for await (const _ of Bun.stdin.stream()) { /* wait for stdin EOF */ }
} finally {
  await server.stop(true);
  db.close();
}
