// bun scripts/benchmark-device-sync.ts --rows 100000 --linked 12500 --runs 5
// Compare checkouts with --compare-to /path/to/old/checkout on the same encrypted, synthetic database.
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { startServer } from "../hub/src/server.ts";
import { setup } from "../hub/test/helpers.ts";
import { clock, seed } from "./benchmark-sync-fixture.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import type { HubDB } from "../hub/src/db.ts";
import type { Projection } from "../hub/src/devices/projection.ts";

type Implementation = { label: string; Projection: typeof Projection; terms: (db: HubDB, clock: number) => string[] };
async function implementation(label: string, root: string): Promise<Implementation> {
  const source = (path: string) => import(pathToFileURL(join(resolve(root), "hub/src", path)).href);
  const { Projection } = await source("devices/projection.ts");
  const terms = await source("distill/known-terms.ts");
  return { label, Projection, terms: terms.deviceKnownTerms ?? terms.knownTerms };
}

// A day containing one reference should not require a full read of the confirmed project's evidence.
function benchmarkDayReference(hub: HubDB, versions: Implementation[], runs: number) {
  const store = new DistillStore(hub);
  const note = hub.db.prepare<[], { id: string; t_start: string; source: string }>(
    "SELECT id,t_start,source FROM records ORDER BY t_start_ms DESC,id DESC LIMIT 1",
  ).get()!;
  const project = store.project("woven")!;
  store.upsertProject({ ...project, confirmed: 1 });
  store.upsertDay({ date: "2026-01-25", detail: { record_ids: [note.id], items: [{
    id: "sample", title: "Fabric sample", description: "Checked the fabric sample.",
    t_start: note.t_start, t_end: note.t_start, active_seconds: 0, sources: [note.source], apps: [],
    record_ids: [note.id], project_id: project.id, evidence: [{ id: note.id, at: note.t_start, source: note.source, title: "Sample" }],
  }] } });
  let expected: string | undefined;
  for (let run = 0; run < runs; run++) {
    for (const version of run % 2 ? [...versions].reverse() : versions) {
      const start = performance.now();
      const page = new version.Projection(hub, clock).read("timeline.query", { project_id: project.id }, 65536);
      const ms = performance.now() - start;
      const result = JSON.stringify(page);
      if (!result.includes('"project_id":"woven"') || (expected !== undefined && expected !== result)) {
        throw new Error("Timeline project reference changed");
      }
      expected = result;
      console.log(JSON.stringify({ scenario: "timeline-project-reference", version: version.label, run, ms: +ms.toFixed(2) }));
    }
  }
}

async function benchmark() {
  const { values } = parseArgs({ options: {
    rows: { type: "string", default: "100000" }, linked: { type: "string", default: "12500" },
    runs: { type: "string", default: "5" }, "compare-to": { type: "string" },
  } });
  const rows = Number(values.rows), linked = Number(values.linked), runs = Number(values.runs);
  if (![rows, linked, runs].every(n => Number.isSafeInteger(n) && n > 0) || linked > rows)
    throw new Error("Expected positive integer row counts and runs, linked <= rows");
  const versions = [await implementation("current", join(import.meta.dir, ".."))];
  if (values["compare-to"]) versions.unshift(await implementation("before", values["compare-to"]));
  const ctx = setup();
  try {
    const body = seed(ctx.db, rows, linked);
    const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0, env: {},
      deviceDeps: { keys: { read: () => null, write: () => { throw new Error("unexpected pairing"); } } } });
    try {
      const worker = new Worker(import.meta.path, { workerData: new URL("/v1/health", server.url).href });
      let expected: string | undefined;
      try {
        for (let run = 0; run <= runs + 2; run++) {
          // Also force a miss: a new project with no matching path must still search the older history.
          if (run === runs + 1) new DistillStore(ctx.db).upsertProject({
            id: "absent", name: "Unused Loom", keys: { repos: ["/sample/absent"], chats: [], hosts: [] },
          });
          const scenario = run === 0 ? "first" : run <= runs ? "unchanged" :
            run === runs + 1 ? "unmatched" : "unchanged-after-miss";
          for (const version of run % 2 ? [...versions].reverse() : versions) {
            let termsMs = 0, projectMs = 0, result = "";
            const healthMs = await new Promise<number>((resolve, reject) => {
              const failed = (error: Error) => reject(error);
              worker.once("error", failed);
              worker.once("message", () => {
                worker.once("message", (ms: number) => { worker.off("error", failed); resolve(ms); });
                try {
                  const start = performance.now();
                  const terms = ctx.db.db.transaction(() => version.terms(ctx.db, clock)).immediate();
                  const between = performance.now();
                  const page = ctx.db.db.transaction(() => new version.Projection(ctx.db, clock).pull("viewer", body)).immediate();
                  const end = performance.now();
                  if (page.changes[0]?.kind !== "project" || page.changes[0].op !== "upsert" || terms.length !== 2)
                    throw new Error("Missing project or terms");
                  termsMs = between - start;
                  projectMs = end - between;
                  result = JSON.stringify([terms, page]);
                } catch (error) { reject(error); }
              });
              worker.postMessage("measure");
            });
            expected ??= result;
            if (result !== expected) throw new Error("Sync output changed");
            const ms = (n: number) => +n.toFixed(2);
            console.log(JSON.stringify({ rows, linked, run, scenario, version: version.label, terms_ms: ms(termsMs),
              project_ms: ms(projectMs), health_ms: ms(healthMs), digest: createHash("sha256").update(result).digest("hex") }));
          }
        }
      } finally { await worker.terminate(); }
      benchmarkDayReference(ctx.db, versions, runs);
    } finally { await server.stop(true); }
  } finally { ctx.cleanup(); }
}

if (isMainThread) await benchmark();
else parentPort!.on("message", async () => {
  parentPort!.postMessage("ready");
  // Give the server thread a head start, then time an independent HTTP client while both reads run.
  await Bun.sleep(5);
  const start = performance.now();
  const response = await fetch(workerData);
  if (!response.ok || !(await response.json() as { ok: boolean }).ok) throw new Error("Unhealthy synthetic server");
  parentPort!.postMessage(performance.now() - start);
});
