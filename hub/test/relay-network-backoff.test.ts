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
      await f.relay.kick(true);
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
