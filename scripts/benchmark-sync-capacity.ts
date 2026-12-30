// bun scripts/benchmark-sync-capacity.ts [--smoke | --burst 22 | --rate 180 --rate 210]
// Default: sample fixed bursts three times, extend beyond 32 if needed, then issue 6 s
// of open-loop arrivals per rate. --burst and --rate isolate a band and its empty-page control.
// Only loopback and a synthetic encrypted database. No host, device or data path arguments.
// One encrypted request pulls one large project change from the same cursor, without the
// separate known-terms poll. This is a workload boundary, not a count of supported devices.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { DeviceClient, type ResponseEnvelope } from "../hub/src/devices/client.ts";
import { suite } from "../hub/src/devices/envelope.ts";
import { Projection, type ProjectionPage } from "../hub/src/devices/projection.ts";
import { projectionHead } from "../hub/src/devices/projection-store.ts";
import { startServer } from "../hub/src/server.ts";
import { setup } from "../hub/test/helpers.ts";
import { clock, seed } from "./benchmark-sync-fixture.ts";

const timeout = 3000, maxBurst = 384;
const now = () => performance.timeOrigin + performance.now();
const round = (n: number) => +n.toFixed(2);
function stats(samples: number[]) {
  const values = samples.slice().sort((a, b) => a - b);
  assert(values.length > 0);
  const percentile = (fraction: number) => round(values[Math.ceil(fraction * values.length) - 1]!);
  return { p50_ms: percentile(.50), p95_ms: percentile(.95), max_ms: percentile(1) };
}

type Work = { request: ReturnType<typeof seed>; reference: ProjectionPage };
type Target = { origin: string; token: string; smoke: boolean; burst?: number; rates: number[] };
type Span = { start: number; end: number };

async function register({ origin, token }: Target) {
  const [mac, agent] = await Promise.all([suite.kem.generateKeyPair(), suite.kem.generateKeyPair()]);
  const encode = async (key: CryptoKey) => Buffer.from(await suite.kem.serializePublicKey(key)).toString("base64url");
  const response = await fetch(origin + "/v1/settings/devices/local-bootstrap", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ mac_pk: await encode(mac.publicKey), agent_pk: await encode(agent.publicKey) }),
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const data = await response.json() as { hub_pk: string; mac_device_id: string };
  const client = new DeviceClient(await suite.kem.deserializePublicKey(Buffer.from(data.hub_pk, "base64url")), mac, origin);
  client.device = data.mac_device_id;
  return client;
}

async function probe(origin: string) {
  const start = now();
  const signal = AbortSignal.timeout(timeout);
  try {
    const r = await fetch(origin + "/v1/health", { signal, keepalive: false, redirect: "error" });
    assert(r.ok && (await r.json() as { ok: boolean }).ok);
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  const elapsed = now() - start;
  return { start, elapsed, timedOut: signal.aborted || elapsed >= timeout };
}

// Preconnect a distinct socket per pull. No pool limits or connection setup in the burst.
// Wait for each response even after 3 s, to distinguish delayed correct results from lost work.
async function prepare(client: DeviceClient, { request, reference }: Work, sockets: Socket[]) {
  const nonce = randomBytes(16).toString("base64url");
  const envelope = await client.envelope({ op: "projection.pull", ts: new Date(clock).toISOString(), nonce, body: request });
  const body = JSON.stringify(envelope);
  const url = new URL(client.origin);
  const wire = [
    "POST /v1/device HTTP/1.1", "Host: " + url.host, "Content-Type: application/json",
    "Connection: close", "Content-Length: " + Buffer.byteLength(body), "", body,
  ].join("\r\n");
  const socket = createConnection({ host: url.hostname, port: Number(url.port) });
  sockets.push(socket);
  await once(socket, "connect");
  socket.setNoDelay(true);
  return async (planned: number) => {
    const received: Buffer[] = [];
    socket.on("data", chunk => received.push(Buffer.from(chunk)));
    const end = once(socket, "end");
    socket.setTimeout(20000, () => socket.destroy(new Error("Response exceeded 20 s")));
    const start = now();
    assert(socket.write(wire), "Client socket buffer saturated");
    await end;
    const elapsed = now() - start;
    const response = Buffer.concat(received).toString();
    assert(response.startsWith("HTTP/1.1 200 "));
    const encrypted = JSON.parse(response.slice(response.indexOf("\r\n\r\n") + 4)) as ResponseEnvelope;
    const reply = await client.open<ProjectionPage>(encrypted, nonce);
    assert.equal(reply.status, 200);
    // Local bootstrap registers a desktop admin. The device service adds
    // the write guard to the raw projection page for that role.
    assert.deepEqual(reply.body, { ...reference, write_guard: true });
    return { elapsed, lag: start - planned };
  };
}

async function workload(target: Target) {
  const client = await register(target);
  const idle = await probe(target.origin);
  assert(!idle.timedOut);
  const parent = parentPort!;
  const baseline = once(parent, "message");
  parent.postMessage({ idle_ms: round(idle.elapsed) });
  const [{ plain, project }] = await baseline;
  async function trial(label: string, count: number, work: Work, rate = 0) {
    const sockets: Socket[] = [];
    const checks: ReturnType<typeof probe>[] = [];
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      // Prepare in small batches to avoid the kernel's listen backlog. The timed sends are simultaneous.
      const ready: Awaited<ReturnType<typeof prepare>>[] = [];
      while (ready.length < count) {
        const length = Math.min(count - ready.length, 32);
        ready.push(...await Promise.all(Array.from({ length }, () => prepare(client, work, sockets))));
      }
      assert(sockets.every(s => s.readyState === "open"));
      assert.equal(new Set(sockets.map(s => s.localPort)).size, count);
      // The server sends this signal on entry to the first synchronous projection.
      const started = once(parent, "message").then(() => {
        const sample = () => checks.push(probe(target.origin));
        sample();
        if (rate) timer = setInterval(sample, 250);
      });
      const at = now();
      const results = await Promise.all(ready.map(async (run, i) => {
        const planned = at + (rate ? i * 1000 / rate : 0);
        if (rate && i) await Bun.sleep(Math.max(0, Math.round(planned - now())));
        return run(planned);
      }));
      const duration = now() - at;
      await started;
      clearInterval(timer);
      const health = await Promise.all(checks);
      const late = results.filter(s => s.elapsed >= timeout).length;
      const timedOut = health.filter(p => p.timedOut).length;
      const metrics = {
        label, count, rate, elapsed_ms: round(duration), max_send_lag_ms: round(Math.max(...results.map(r => r.lag))),
        completed_per_s: round(count * 1000 / duration), response: stats(results.map(r => r.elapsed)), late,
        health: stats(health.map(p => p.elapsed)), checks: checks.length, timedOut,
      };
      const ack = once(parent, "message");
      parent.postMessage({ metrics, firstProbe: health[0]!.start });
      await ack;
      return metrics;
    } finally {
      clearInterval(timer);
      for (const socket of sockets) socket.destroy();
    }
  }
  await trial("control", target.burst ?? (target.smoke ? 3 : 32), plain);
  const warmup = await trial("warmup", 1, project);
  async function burst(count: number) {
    // Bound explicit requests on a slow checkout; never queue tens of seconds of synchronous work.
    assert(count * warmup.elapsed_ms < 15000, "Choose a smaller burst for this machine");
    const runs = [];
    for (let i = 0; i < (target.smoke ? 1 : 3); i++) runs.push(await trial("burst", count, project));
    return { missed: runs.some(run => run.timedOut), throughput: Math.min(...runs.map(run => run.completed_per_s)) };
  }
  if (target.rates.length) {
    for (const rate of target.rates) {
      assert(rate * 6 * warmup.elapsed_ms < 20000, "Choose a smaller rate for this machine");
      await trial("sustained", rate * 6, project, rate);
    }
  } else if (target.burst) {
    await burst(target.burst);
  } else if (target.smoke) {
    await burst(3);
    await trial("sustained", 4, project, 4);
  } else {
    let estimate = 0, missed = false;
    for (const count of [12, 18, 20, 21, 22, 23, 24, 26, 32]) {
      const result = await burst(count);
      estimate = result.throughput;
      missed ||= result.missed;
    }
    // Faster revisions may no longer time out at the old boundary. Keep the fixed bands
    // above for comparison and bracket the new boundary up to a hard client-side ceiling.
    if (!missed) {
      let low = 32, high = Math.min(maxBurst, Math.max(40, Math.ceil(estimate * timeout / 1000 * 1.1)));
      while (low < high) {
        if ((await burst(high)).missed) break;
        low = high;
        high = Math.min(maxBurst, Math.ceil(low * 1.25));
      }
      while (high - low > 1) {
        const count = Math.floor((high + low) / 2);
        if ((await burst(count)).missed) high = count;
        else low = count;
      }
    }
    // Fixed arrivals, independent of response time. Cap each phase at 900 requests.
    const rates = new Set([5, 7, 8, 10, 12]);
    if (!missed) for (const factor of [.9, 1.1, 1.65]) rates.add(Math.min(150, Math.ceil(estimate * factor)));
    for (const rate of [...rates].sort((a, b) => a - b)) {
      await trial("sustained", rate * 6, project, rate);
    }
  }
  const recovery = await probe(target.origin);
  assert(!recovery.timedOut);
  parent.postMessage({ recovery_ms: round(recovery.elapsed) });
}

async function main() {
  const { values } = parseArgs({ options: {
    smoke: { type: "boolean", default: false }, burst: { type: "string" }, rate: { type: "string", multiple: true },
  } });
  const smoke = values.smoke, burst = values.burst === undefined ? undefined : Number(values.burst);
  const rates = (values.rate ?? []).map(Number);
  if (rates.length && (smoke || burst !== undefined || rates.length > 6 ||
      rates.some(rate => !Number.isSafeInteger(rate) || rate < 1 || rate > 210)))
    throw new Error("Use --rate alone with up to six rates in [1, 210]");
  if (burst !== undefined && (!Number.isSafeInteger(burst) || burst < 1 || burst > maxBurst))
    throw new Error("Expected --burst between 1 and " + maxBurst);
  const [rows, linked] = smoke ? [1000, 200] : [100000, 20000];
  const ctx = setup();
  try {
    const body = seed(ctx.db, rows, linked, true);
    let key: string | null = null;
    const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0, env: {},
      settings: { dataDir: ctx.dir, env: {} }, deviceDeps: {
        now: () => clock, addresses: () => [], keys: { read: () => key, write: value => { key = value; } },
      } });
    const pull = Projection.prototype.pull;
    try {
      const spans: Span[] = [];
      const target: Target = { origin: server.url.origin, token: ctx.config.token, smoke, burst, rates };
      assert.equal(server.url.hostname, "127.0.0.1");
      console.log(JSON.stringify({ rows, linked, timeout_ms: timeout }));
      const client = new Worker(import.meta.path, { workerData: target });
      try {
        const [idle] = await once(client, "message");
        console.log(JSON.stringify(idle));
        // The first viewer starts a 250 ms timer that populates historical dates and today's
        // projection. Wait for its committed marker before deciding which cursor means "no changes".
        const initialTick = ctx.db.db.prepare("SELECT 1 FROM distill_state WHERE k='projection_today'");
        const deadline = now() + 5000;
        while (!initialTick.get()) {
          assert(now() < deadline, "No projection calendar refresh after local registration");
          await Bun.sleep(20);
        }
        const read = (request: typeof body): Work => ({
          request, reference: JSON.parse(JSON.stringify(new Projection(ctx.db, clock).pull("viewer", request))),
        });
        const project = read(body), plain = read({ ...body, cursor: projectionHead(ctx.db.db).seq });
        const change = project.reference.changes[0];
        assert(change?.kind === "project" && change.op === "upsert" && !project.reference.reset);
        assert(!plain.reference.changes.length && !plain.reference.reset);
        Projection.prototype.pull = function (...args) {
          const start = now();
          if (!spans.length) client.postMessage("started");
          const page = pull.apply(this, args);
          spans.push({ start, end: now() });
          return page;
        };
        let finished = false;
        client.on("message", result => {
          if (!result.metrics) {
            if (result.recovery_ms !== undefined) finished = true;
            console.log(JSON.stringify(result));
            return;
          }
          assert.equal(spans.length, result.metrics.count);
          const service = spans.map(s => s.end - s.start);
          const busy = service.reduce((a, b) => a + b, 0);
          const first = spans[0]!.start;
          console.log(JSON.stringify({ ...result.metrics, projection: stats(service),
            projection_ms: round(busy), probe_offset_ms: round(result.firstProbe - first) }));
          spans.length = 0;
          client.postMessage("next");
        });
        client.postMessage({ plain, project });
        const [exit] = await once(client, "exit");
        assert(exit === 0 && finished, "Client exited before completing the workload");
      } finally { await client.terminate(); }
    } finally {
      Projection.prototype.pull = pull;
      await server.stop(true);
    }
  } finally { ctx.cleanup(); }
}

if (isMainThread) await main();
else await workload(workerData);
