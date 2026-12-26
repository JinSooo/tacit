import { expect, spyOn, test } from "bun:test";
import { RelayService } from "../src/devices/relay.ts";
import { HubDB } from "../src/db.ts";
import type { Space } from "../src/devices/relay-store.ts";
import { setup } from "./helpers.ts";

function fixture(url = "https://relay.example.invalid") {
  const ctx = setup();
  const space: Space = {
    space: "fixture", url, state: "current",
    retire_at: null, last_fetch: null, used_bytes: null, discarded: 0, remote_deleted: 0,
  };
  ctx.db.db.prepare("INSERT INTO relay_spaces(space,url,state) VALUES (?,?,'current')").run(space.space, space.url);
  let now = Date.parse("2026-11-28T00:00:00Z");
  const relay = new RelayService(ctx.db, { read: () => "fixture-token", write: () => {}, remove: () => {} },
    () => now, async () => null, async () => ({}));
  const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(
    Object.assign(new TypeError("private URL and token"), { code: "ECONNRESET" }),
  );
  // HTTP timing cases isolate the polling fallback from asynchronous WebSocket events.
  const watch = url.startsWith("http://127.0.0.1") ? undefined :
    spyOn(relay as unknown as { openWatch(): void }, "openWatch").mockImplementation(() => {});
  const errorLog = spyOn(console, "error").mockImplementation(() => {});
  const logs = (location: string) => errorLog.mock.calls.map(([line]) => JSON.parse(line)).filter(log => log.location === location);
  return {
    relay, space, fetcher, watch, errorLog, logs, sql: ctx.db.db,
    openWriter: () => new HubDB(ctx.file, ctx.config.dbKey),
    send: (target = space) => relay.spaceRequest(target, "fixture-token", "GET", ""),
    advance(ms: number) { now += ms; },
    async cleanup() {
      await relay.stop();
      watch?.mockRestore();
      fetcher.mockRestore();
      errorLog.mockRestore();
      ctx.cleanup();
    },
  };
}

test("a busy maintenance write never drops a mailbox wake or loses pending usage", async () => {
  const f = fixture(), writer = f.openWriter();
  try {
    f.sql.pragma("busy_timeout=300");
    f.sql.prepare("INSERT INTO device_nonces(device,nonce,seen_at) VALUES ('fixture','expired',0)").run();
    const expired = f.sql.prepare("SELECT 1 FROM device_nonces WHERE nonce='expired'");
    const usage = f.sql.prepare("SELECT json_extract(v,'$.requests') AS n FROM distill_state WHERE k='relay_usage'");
    f.fetcher.mockResolvedValueOnce(new Response());
    await f.send();
    writer.db.exec("BEGIN IMMEDIATE");
    await f.relay.kick(true);
    expect(f.watch).toHaveBeenCalledTimes(1);
    expect(f.logs("relay.poll")).toEqual([]);
    expect(expired.get()).toBeTruthy();
    expect(usage.get()).toBeFalsy();
    expect(f.sql.pragma("busy_timeout", { simple: true })).toBe(300);
    writer.db.exec("ROLLBACK");
    f.advance(5000);
    await f.relay.kick();
    expect(expired.get()).toBeFalsy();
    expect(usage.get()).toEqual({ n: f.fetcher.mock.calls.length });
    expect(f.watch).toHaveBeenCalledTimes(1);
  } finally {
    if (writer.db.inTransaction) writer.db.exec("ROLLBACK");
    writer.close();
    await f.cleanup();
  }
});

test("network retries double per space, stop at five minutes and reset on success", async () => {
  const f = fixture();
  try {
    const delays = [30, 60, 120, 240, 300, 300];
    for (const [index, seconds] of delays.entries()) {
      await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(f.fetcher).toHaveBeenCalledTimes(index + 1);
      f.advance(seconds * 1000 - 1);
      // Forced maintenance also skips the paused space, including opening its watch.
      await f.relay.kick(true);
      expect(f.fetcher).toHaveBeenCalledTimes(index + 1);
      expect(f.watch).not.toHaveBeenCalled();
      f.advance(1);
    }
    expect(f.logs("relay.space")).toEqual(delays.map(seconds => ({
      location: "relay.space", code: "ECONNRESET", retry_s: seconds,
    })));
    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send()).ok).toBe(true);
    expect(f.logs("relay.recovered")).toEqual([{ location: "relay.recovered", down_s: 1050, failures: 6 }]);

    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(f.logs("relay.space").at(-1)).toMatchObject({ retry_s: 30 });
    expect(f.relay.status()).toMatchObject({ paused_until: null });
  } finally { await f.cleanup(); }
});

test("network and HTTP 429 pauses overlap without sharing their delay sequences", async () => {
  const f = fixture();
  try {
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    // A second space is unaffected.
    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send({ ...f.space, space: "other", state: "retiring" })).ok).toBe(true);
    f.advance(30_000);

    let limit!: (response: Response) => void;
    f.fetcher.mockReturnValueOnce(new Promise(resolve => { limit = resolve; }));
    const pending = f.send();
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    limit(new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
    await expect(pending).rejects.toMatchObject({ status: 429 });

    f.advance(89_999);
    await expect(f.send()).rejects.toMatchObject({ status: 429 });
    expect(f.fetcher).toHaveBeenCalledTimes(4);
    f.advance(1);

    let fail!: (error: Error) => void;
    f.fetcher.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const offline = f.send();
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(f.send()).rejects.toMatchObject({ status: 429 });
    f.advance(10_000);
    fail(new DOMException("private timeout info", "TimeoutError"));
    await expect(offline).rejects.toMatchObject({ code: "ETIMEDOUT" });

    expect(f.logs("relay.space").map(entry => entry.retry_s)).toEqual([30, 60, 30]);
    f.advance(109_999);
    await expect(f.send()).rejects.toMatchObject({ status: 429 });
    expect(f.fetcher).toHaveBeenCalledTimes(6);
    f.advance(1);

    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(f.send()).rejects.toMatchObject({ status: 503, code: "HTTP_503" });
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(f.send()).rejects.toMatchObject({ status: 404, code: "HTTP_404" });
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(f.send()).rejects.toMatchObject({ status: 429 });
    f.advance(239_999);
    await expect(f.send()).rejects.toMatchObject({ status: 429 });
    expect(f.fetcher).toHaveBeenCalledTimes(9);
    f.advance(1);

    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send()).ok).toBe(true);
    expect(f.logs("relay.recovered")).toEqual([
      { location: "relay.recovered", down_s: 30, failures: 2 },
      { location: "relay.recovered", down_s: 110, failures: 1 },
    ]);
  } finally { await f.cleanup(); }
});

test("an invitation reaches the relay during a network pause and clears the pause on response", async () => {
  const f = fixture();
  try {
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    f.advance(5_000);
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 201 }));
    const token = Buffer.alloc(32, 1).toString("base64url");
    f.fetcher.mockResolvedValueOnce(Response.json({ id: "0123456789abcdef", token }));
    f.fetcher.mockResolvedValueOnce(Response.json({ messages: [], next: null }));
    f.fetcher.mockResolvedValueOnce(Response.json({ messages: [], next: null }));

    const invite = await f.relay.run(() => f.relay.provisionInvite(Date.parse("2026-11-28T00:15:00Z")));
    await f.relay.kick();
    expect(invite).toMatchObject({ space: f.space.space, token });
    expect(f.fetcher.mock.calls.slice(1, 3)).toEqual([
      [`${f.space.url}/v1/spaces/${f.space.space}/boxes`, expect.objectContaining({ method: "POST" })],
      [`${f.space.url}/v1/spaces/${f.space.space}/tokens`, expect.objectContaining({ method: "POST" })],
    ]);
    expect(f.sql.prepare("SELECT state FROM relay_mailboxes").all()).toEqual([{ state: "invite" }]);
    expect(f.logs("relay.recovered")).toEqual([{ location: "relay.recovered", down_s: 5, failures: 1 }]);
  } finally { await f.cleanup(); }
});

test.each([404, 503])("a network retry that receives HTTP %i returns to 60-second polling", async status => {
  const f = fixture();
  try {
    await f.relay.kick();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    f.advance(29_999);
    await f.relay.kick();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    f.advance(1);

    f.fetcher.mockResolvedValueOnce(new Response(null, { status }));
    f.fetcher.mockResolvedValueOnce(new Response(null, { status }));
    await f.relay.kick();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.logs("relay.recovered")).toMatchObject([{ location: "relay.recovered", down_s: 30 }]);
    for (let elapsed = 5_000; elapsed < 60_000; elapsed += 5_000) {
      f.advance(5_000);
      await f.relay.kick();
      expect(f.fetcher).toHaveBeenCalledTimes(2);
    }
    f.advance(5_000);
    await f.relay.kick();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  } finally { await f.cleanup(); }
});

test.each([200, 429])("HTTP %i after waking from a long pause cancels the old outage probe", async status => {
  const f = fixture();
  try {
    await f.relay.kick();
    expect(f.logs("relay.space")).toEqual([{ location: "relay.space", code: "ECONNRESET", retry_s: 30 }]);
    f.advance(10 * 60_000);
    f.fetcher.mockResolvedValueOnce(Response.json({}, { status }));
    await f.relay.kick(true);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.logs("relay.recovered")).toEqual([{ location: "relay.recovered", down_s: 600, failures: 1 }]);
    expect(f.logs("relay.probe")).toEqual([]);

    if (status === 429) {
      expect(f.relay.status()).toMatchObject({ paused_until: expect.any(String) });
      f.advance(60_000);
      f.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await f.relay.kick();
      expect(f.fetcher).toHaveBeenCalledTimes(3);
      expect(f.logs("relay.probe")).toEqual([]);
    }
  } finally { await f.cleanup(); }
});

test("a watch handshake transport failure starts the same pause and its in-flight poll logs no duplicate", async () => {
  let upgrades = 0;
  const listener = Bun.listen({
    hostname: "127.0.0.1", port: 0, socket: {
      data(socket) { upgrades++; socket.terminate(); },
    },
  });
  const f = fixture(`http://127.0.0.1:${listener.port}`);
  try {
    // Keep the poll in flight while the actual WebSocket handshake fails on a separate socket.
    let rejectPoll!: (error: Error) => void;
    f.fetcher.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectPoll = reject; }));
    let recordFailure!: () => void;
    const watchFailed = new Promise<void>(resolve => { recordFailure = resolve; });
    f.errorLog.mockImplementation(() => recordFailure());
    const round = f.relay.kick(true);
    await watchFailed;
    rejectPoll(Object.assign(new TypeError("private response"), { code: "ECONNRESET" }));
    await round;
    await f.relay.kick(true);
    expect(upgrades).toBe(1);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(f.logs("relay.space")).toEqual([{ location: "relay.space", code: "ECONNRESET", retry_s: 30 }]);
    f.advance(30_000);
    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send()).ok).toBe(true);
    expect(f.logs("relay.recovered")).toEqual([{ location: "relay.recovered", down_s: 30, failures: 2 }]);
  } finally {
    await f.cleanup();
    listener.stop(true);
  }
});

test("a ten-minute outage probes fresh connections at most hourly and never changes request counts or pauses", async () => {
  const f = fixture();
  const keys = ["https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"] as const;
  const saved = keys.map(key => process.env[key]);
  const proxy = "http://private.example.invalid:8080";
  try {
    process.env.https_proxy = proxy;
    delete process.env.NO_PROXY;
    process.env.no_proxy = "relay.example.invalid";
    await f.relay.kick();
    delete process.env.no_proxy;
    for (const delay of [30, 60, 120, 240]) {
      f.advance(delay * 1000);
      await f.relay.kick();
    }
    f.advance(149_999);
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toEqual([]);
    expect(f.fetcher).toHaveBeenCalledTimes(5);

    f.advance(150_001);
    f.fetcher.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
    f.fetcher.mockRejectedValueOnce(Object.assign(new Error("proxy details"), { code: "PrivateProxyValue" }));
    f.fetcher.mockResolvedValueOnce(new Response());
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toEqual([{
      location: "relay.probe", route: "env", route_changed: true,
      fresh_ok: false, fresh_code: "UNKNOWN", direct_ok: true,
    }]);
    expect(f.fetcher.mock.calls.slice(6)).toEqual([
      [f.space.url + "/v1/hello", expect.objectContaining({ method: "GET", keepalive: false, proxy: { url: proxy, respectNoProxy: false } })],
      [f.space.url + "/v1/hello", expect.objectContaining({ method: "GET", keepalive: false, proxy: false })],
    ]);
    expect(f.fetcher.mock.calls.slice(6).every(([, init]) => init?.headers === undefined)).toBe(true);
    expect(f.relay.status().usage).toMatchObject({ requests: 6, by_kind: { poll: 6 } });
    await f.relay.kick(true);
    expect(f.fetcher).toHaveBeenCalledTimes(8);
    expect(f.logs("relay.recovered")).toEqual([]);

    f.advance(3_599_999);
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toHaveLength(1);
    f.advance(300_000);
    f.fetcher.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    f.fetcher.mockResolvedValueOnce(new Response());
    await f.relay.kick(true);
    expect(f.logs("relay.probe").at(-1)).toEqual({
      location: "relay.probe", route: "env", route_changed: false, fresh_ok: false, fresh_code: "HTTP_503", direct_ok: true,
    });
    expect(f.logs("relay.probe")).toHaveLength(2);

    f.advance(300_000);
    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send()).ok).toBe(true);
    f.advance(1);
    await f.relay.kick(true);
    f.advance(600_000);
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toHaveLength(2);
  } finally {
    for (const [index, key] of keys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
    await f.cleanup();
  }
});

test("recovery clears route changes before the next outage", async () => {
  const f = fixture();
  const keys = ["https_proxy", "no_proxy", "NO_PROXY"] as const;
  const saved = keys.map(key => process.env[key]);
  try {
    process.env.https_proxy = "http://private.example.invalid:8080";
    delete process.env.NO_PROXY;
    process.env.no_proxy = "relay.example.invalid";
    await f.relay.kick();
    delete process.env.no_proxy;
    f.advance(30_000);
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await f.relay.kick();
    expect(f.logs("relay.recovered")).toHaveLength(1);

    f.advance(60_000);
    await f.relay.kick();
    f.advance(600_000);
    await f.relay.kick();
    expect(f.logs("relay.probe")).toEqual([
      expect.objectContaining({ route: "env", route_changed: false }),
    ]);
  } finally {
    for (const [index, key] of keys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
    await f.cleanup();
  }
});

test("an open watch does not stop the retry once the network pause expires", async () => {
  const f = fixture();
  try {
    const internals = f.relay as unknown as {
      watches: Map<string, { readyState: number; close(): void }>; lastPoll: Map<string, number>; lastInventory: Map<string, number>;
    };
    await f.relay.kick(true);
    f.fetcher.mockClear();
    // The watch stays open, and polling and inventory are not due on their own.
    internals.watches.set(f.space.space, { readyState: WebSocket.OPEN, close() {} });
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    internals.lastPoll.set(f.space.space, Date.parse("2026-11-28T00:00:00Z"));
    internals.lastInventory.set(f.space.space, Date.parse("2026-11-28T00:00:00Z"));
    const calls = f.fetcher.mock.calls.length;
    f.fetcher.mockResolvedValue(new Response(null, { status: 404 }));
    f.advance(30_000);
    await f.relay.kick();
    expect(f.fetcher.mock.calls.length).toBeGreaterThan(calls);
    expect(f.logs("relay.recovered")).toMatchObject([{ location: "relay.recovered", down_s: 30 }]);
  } finally { await f.cleanup(); }
});
