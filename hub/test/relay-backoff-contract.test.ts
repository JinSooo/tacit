import { expect, test } from "bun:test";
import cases from "../../schema/fixtures/relay-backoff.json";
import { RelayService } from "../src/devices/relay.ts";
import type { Space } from "../src/devices/relay-store.ts";
import { setup } from "./helpers.ts";

for (const sample of cases) test("shared relay backoff: " + sample.name, async () => {
  const ctx = setup();
  let now = Date.parse(sample.now);
  let calls = 0;
  let status = 200;
  let retryAfter: string | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      calls++;
      return new Response(null, { status, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } });
    },
  });
  const relay = new RelayService(ctx.db, { read: () => null, write: () => {}, remove: () => {} },
    () => now, async () => null, async () => ({}));
  const space: Space = {
    space: "fixture", url: server.url.origin, state: "retiring",
    retire_at: null, last_fetch: null, used_bytes: null, discarded: 0, remote_deleted: 0,
  };
  const send = () => relay.spaceRequest(space, "fixture-token", "GET", "/boxes/fixture/messages");
  try {
    for (const [index, entry] of sample.responses.entries()) {
      ({ status, retryAfter } = entry);
      if (status === 200) expect((await send()).status).toBe(status);
      else await expect(send()).rejects.toMatchObject({ status });
      expect(calls).toBe(index + 1);
      if (entry.pauseSeconds > 0) {
        now += entry.pauseSeconds * 1000 - 1;
        await expect(send()).rejects.toMatchObject({ status: 429 });
        expect(calls).toBe(index + 1);
        now++;
      }
    }
    status = 200;
    expect((await send()).status).toBe(200);
    expect(calls).toBe(sample.responses.length + 1);
  } finally {
    await server.stop(true);
    ctx.cleanup();
  }
});

test("grant updates bypass mailbox quotas but respect their own Retry-After", async () => {
  const ctx = setup();
  let now = Date.now();
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      calls.push(new URL(req.url).pathname);
      return calls.length <= 2
        ? new Response(null, { status: 429, headers: { "Retry-After": "180" } })
        : new Response(null, { status: 204 });
    },
  });
  const relay = new RelayService(ctx.db, { read: () => null, write: () => {}, remove: () => {} },
    () => now, async () => null, async () => ({}));
  const space: Space = {
    space: "fixture", url: server.url.origin, state: "current",
    retire_at: null, last_fetch: null, used_bytes: null, discarded: 0, remote_deleted: 0,
  };
  const grant = () => relay.spaceRequest(space, "fixture-token", "PUT", "/sync/grants");
  try {
    await expect(relay.spaceRequest(space, "fixture-token", "GET", "/boxes/fixture/messages")).rejects.toMatchObject({ status: 429 });
    await expect(grant()).rejects.toMatchObject({ status: 429 });
    now += 179_999;
    await expect(grant()).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEndWith("/sync/grants");
    now++;
    expect((await grant()).status).toBe(204);
  } finally { await server.stop(true); ctx.cleanup(); }
});
