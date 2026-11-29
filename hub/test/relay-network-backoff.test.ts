import { expect, spyOn, test } from "bun:test";
import { RelayService } from "../src/devices/relay.ts";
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
  const errorLog = spyOn(console, "error").mockImplementation(() => {});
  const logs = (location: string) => errorLog.mock.calls.map(([line]) => JSON.parse(line)).filter(log => log.location === location);
  return {
    relay, space, fetcher, errorLog, logs,
    send: (target = space) => relay.spaceRequest(target, "fixture-token", "GET", ""),
    advance(ms: number) { now += ms; },
    async cleanup() {
      await relay.stop();
      fetcher.mockRestore();
      errorLog.mockRestore();
      ctx.cleanup();
    },
  };
}

test("network retries double per space, stop at five minutes and reset on success", async () => {
  const f = fixture();
  try {
    const delays = [30, 60, 120, 240, 300, 300];
    for (const [index, seconds] of delays.entries()) {
      await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(f.fetcher).toHaveBeenCalledTimes(index + 1);
      f.advance(seconds * 1000 - 1);
      await expect(f.send()).rejects.toMatchObject({ code: "RELAY_NETWORK_PAUSED", status: 503 });
      // Forced maintenance also skips the paused space, including opening its watch.
      if (index === 0) await f.relay.kick(true);
      expect(f.fetcher).toHaveBeenCalledTimes(index + 1);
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

    expect(f.logs("relay.space").map(entry => entry.retry_s)).toEqual([30, 60, 120]);
    f.advance(119_999);
    await expect(f.send()).rejects.toMatchObject({ status: 503, code: "RELAY_NETWORK_PAUSED" });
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
    expect(f.logs("relay.recovered")).toEqual([{ location: "relay.recovered", down_s: 490, failures: 3 }]);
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
    process.env.no_proxy = "relay.example.invalid";
    delete process.env.NO_PROXY;
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    delete process.env.no_proxy;
    for (const delay of [30, 60, 120, 240]) {
      f.advance(delay * 1000);
      await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    }

    f.advance(149_999);
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toEqual([]);
    expect(f.fetcher).toHaveBeenCalledTimes(5);

    f.advance(1);
    f.fetcher.mockRejectedValueOnce(Object.assign(new Error("proxy details"), { code: "PrivateProxyValue" }));
    f.fetcher.mockResolvedValueOnce(new Response());
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toEqual([{
      location: "relay.probe", route: "env", route_changed: true,
      fresh_ok: false, fresh_code: "UNKNOWN", direct_ok: true,
    }]);
    expect(f.fetcher.mock.calls.slice(5)).toEqual([
      [f.space.url + "/v1/hello", expect.objectContaining({ method: "GET", keepalive: false, proxy: { url: proxy, respectNoProxy: false } })],
      [f.space.url + "/v1/hello", expect.objectContaining({ method: "GET", keepalive: false, proxy: false })],
    ]);
    expect(f.fetcher.mock.calls.slice(5).every(([, init]) => init?.headers === undefined)).toBe(true);
    expect(f.relay.status().usage).toMatchObject({ requests: 5, by_kind: { space: 5 } });
    await expect(f.send()).rejects.toMatchObject({ code: "RELAY_NETWORK_PAUSED" });
    expect(f.logs("relay.recovered")).toEqual([]);

    f.advance(3_599_999);
    process.env.no_proxy = "relay.example.invalid";
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    await f.relay.kick(true);
    expect(f.logs("relay.probe")).toHaveLength(1);
    f.advance(1);
    f.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await f.relay.kick(true);
    expect(f.logs("relay.probe").at(-1)).toEqual({
      location: "relay.probe", route: "direct", route_changed: true, fresh_ok: false, fresh_code: "HTTP_503",
    });
    expect(f.logs("relay.probe")).toHaveLength(2);

    f.advance(300_000);
    f.fetcher.mockResolvedValueOnce(new Response());
    expect((await f.send()).ok).toBe(true);
    f.advance(1);
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
    f.advance(600_000);
    await expect(f.send()).rejects.toMatchObject({ code: "ECONNRESET" });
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
