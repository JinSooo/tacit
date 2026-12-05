// bun scripts/benchmark-record-search.ts --rows 1000000 --runs 5
// Use --implementation /path/to/checkout/hub/src/db.ts to compare another revision.
// Use --compare-to /path/to/checkout/hub/src/db.ts for interleaved strict timings on the same database.
// Add --measure-upgrade to time opening that synthetic database with this checkout.
// Each run creates and removes its own encrypted database of synthetic records.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type * as Implementation from "../hub/src/db.ts";
import type * as RecordSearch from "../hub/src/record-search.ts";

const { values } = parseArgs({ options: {
  rows: { type: "string", default: "100000" },
  runs: { type: "string", default: "5" },
  warmup: { type: "string", default: "1" },
  implementation: { type: "string" },
  "compare-to": { type: "string" },
  explain: { type: "boolean" },
  "measure-upgrade": { type: "boolean" },
} });
const rowCount = Number(values.rows), runs = Number(values.runs), warmup = Number(values.warmup);
if (!Number.isSafeInteger(rowCount) || rowCount < 1000 || !Number.isSafeInteger(runs) || runs < 1 ||
    !Number.isSafeInteger(warmup) || warmup < 0) {
  throw new Error("--rows must be an integer ≥ 1000, --runs ≥ 1, and --warmup ≥ 0");
}
const { HubDB, bigram, recordListCursor }: typeof Implementation = values.implementation
  ? await import(pathToFileURL(resolve(values.implementation)).href)
  : await import("../hub/src/db.ts");
const search: Partial<typeof RecordSearch> = values.implementation
  ? await import(pathToFileURL(join(dirname(resolve(values.implementation)), "record-search.ts")).href)
  : await import("../hub/src/record-search.ts");
const comparison: typeof Implementation | undefined = values["compare-to"]
  ? await import(pathToFileURL(resolve(values["compare-to"])).href) : undefined;
const dir = mkdtempSync(join(tmpdir(), "tacit-record-search-"));
const file = join(dir, "history.db");
const key = "synthetic benchmark database";
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const id = (n: number) => {
  let result = "";
  do { result = alphabet[n % 32] + result; n = Math.floor(n / 32); } while (n);
  return result.padStart(26, "0");
};
const start = Date.parse("2022-01-01T00:00:00Z");
const time = (i: number) => start + Math.floor(i / 4) * 60_000;
const sources = ["codex.session", "mac.audio", "manual.note", "mac.browser", "mac.screen",
  "windows.screen", "mac.screen", "mac.screen", "windows.screen", "mac.screen"] as const;
const body = "A synthetic entry about arranging workshop tools, checking inventory and updating fictional orders. ".repeat(11);
const bodies = Array.from({ length: 4 }, (_, i) => body + (i & 1 ? "温室育苗 garden" : "") + (i & 2 ? " 稀有蓝标签 orchid" : ""));
const tokenized = bodies.map(bigram);
let hub: InstanceType<typeof HubDB> | undefined;
try {
  const seededAt = performance.now();
  hub = new HubDB(file, key);
  const db = hub.db;
  const record = db.prepare(`INSERT INTO records(id,schema,device,source,kind,t_start,context,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
    VALUES (?,1,?,?,'event',?,?,?,?,'{"method":"manual"}',?,0,?,?)`);
  const fts = db.prepare("INSERT INTO records_fts(rowid,title,body) VALUES(?,?,?)");
  const seed = db.transaction((from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const source = sources[i % sources.length]!;
      const screen = source === "mac.screen" || source === "windows.screen";
      const screenGroup = Math.floor(i / 16) % 8192;
      const title = screen ? `Workshop window ${screenGroup}` : `Workshop record ${i}`;
      const variant = Number(i % 3 === 0) | (Number(i % 127 === 0) << 1);
      const device = source === "windows.screen" ? "windows" : "mac";
      const at = new Date(time(i)).toISOString();
      const { lastInsertRowid } = record.run(id(i), device, source, at,
        screen ? `{"app":"fictitious.workshop","window":"Window ${screenGroup}"}` : null,
        title, bodies[variant], i % 37 === 0 ? "private" : "normal", at, time(i));
      fts.run(lastInsertRowid, title, tokenized[variant]);
    }
  });
  for (let i = 0; i < rowCount; i += 10_000) seed(i, Math.min(i + 10_000, rowCount));
  const seedMs = Math.round(performance.now() - seededAt);
  hub.close();
  const reopenedAt = performance.now();
  const connection = hub = new HubDB(file, key, { fileMustExist: true });
  const reopenMs = Math.round(performance.now() - reopenedAt);

  const agent = { collapseScreenMatches: true, prioritizeContent: true };
  const visibleAgent = { ...agent, recordFilter: "r.sensitivity <> 'private'" };
  type ListOptions = Parameters<typeof connection.list>[1];
  const currentList = connection.list.bind(connection);
  const baselineList = comparison?.HubDB.prototype.list.bind(connection);
  const pairedIterations = 64;
  function measure(label: string, params: URLSearchParams, options?: ListOptions, pages = 1) {
    function list(read: typeof currentList) {
      const p = new URLSearchParams(params);
      const ids: (string | undefined)[] = [];
      for (let page = 0; page < pages; page++) {
        const result = read(p, options);
        ids.push(...result.records.map(item => item.id));
        if (!result.next_cursor) break;
        p.set("cursor", result.next_cursor);
      }
      return ids;
    }
    const times: number[] = [];
    let resultIds: (string | undefined)[] = [];
    const baselineTimes: number[] = [];
    for (let run = 0; run < runs + warmup; run++) {
      if (!baselineList) {
        const t = performance.now();
        resultIds = list(currentList);
        if (run >= warmup) times.push(performance.now() - t);
        continue;
      }
      let current = 0, baseline = 0;
      let baselineIds: (string | undefined)[] = [];
      for (let i = 0; i < pairedIterations; i++) {
        for (const useBaseline of i % 2 === 0 ? [true, false] : [false, true]) {
          const t = performance.now();
          if (useBaseline) { baselineIds = list(baselineList); baseline += performance.now() - t; }
          else { resultIds = list(currentList); current += performance.now() - t; }
        }
      }
      if (JSON.stringify(resultIds) !== JSON.stringify(baselineIds)) throw new Error(`Strict IDs changed in ${label}`);
      if (run >= warmup) { times.push(current / pairedIterations); baselineTimes.push(baseline / pairedIterations); }
    }
    times.sort((a, b) => a - b);
    const percentile = (p: number) => Number(times[Math.ceil(runs * p) - 1]!.toFixed(2));
    console.log(JSON.stringify({ label, p50_ms: percentile(0.5), p95_ms: percentile(0.95), count: resultIds.length,
      digest: createHash("sha256").update(JSON.stringify(resultIds)).digest("hex") }));
    if (baselineList) {
      baselineTimes.sort((a, b) => a - b);
      const baselineP95 = baselineTimes[Math.ceil(runs * 0.95) - 1]!, p95 = times[Math.ceil(runs * 0.95) - 1]!;
      console.log(JSON.stringify({ label, paired_iterations: pairedIterations, baseline_p95_ms: +baselineP95.toFixed(4),
        current_p95_ms: +p95.toFixed(4), p95_change_percent: +(100 * (p95 / baselineP95 - 1)).toFixed(2) }));
    }
    if (new Set(resultIds).size !== resultIds.length) throw new Error(`Duplicate record in ${label}`);
    if (values.explain) {
      const original = connection.db.prepare;
      const prepare = original.bind(connection.db) as typeof connection.db.prepare<unknown[], unknown>;
      const trace = (sql: string) => {
        const stmt = prepare(sql);
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) return stmt;
        for (const method of ["all", "get", "iterate"] as const) {
          const run = stmt[method].bind(stmt);
          Object.defineProperty(stmt, method, { value: (...args: unknown[]) => {
            const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
            console.log(JSON.stringify({ label, plan }));
            return run(...args);
          } });
        }
        return stmt;
      };
      Object.defineProperty(connection.db, "prepare", { value: trace, configurable: true, writable: true });
      try { connection.list(params, options); } finally { connection.db.prepare = original; }
    }
  }
  const deep = rowCount - Math.floor(rowCount / 4);
  const cursor = recordListCursor(time(deep), id(deep));
  const tierCursor = recordListCursor(time(deep), id(deep), 0);
  console.log(JSON.stringify({ rows: rowCount, runs, warmup, database_bytes: statSync(file).size,
    sqlite: connection.db.prepare("SELECT sqlite_version()").pluck().get(),
    seed_ms: seedMs, reopen_ms: reopenMs }));
  measure("ordinary", new URLSearchParams({ limit: "30" }));
  measure("ordinary deep", new URLSearchParams({ limit: "30", cursor }));
  measure("tiered no keyword", new URLSearchParams({ limit: "30", body: "1" }), visibleAgent);
  measure("tiered deep 5 pages", new URLSearchParams({ limit: "30", body: "1", cursor: tierCursor }), visibleAgent, 5);
  measure("screen collapse 5 pages", new URLSearchParams({ limit: "30", body: "1", source: "mac.screen" }), visibleAgent, 5);
  measure("rare FTS AND", new URLSearchParams({ limit: "30", q: "稀有蓝标签 orchid", body: "1" }), visibleAgent);
  measure("common FTS deep 5 pages", new URLSearchParams({ limit: "30", q: "温室育苗", cursor: tierCursor, body: "1" }), visibleAgent, 5);
  measure("single character deep 5 pages", new URLSearchParams({ limit: "30", q: "苗", cursor: tierCursor, body: "1" }), visibleAgent, 5);
  if (search.selectApproximateRecordMatches) {
    const approximate = search.selectApproximateRecordMatches;
    const hitRow = Math.floor((rowCount - 1) / 127) * 127;
    const partial = "稀有蓝标签 orchid absentmarker";
    const cases = [
      { label: "approximate rare postings", q: partial },
      { label: "approximate common postings", q: "温室育苗 garden inventory absentmarker" },
      { label: "approximate narrow scope", q: partial, from: new Date(time(hitRow)).toISOString(), to: new Date(time(hitRow)).toISOString() },
      { label: "approximate one Han substitution", q: "温室育苗培土" },
    ];
    // Keep these controlled typo rows out of the strict baseline and its result digests.
    const quote = "温室育苗陪土";
    const at = new Date(time(rowCount)).toISOString();
    const inserted = connection.ingest([{ id: id(rowCount), schema: 1, device: "mac", source: "manual.note", kind: "event",
      t_start: at, title: "Workshop synthetic transcript", body: quote, capture: { method: "manual" }, sensitivity: "normal" }]);
    if (inserted.accepted !== 1) throw new Error(`Unable to seed synthetic quote: ${JSON.stringify(inserted)}`);
    for (const { label, q, from, to } of cases) {
      const params = new URLSearchParams({ q, limit: "3", ...(from && to ? { from, to } : {}) });
      const times: number[] = [];
      let matches: ReturnType<typeof approximate> = [];
      for (let run = 0; run < runs + warmup; run++) {
        const t = performance.now();
        const strict = connection.list(params, visibleAgent);
        matches = approximate(connection, params, visibleAgent, strict.records.map(row => row.id!));
        if (run >= warmup) times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      const percentile = (p: number) => Number(times[Math.ceil(runs * p) - 1]!.toFixed(2));
      if (!matches.length || label.includes("substitution") && matches[0]?.matched_text !== quote) {
        throw new Error(`Missing expected hit in ${label}`);
      }
      console.log(JSON.stringify({ label, p50_ms: percentile(0.5), p95_ms: percentile(0.95), count: matches.length,
        modes: [...new Set(matches.map(match => match.match_mode))] }));
    }
  }
  if (values["measure-upgrade"]) {
    const { HubDB: CurrentHubDB } = await import("../hub/src/db.ts");
    connection.close();
    const before = statSync(file).size;
    const t = performance.now();
    hub = new CurrentHubDB(file, key, { fileMustExist: true });
    console.log(JSON.stringify({ upgrade_open_ms: Math.round(performance.now() - t), upgrade_added_bytes: statSync(file).size - before }));
  }
} finally {
  hub?.close();
  rmSync(dir, { recursive: true, force: true });
}
