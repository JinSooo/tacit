import { startServer } from "../../../../hub/src/server.ts";
import { setup } from "../../../../hub/test/helpers.ts";

const fixture = setup();
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const lanPort = probe.port!;
await probe.stop(true);
let key: string | null = null;
const hub = startServer({
  db: fixture.db, token: fixture.config.token, port: 0, lanPort, mode: "mac", env: {},
  settings: { dataDir: fixture.dir, env: {} },
  deviceDeps: { name: "Fixture Hub", addresses: () => ["127.0.0.1"], keys: { read: () => key, write: value => { key = value; } } },
});
try {
  if (!hub.url) throw new Error("Fixture management listener did not start");
  const reply = await fetch(new URL("/v1/settings/devices/pairing", hub.url), {
    method: "POST", headers: { authorization: `Bearer ${fixture.config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ role: "admin" }),
  });
  if (!reply.ok) throw new Error(`Fixture pairing failed with ${reply.status}`);
  const { uri } = await reply.json() as { uri: string };
  console.log(JSON.stringify({ uri, origin: `http://127.0.0.1:${lanPort}` }));
  for await (const _ of Bun.stdin.stream()) { /* EOF closes this isolated Hub. */ }
} finally {
  await hub.stop(true);
  fixture.cleanup();
}
