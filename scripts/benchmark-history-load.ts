// bun scripts/benchmark-history-load.ts [--runs 100 --rows 100000 --linked 20000]
// A fresh connection clears SQLite's per-connection caches, not the OS file cache.
import { once } from "node:events";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { HubDB } from "../hub/src/db.ts";
import { startServer } from "../hub/src/server.ts";
import { Projection } from "../hub/src/devices/projection.ts";
import { deviceKnownTerms } from "../hub/src/distill/known-terms.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { clock, seed } from "./benchmark-sync-fixture.ts";

const timeout = 3000;
type Probe = { elapsed: number; timedOut: boolean };
type Write = { started: number; ended: number };
const instant = () => performance.timeOrigin + performance.now();
function ingest(db: HubDB) {
  const note = fixture({ source: "manual.note", t_start: new Date(clock).toISOString(), body: "虚构的标签校对" });
  if (db.ingest([note]).accepted !== 1) throw new Error("Ingest failed");
}

function stats(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const p = (n: number) => +sorted[Math.ceil(n * sorted.length) - 1]!.toFixed(2);
  return { p50_ms: p(.50), p95_ms: p(.95), max_ms: p(1) };
}

async function run() {
  const { values } = parseArgs({options: { runs: { type: "string", default: "100" },
    rows: { type: "string", default: "100000" }, linked: { type: "string", default: "20000" } }});
  const runs = Number(values.runs), rows = Number(values.rows), linked = Number(values.linked);
  if (![runs, rows, linked].every(n => Number.isSafeInteger(n) && n > 0) || linked > rows || rows < 100)
    throw new Error("Expected positive integers with 100 <= rows and linked <= rows");
  const ctx = setup();
  try {
    const request = seed(ctx.db, rows, linked, true);
    const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0, env: {},
      deviceDeps: { keys: { read: () => null, write: () => { throw new Error("unexpected pairing"); } } } });
    try {
      const worker = new Worker(import.meta.path, {workerData: { url: new URL("/v1/health", server.url).href }});
      try {
        const read = (db: HubDB) => {
          const terms = db.db.transaction(() => deviceKnownTerms(db, clock)).immediate();
          const page = db.db.transaction(() => new Projection(db, clock).pull("viewer", request)).immediate();
          if (terms.length !== 2 || page.changes[0]?.kind !== "project" || page.changes[0].op !== "upsert")
            throw new Error("Incomplete sync");
          return JSON.stringify([terms, page]);
        };
        const expected = read(ctx.db);
        const pull = (db: HubDB) => {
          if (read(db) !== expected) throw new Error("Sync changed after unrelated input");
        };
        const search = (db: HubDB, q: string, expected: number) => {
          const hits = db.list(new URLSearchParams({ q, limit: "30" })).records;
          if (hits.length !== expected) throw new Error("Bad search results");
        };
        const groups = [
          { name: "first-pull", fresh: true, op: pull },
          { name: "unchanged", op: pull },
          { name: "ingest-and-pull", op: (db: HubDB) => { ingest(db); pull(db); } },
          { name: "first-search", fresh: true, op: (db: HubDB) => search(db, "织物样本", 30) },
          { name: "single-character-miss", op: (db: HubDB) => search(db, "龘", 0) },
          // Separate a preceding write from a second connection writing during a pull.
          { name: "overlapping-ingest", concurrent: true, op: pull },
        ];
        for (const group of groups) {
          const samples: number[] = [], health: Probe[] = [], opens: number[] = [], writes: number[] = [];
          let overlaps = 0;
          const writer = group.concurrent
            ? new Worker(import.meta.path, { workerData: { file: ctx.file, key: ctx.config.dbKey } }) : null;
          try {
            if (writer) await once(writer, "message");
            for (let i = 0; i < runs; i++) {
              const openAt = performance.now();
              const db = group.fresh ? new HubDB(ctx.file, ctx.config.dbKey, {fileMustExist: true}) : ctx.db;
              if (group.fresh) opens.push(performance.now() - openAt);
              try {
                worker.postMessage("start");
                await once(worker, "message");
                const probe = once(worker, "message");
                const written = writer ? once(writer, "message") : null;
                writer?.postMessage("write");
                const started = instant();
                group.op(db);
                const ended = instant();
                samples.push(ended - started);
                const [[result], response] = await Promise.all([probe, written]);
                health.push(result as Probe);
                if (response) {
                  const event = response[0] as Write;
                  writes.push(event.ended - event.started);
                  if (event.started < ended && event.ended > started) overlaps++;
                }
              } finally { if (group.fresh) db.close(); }
            }
            if (writer) {
              writer.postMessage("close");
              await once(writer, "message");
              pull(ctx.db);
            }
          } finally {
            if (writer) await writer.terminate();
          }
          console.log(JSON.stringify({ group: group.name, rows, linked, runs, operation: stats(samples),
            open: opens.length ? stats(opens) : undefined, health: stats(health.map(h => h.elapsed)),
            writer: writes.length ? { ...stats(writes), overlaps } : undefined,
            timeouts: health.filter(h => h.timedOut).length }));
        }
      } finally { await worker.terminate(); }
    } finally { await server.stop(true); }
  } finally { ctx.cleanup(); }
}

if (isMainThread) await run();
else if (workerData.file) {
  const db = new HubDB(workerData.file, workerData.key, { fileMustExist: true });
  parentPort!.on("message", action => {
    if (action === "close") {
      db.close();
      parentPort!.postMessage("closed");
      return;
    }
    const started = instant();
    ingest(db);
    parentPort!.postMessage({ started, ended: instant() });
  });
  parentPort!.postMessage("ready");
} else parentPort!.on("message", async () => {
  parentPort!.postMessage("ready");
  await Bun.sleep(1);
  const signal = AbortSignal.timeout(timeout);
  const start = performance.now();
  try {
    const r = await fetch(workerData.url, {signal});
    if (!r.ok || !(await r.json() as {ok: boolean}).ok) throw new Error("Unhealthy test server");
  } catch (e) { if (!signal.aborted) throw e; }
  const elapsed = performance.now() - start;
  parentPort!.postMessage({elapsed, timedOut: signal.aborted || elapsed >= timeout});
});
