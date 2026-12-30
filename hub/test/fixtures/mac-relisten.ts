// One real local hub per Swift worker test. The parent owns the lifetime via stdin.
import { stopAgentAudit } from "../../src/agent-audit.ts";
import { startServer } from "../../src/server.ts";
import { setup } from "../helpers.ts";

const token = process.env.TACIT_TEST_RUN_ID;
if (!token) throw new Error("Expected the isolated Mac relisten test");
const ctx = setup();
try {
  const server = startServer({
    db: ctx.db, token, port: 0, lanPort: 0, mode: "mac", env: {},
    settings: { dataDir: ctx.dir, env: {} },
  });
  try {
    console.log(server.port);
    for await (const _ of Bun.stdin.stream()) { /* EOF when the worker exits */ }
  } finally {
    await server.stop(true);
    stopAgentAudit(ctx.db);
  }
} finally {
  ctx.cleanup();
}
