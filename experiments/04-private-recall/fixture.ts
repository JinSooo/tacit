import { randomID, loopback, withLocalState, type Store } from "./transport.ts";
import { type Authority, type Grant, Reader } from "./recall.ts";

export function fixture(): Authority {
  return {
    device: randomID(), account: randomID(), source: randomID(), track: "mic",
    version: randomID(), cut: 0, expires: Date.now() + 1_800_000, state: "ready", consent: true,
    playable: [{ first: 0, end: 16_000 * 90 }],
  };
}
export async function collect(reader: Reader, grant: Grant, timeout?: number) {
  const spans: Buffer[] = [];
  const stats = await reader.play(grant, bytes => { spans.push(Buffer.from(bytes)); }, timeout);
  return { ...stats, output: Buffer.concat(spans) };
}

export type Fault = "normal" | "whole" | "partial200" | "wrongRange" | "wrongTotal" | "swapped" | "damaged" |
  "overflow" | "truncated" | "redirect" | "offline" | "quota" | "lost" | "denied" | "slow" | "stalled";
export type Network = { fault: Fault; mbps?: number; rtt?: number; reads: number; puts: number; transferred: number;
  versionsKnown: boolean };

// Actual HTTP with reproducible server faults. Each timed response is paced in 16 KiB
// increments at the selected application throughput. Not a WAN, TLS or device benchmark.
export async function simulate<T>(run: (store: Store, net: Network,
    objects: Map<string, Buffer>) => Promise<T>) {
  const username = randomID(), password = randomID();
  const auth = "Basic " + Buffer.from(username + ":" + password).toString("base64");
  const net: Network = { fault: "normal", reads: 0, puts: 0, transferred: 0, versionsKnown: true };
  const objects = new Map<string, Buffer>();
  const writing = new Set<string>();
  const error = (status: number) => new Response("fixture", { status });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== auth) return error(401);
      const key = new URL(request.url).pathname.slice(1);
      if (!/^[0-9a-f]{48}$/.test(key)) return error(400);
      const fault = net.fault;
      if (fault === "offline") return error(503);
      if (fault === "denied") return error(403);
      if (request.method === "PUT") {
        net.puts++;
        if (fault === "quota") return error(507);
        if (objects.has(key) || writing.has(key)) return error(409);
        writing.add(key);
        try { objects.set(key, Buffer.from(await request.arrayBuffer())); }
        finally { writing.delete(key); }
        return new Response(null, { status: 201 });
      }
      if (request.method === "DELETE") return new Response(null, { status: objects.delete(key) ? 204 : 404 });
      if (request.method !== "GET") return error(405);
      net.reads++;
      if (fault === "redirect") return new Response(null, { status: 307, headers: { location: "/redirected" } });
      if (fault === "lost" || !objects.has(key)) return error(404);
      if (fault === "slow" || net.rtt) await Bun.sleep(fault === "slow" ? 250 : net.rtt!);
      const bytes = objects.get(key)!;
      const range = request.headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/);
      const partial = !!range && fault !== "whole";
      const first = partial ? Number(range![1]) : 0, end = partial ? Number(range![2]) + 1 : bytes.length;
      let body = Buffer.from(bytes.subarray(first, end));
      const headers = new Headers({ "content-type": "application/octet-stream" });
      if (partial) {
        const actualStart = fault === "wrongRange" ? first + 1 : first;
        const total = bytes.length + (fault === "wrongTotal" ? 1 : 0);
        headers.set("content-range", "bytes " + actualStart + "-" + (end - 1) + "/" + total);
      }
      if (fault === "swapped") body = Buffer.from([...objects.values()].at(-1)!.subarray(0, body.length));
      if (fault === "damaged") body[body.length - 1] ^= 1;
      if (fault === "truncated") body = body.subarray(0, body.length - 1);
      if (fault === "overflow") body = Buffer.concat([body, Buffer.alloc(32)]);
      const status = partial && fault !== "partial200" ? 206 : 200;
      if (!net.mbps && fault !== "stalled" && fault !== "overflow" && fault !== "truncated") {
        net.transferred += body.length;
        return new Response(body, { status, headers });
      }
      let offset = 0;
      const started = performance.now();
      const mbps = net.mbps;
      const data = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const limit = Math.min(body.length, offset + 16_384);
          if (fault === "stalled") await Bun.sleep(300);
          if (mbps) {
            const ms = started + limit / (125 * mbps) - performance.now();
            if (ms > 0) await Bun.sleep(ms);
          }
          if (request.signal.aborted) { controller.close(); return; }
          controller.enqueue(body.subarray(offset, limit));
          net.transferred += limit - offset;
          offset = limit;
          if (limit === body.length) controller.close();
        },
      });
      return new Response(data, { status, headers });
    },
  });
  try {
    return await withLocalState(local => {
      const store = loopback({ provider: "webdav", endpoint: server.url.href, username, password }, local,
        async name => net.versionsKnown && !writing.has(name) && !objects.has(name));
      return run(store, net, objects);
    });
  } finally { await server.stop(true); }
}
