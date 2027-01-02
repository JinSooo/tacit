import { expect, jest, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import { CloudStorage, cloudTarget, ledgerObject, type PendingDelete } from "../src/backup-cloud.ts";
import { networkDenied } from "./helpers.ts";

const start = Date.parse("2030-01-02T12:00:00Z");
const hash = "a".repeat(64), block = "blocks/" + hash;
const bytes = Buffer.from("test");
const target = cloudTarget({ provider: "webdav", endpoint: "https://dav.example/files/", username: "fixture", password: "demo" });
const busy = (after?: string, status = 429) => new Response(null, { status, headers: after ? { "Retry-After": after } : {} });
const stored = (value = "test") => new Response(value, { headers: { ETag: '"v1"' } });
async function fails(operation: Promise<unknown>, code: string) {
  expect(await operation.then(() => null, error => error?.code)).toBe(code);
}

// Drive real CloudStorage calls on a virtual clock. No sockets, disk, or account.
async function simulate(reply: (req: Request, elapsed: number, signal: AbortSignal) => Response | Promise<Response>,
  run: (cloud: CloudStorage) => Promise<unknown>) {
  jest.useFakeTimers({ now: start });
  const requests: Request[] = [], times: number[] = [], redirects: (RequestRedirect | undefined)[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input as Request;
    requests.push(request);
    times.push(Date.now() - start);
    redirects.push(init?.redirect);
    return reply(request, Date.now() - start, init!.signal!);
  }, { preconnect: fetch.preconnect }));
  try {
    let done = false;
    const result = run(new CloudStorage(target));
    result.then(() => done = true, () => done = true);
    for (let step = 0; step <= 300 && !done; step++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!done) jest.advanceTimersByTime(50);
    }
    expect(done).toBe(true);
    const value = await result;
    expect(redirects.every(mode => mode === "manual")).toBe(true);
    return { requests, times, value };
  } finally { mock.mockRestore(); jest.useRealTimers(); }
}

test("WebDAV retries interrupted GET bodies from byte zero and honors seconds and HTTP dates", async () => {
  let count = 0;
  const { times, value } = await simulate(() => {
    if (++count === 1) return busy("2");
    if (count === 2) return busy(new Date(start + 4_000).toUTCString(), 503);
    return stored();
  }, cloud => cloud.read(ledgerObject, 4));
  expect(value).toEqual({ bytes, tag: '"v1"', version: null });
  expect(times).toHaveLength(3);
  expect(times[1]).toBeGreaterThanOrEqual(2_000);
  expect(times[2]).toBeGreaterThanOrEqual(4_000);

  let reads = 0;
  const retry = await simulate(() => {
    if (++reads === 1) throw new TypeError("connection reset");
    if (reads === 2) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([42])); },
      pull(controller) { controller.error(new Error("interrupted")); },
    }));
    return stored();
  }, cloud => cloud.get(block, 4));
  expect(retry.value).toEqual(bytes);
  expect(reads).toBe(3);
});

test("WebDAV shares the longest cooldown, probes once and staggers queued retries", async () => {
  let calls = 0, active = 0, peak = 0;
  const { times, value } = await simulate(async () => {
    if (++calls <= 6) return busy(calls === 3 ? "2" : "1");
    peak = Math.max(peak, ++active);
    await Bun.sleep(100);
    --active;
    return stored();
  }, cloud => Promise.all(Array.from({ length: 6 }, (_, i) => cloud.get("file-" + i, 4))));
  expect(value).toEqual(Array(6).fill(bytes));
  expect(times).toHaveLength(12);
  expect(times[6]).toBeGreaterThanOrEqual(2_000);
  expect(peak).toBe(1);
  expect(new Set(times.slice(6)).size).toBe(6);
});

test("WebDAV shares overlapping waits with newly arriving work and releases healthy traffic", async () => {
  let reads = 0;
  const { times } = await simulate(async () => {
    if (++reads === 1) return busy("5");
    if (reads === 2) { await Bun.sleep(500); return busy("5"); }
    return stored();
  }, async cloud => {
    const first = cloud.get("first", 4), second = cloud.get("second", 4);
    await Bun.sleep(1_000);
    await Promise.all([first, second, cloud.get("third", 4)]);
    await Promise.all([cloud.get("fourth", 4), cloud.get("fifth", 4)]);
  });
  expect(times).toHaveLength(7);
  expect(times[2]).toBeGreaterThanOrEqual(5_500);
  expect(times[3]).toBeGreaterThan(times[2]!);
  expect(times[4]).toBeGreaterThan(times[3]!);
  expect(times[5]).toBe(times[6]);
});

test("WebDAV bounds persistent throttling across a batch and fails fast for a long Retry-After", async () => {
  const { times, value } = await simulate(() => busy(), async cloud => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => cloud.blockInfo(hash)));
    return results.map(r => r.status === "rejected" ? r.reason.code : "success");
  });
  expect(value).toEqual(Array(6).fill("backup_cloud_rate_limited"));
  expect(times.length).toBeGreaterThan(6);
  expect(times.length).toBeLessThanOrEqual(8);
  expect(times.at(-1)!).toBeLessThanOrEqual(10_000);

  let begun = false;
  const long = await simulate(() => busy("1800"), async cloud => {
    await fails(cloud.points(), "backup_cloud_rate_limited");
    await fails(cloud.put(ledgerObject, bytes, false, () => { begun = true; return () => {}; }), "backup_cloud_rate_limited");
  });
  expect(long.times).toEqual([0]);
  expect(begun).toBe(false);
});

test("WebDAV bounds total backoff across successful reads and respects long delays on uncertain writes", async () => {
  let calls = 0;
  const { times } = await simulate(() => ++calls % 2 ? busy("5") : stored(), async cloud => {
    expect(await cloud.get(block, 4)).toEqual(bytes);
    await fails(cloud.get(ledgerObject, 4), "backup_cloud_rate_limited");
  });
  expect(times).toEqual([0, 5_000, 5_000]);

  const unknown = await simulate(() => busy("1800", 503), async cloud => {
    await fails(cloud.put(ledgerObject, bytes), "backup_cloud_network");
    await fails(cloud.get(ledgerObject, 4), "backup_cloud_network");
  });
  expect(unknown.times).toEqual([0]);
});

test("WebDAV retries share the original 60-second timeout including response time and cooldown", async () => {
  const { times } = await simulate((_, elapsed, signal) => {
    if (!elapsed) {
      jest.advanceTimersByTime(58_000);
      return busy("1", 503);
    }
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  }, cloud => fails(cloud.get(block, 4), "backup_cloud_network"));
  expect(times).toEqual([0, 59_000]);
});

test("WebDAV retries MKCOL refusal and a partial 207 without consuming a partial list", async () => {
  let creates = 0, lists = 0;
  const { requests, times } = await simulate(req => {
    if (req.method === "MKCOL") return ++creates === 1 ? busy("nonsense") : new Response(null, { status: 405 });
    const entry = (status: number, name: string) => "<D:response><D:href>/points/" + name +
      "</D:href><D:status>HTTP/1.1 " + status + "</D:status></D:response>";
    const content = ++lists <= 2 ? entry(200, "partial.json") + entry(lists === 1 ? 429 : 503, "busy.json") :
      entry(200, "complete.json");
    return new Response('<D:multistatus xmlns:D="DAV:">' + content + '</D:multistatus>',
      { status: 207, headers: { "Retry-After": "1" } });
  }, cloud => cloud.prepare());
  expect(requests.map(r => r.method)).toEqual(["MKCOL", "MKCOL", "MKCOL", "MKCOL", "PROPFIND", "PROPFIND", "PROPFIND"]);
  expect(requests.slice(-3).map(r => r.headers.get("Depth"))).toEqual(["1", "1", "1"]);
  expect(times[1]).toBeGreaterThan(0);
  expect(times[5]! - times[4]!).toBeGreaterThanOrEqual(1_000);
  expect(times[6]! - times[5]!).toBeGreaterThanOrEqual(1_000);
});

test("WebDAV never retries authorization, quota, conflicts, missing objects or oversized downloads", async () => {
  for (const [status, code] of [[401, "backup_cloud_access"], [403, "backup_cloud_access"], [404, "backup_file_missing"],
    [409, "backup_file_changed"], [412, "backup_file_changed"], [413, "backup_cloud_quota"], [507, "backup_cloud_quota"],
    [200, "backup_bundle_invalid"]] as const) {
    const { times } = await simulate(() => status === 200 ? stored("excess") : busy("1", status),
      cloud => fails(cloud.get(block, 4), code));
    expect(times).toEqual([0]);
  }
});

test("WebDAV recreates only explicitly refused PUTs and verifies accepted bytes once", async () => {
  const bodies: string[] = [];
  let pending = false, reads = 0;
  const { value, requests } = await simulate(async req => {
    if (req.method === "GET") return ++reads === 1 ? busy("1") : stored();
    bodies.push(await req.text());
    return bodies.length === 1 ? busy("1") : new Response(null, { status: 201 });
  }, async cloud => {
    const tag = await cloud.put(ledgerObject, bytes, '"original"', () => {
      pending = true;
      return () => { pending = false; };
    });
    return { tag, uploaded: cloud.uploaded };
  });
  expect(bodies).toEqual(["test", "test"]);
  expect(requests.map(r => r.method)).toEqual(["PUT", "PUT", "GET", "GET"]);
  expect(requests.slice(0, 2).map(r => r.headers.get("If-Match"))).toEqual(['"original"', '"original"']);
  expect(value).toEqual({ tag: '"v1"', uploaded: 4 });
  expect(pending).toBe(false);
});

test("WebDAV keeps uncertain writes fenced, including interrupted verification", async () => {
  for (const outcome of ["reset", "408", "503", "504", "verification"] as const) {
    let pending = false;
    const { requests } = await simulate(req => {
      if (outcome === "reset") throw new TypeError("unknown outcome");
      if (outcome === "verification") return req.method === "PUT" ? new Response(null, { status: 201 }) : busy("1800");
      return busy("1", Number(outcome));
    }, cloud => fails(cloud.put(ledgerObject, bytes, false, () => {
      pending = true;
      return () => { pending = false; };
    }), outcome === "verification" ? "backup_cloud_rate_limited" : "backup_cloud_network"));
    expect(requests.filter(r => r.method === "PUT")).toHaveLength(1);
    expect(pending).toBe(true);
  }
});

test("WebDAV never replaces a weakly tagged ledger changed during cooldown, or leaves a refused write pending", async () => {
  for (const after of ["1", "1800"]) {
    let pending = false;
    const { requests } = await simulate(req => req.method === "PUT" ? busy(after) : new Response("diff"), cloud =>
      fails(cloud.put(ledgerObject, bytes, false, () => {
        pending = true;
        return () => { pending = false; };
      }, { bytes: Buffer.from("prev"), tag: null, version: null }),
      after === "1" ? "backup_file_changed" : "backup_cloud_rate_limited"));
    expect(requests.map(r => r.method)).toEqual(after === "1" ? ["PUT", "GET"] : ["PUT"]);
    expect(pending).toBe(false);
  }
});

test("WebDAV re-arms a refused ledger write only after checking identical prior bytes", async () => {
  let pending = false, writes = 0;
  const guarded: boolean[] = [];
  const { requests } = await simulate(req => {
    guarded.push(pending);
    if (req.method === "PUT") return ++writes === 1 ? busy("1") : new Response(null, { status: 204 });
    return new Response(writes === 1 ? "prev" : "test");
  }, cloud => cloud.put(ledgerObject, bytes, false, () => {
    pending = true;
    return () => { pending = false; };
  }, { bytes: Buffer.from("prev"), tag: null, version: null }));
  expect(requests.map(r => r.method)).toEqual(["PUT", "GET", "PUT", "GET"]);
  expect(guarded).toEqual([true, false, true, true]);
  expect(pending).toBe(false);
});

test("WebDAV throttling policy leaves S3 requests alone", async () => {
  const s3 = new CloudStorage(cloudTarget({ ...target, provider: "s3", endpoint: "https://storage.example",
    region: "us-east-1", bucket: "sample-library" }));
  const { requests } = await simulate(() => busy("1"), () => fails(s3.get(block, 4), "backup_cloud_network"));
  expect(requests).toHaveLength(1);
});

test("WebDAV refuses redirects and precondition failures after throttling without changing create conditions", async () => {
  for (const [status, code] of [[307, "backup_cloud_config"], [412, "backup_file_changed"]] as const) {
    let calls = 0;
    const { requests } = await simulate(() => ++calls === 1 ? busy("0") : new Response(null, {
      status, headers: { Location: "https://elsewhere.example/new" },
    }), cloud => fails(cloud.put("store.json", bytes, true), code));
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.url).toBe(target.endpoint + "tacit-backups/store.json");
      expect(req.headers.get("If-None-Match")).toBe("*");
    }
  }
});

test("WebDAV confirms cleanup again after a refused DELETE and verifies absence after acceptance", async () => {
  let checks = 0, deletes = 0, heads = 0;
  const pending = new Map<string, PendingDelete>();
  const { requests } = await simulate(req => {
    if (req.method === "HEAD") return ++heads === 1 ? busy("1") : new Response(null, { status: 404 });
    if (req.method === "DELETE") return ++deletes === 1 ? busy("1") : new Response(null, { status: 204 });
    return stored();
  }, async cloud => {
    cloud.trackDeletes(pending, () => {}, new Set());
    await cloud.removeBackupObject(block, 4, value => value.equals(bytes), async () => { ++checks; });
  });
  expect(requests.map(r => r.method)).toEqual(["GET", "DELETE", "GET", "DELETE", "HEAD", "HEAD"]);
  expect(requests.filter(r => r.method === "DELETE").map(r => r.headers.get("If-Match"))).toEqual(['"v1"', '"v1"']);
  expect(checks).toBe(2);
  expect(pending.size).toBe(0);
});

test("WebDAV rolls back only definitely refused DELETEs and never replays a lost acknowledgement", async () => {
  for (const outcome of ["reset", "503", "refused", "replaced", "verification"] as const) {
    const pending = new Map<string, PendingDelete>();
    let reads = 0;
    const { requests } = await simulate(req => {
      if (req.method === "GET") return stored(++reads > 1 ? "diff" : "test");
      if (req.method === "HEAD" || outcome === "refused") return busy("1800");
      if (outcome === "verification") return new Response(null, { status: 204 });
      if (outcome === "replaced") return busy("1");
      if (outcome === "reset") throw new TypeError("unknown outcome");
      return busy("1", 503);
    }, async cloud => {
      cloud.trackDeletes(pending, () => {}, new Set());
      const expected = outcome === "replaced" ? "backup_file_changed" :
        outcome === "refused" || outcome === "verification" ? "backup_cloud_rate_limited" : "backup_cloud_network";
      await fails(cloud.removeBackupObject(block, 4, value => value.equals(bytes)), expected);
    });
    expect(requests.filter(r => r.method === "DELETE")).toHaveLength(1);
    expect(pending.has(hash)).toBe(!["refused", "replaced"].includes(outcome));
  }
});

test.skipIf(await networkDenied())("WebDAV keeps read retry counts and write receipts intact when a pooled connection drops", async () => {
  // An HTTP mock cannot see a second wire request made by the runtime.
  const received: string[] = [];
  const server = createServer(async (request, response) => {
    let size = 0;
    for await (const chunk of request) size += chunk.length;
    received.push(request.method + " " + size);
    if (request.method === "GET" && !request.url?.endsWith("/reset")) {
      response.writeHead(200, { "Content-Length": 4, ETag: '"v1"' });
      response.end(bytes);
    } else request.socket.destroy(); // The server has consumed all bytes. No reply reaches the client.
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("loopback fixture unavailable");
    const local = cloudTarget({ ...target, endpoint: "http://127.0.0.1:" + address.port + "/dav/" });
    const writer = new CloudStorage(local);
    await (await fetch(local.endpoint + "prime")).text(); // Prime Bun's pool independently of CloudStorage.
    let pending = false;
    await fails(writer.put(ledgerObject, bytes, false, () => {
      pending = true;
      return () => { pending = false; };
    }), "backup_cloud_network");
    const cleaner = new CloudStorage(local), deletes = new Map<string, PendingDelete>();
    cleaner.trackDeletes(deletes, () => {}, new Set());
    await fails(cleaner.removeBackupObject(block, 4, value => value.equals(bytes)), "backup_cloud_network");
    expect(received).toEqual(["GET 0", "PUT 4", "GET 0", "DELETE 0"]);
    expect(pending).toBe(true);
    expect(deletes.has(hash)).toBe(true);
    const reader = new CloudStorage(local);
    await reader.get(ledgerObject, 4);
    received.length = 0;
    await fails(reader.get("reset", 4), "backup_cloud_network");
    expect(received).toEqual(["GET 0", "GET 0", "GET 0"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
