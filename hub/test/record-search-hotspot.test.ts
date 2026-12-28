import { expect, test } from "bun:test";
import { recordListCursor, type HubDB } from "../src/db.ts";
import { Projection } from "../src/devices/projection.ts";
import type { RecordListOptions } from "../src/record-search.ts";
import { setup } from "./helpers.ts";

const rows = 100_000;
const start = Date.parse("2025-06-14T00:00:00Z");
const recent = Date.parse("2025-06-15T00:00:00Z");
const agent = { collapseScreenMatches: true, prioritizeContent: true };
const visibleAgent = { ...agent, recordFilter: "r.sensitivity <> 'private' AND r.id <> '00000000000000000000000007'" };

function seed(hub: HubDB) {
  hub.db.transaction(() => {
    hub.db.prepare(`WITH RECURSIVE seq(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ?
    ), events AS (
      SELECT n, CASE n WHEN 7 THEN ?-11 WHEN ?-11 THEN 7 ELSE n END AS event FROM seq
    ), fixture AS (
      SELECT n, CASE
        WHEN event > ?-700 THEN ? + (event-(?-700))/4*1000
        ELSE ? + ((event/4)*320000/?)*1000 END AS millis,
        CASE n%16
          WHEN 0 THEN 'mac' WHEN 1 THEN 'mac-abcdefgh' WHEN 2 THEN 'mac-22222222'
          WHEN 3 THEN 'windows' WHEN 4 THEN 'win-abcdefgh' WHEN 5 THEN 'win-234567ab'
          WHEN 6 THEN 'mac-12345678' WHEN 7 THEN 'win-abcdefghz' WHEN 8 THEN 'android'
          ELSE 'mac-zzzzzzzz' END AS device,
        CASE WHEN n%5=0 THEN 'manual.note' WHEN n%3=1 THEN 'windows.screen' ELSE 'mac.screen' END AS source,
        CASE WHEN n IN (5,1005,9005) OR event IN (?-11,?-14) OR (n%5<>0 AND event <= ?-2200) THEN 'commonword ' ELSE '' END ||
        CASE WHEN n IN (5,1005,9005) OR event=?-11 OR (n%19=0 AND n%5<>0 AND event <= ?-2200)
          OR (event > ?-700 AND n%3=0) OR (n%7=0 AND n%5=0) THEN 'marker ' ELSE '' END ||
        CASE WHEN n%79=12 THEN 'scatterword ' ELSE '' END ||
        CASE WHEN n IN (5,1005,9005) THEN 'orchid 鸮 ' ELSE '' END || 'inventory' AS body
      FROM events
    )
    INSERT INTO records(id,schema,device,source,kind,t_start,context,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
    SELECT printf('%026d',n),1,device,source,'event',strftime('%Y-%m-%dT%H:%M:%fZ',millis/1000.0,'unixepoch'),
      json_object('app','synthetic.workshop','window','Bay ' || ((n/32)%257)),
      'Workshop monitor',body,'{"method":"manual"}',CASE WHEN n%71=0 THEN 'private' ELSE 'normal' END,0,
      '2025-06-15T00:00:00Z',millis FROM fixture
    `).run(rows, rows, rows, rows, recent, rows, start, rows, rows, rows, rows, rows, rows, rows);
    // The only Han in the fixture is already delimited, as in bigram().
    hub.db.exec("INSERT INTO records_fts(rowid,title,body) SELECT rowid,title,body FROM records");
  })();
}

type OracleRow = { id: string; t_start_ms: number; device: string; source: string; title: string; context: string; sensitivity: string; tier: number };

function oracle(hub: HubDB, filters: Record<string, string>, options: RecordListOptions, count: number) {
  const where: string[] = [];
  const args: unknown[] = [];
  for (const word of filters.q?.split(" ") ?? []) { where.push("instr(body,?)>0"); args.push(word); }
  if (filters.source) { where.push("source=?"); args.push(filters.source); }
  if (filters.device) {
    const family = filters.device === "mac" ? "mac" : filters.device === "windows" ? "win" : null;
    where.push(family ? "(device=? OR device GLOB ?)" : "device=?");
    args.push(filters.device);
    if (family) args.push(family + "-" + "[a-z2-7]".repeat(8));
  }
  if (filters.from) { where.push("t_start_ms>=?"); args.push(Date.parse(filters.from)); }
  if (filters.to) { where.push("t_start_ms<=?"); args.push(Date.parse(filters.to)); }
  if (options.recordFilter) where.push(options.recordFilter);
  const matches = hub.db.prepare<unknown[], OracleRow>(`SELECT id,t_start_ms,device,source,title,context,sensitivity,
    source IN ('mac.screen','windows.screen') AS tier FROM records r
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY ${options.prioritizeContent ? "tier," : ""}t_start_ms DESC,id DESC`).iterate(...args);
  const seen = new Set<string>();
  const expected: OracleRow[] = [];
  for (const row of matches) {
    if (options.collapseScreenMatches && row.tier === 1) {
      const { app, window } = JSON.parse(row.context);
      const group = JSON.stringify([row.device, row.title, app, window, row.sensitivity]);
      if (seen.has(group)) continue;
      seen.add(group);
    }
    expected.push(row);
    if (expected.length === count) break;
  }
  return expected;
}

function checkPages(hub: HubDB, filters: Record<string, string>, options: RecordListOptions, pages: number, skip = 0) {
  const limit = 20;
  const expected = oracle(hub, filters, options, skip + pages * limit + 1);
  const params = new URLSearchParams({ ...filters, limit: String(limit) });
  const previous = expected[skip - 1];
  if (previous) params.set("cursor", recordListCursor(previous.t_start_ms, previous.id, options.prioritizeContent ? previous.tier : undefined));
  for (let i = 0; i < pages; i++) {
    const result = hub.list(params, options);
    const end = skip + (i + 1) * limit;
    const slice = expected.slice(end - limit, end);
    const last = slice.at(-1);
    expect(result.records.map(row => row.id)).toEqual(slice.map(row => row.id));
    const next = last && expected.length > end
      ? recordListCursor(last.t_start_ms, last.id, options.prioritizeContent ? last.tier : undefined)
      : null;
    expect(result.next_cursor).toBe(next);
    if (!next) break;
    params.set("cursor", next);
  }
}

function capturePlans(hub: HubDB, run: () => void) {
  const original = hub.db.prepare;
  const prepare = original.bind(hub.db) as typeof hub.db.prepare<unknown[], unknown>;
  const plans: { sql: string; detail: string[] }[] = [];
  hub.db.prepare = ((sql: string) => {
    const stmt = prepare(sql);
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) return stmt;
    for (const method of ["all", "get"] as const) {
      const execute = stmt[method].bind(stmt);
      Object.defineProperty(stmt, method, { value: (...args: unknown[]) => {
        const plan = original.call(hub.db, "EXPLAIN QUERY PLAN " + sql) as ReturnType<typeof hub.db.prepare<unknown[], { detail: string }>>;
        plans.push({ sql, detail: plan.all(...args).map(row => row.detail) });
        return execute(...args);
      } });
    }
    return stmt;
  }) as typeof original;
  try { run(); } finally { hub.db.prepare = original; }
  return plans;
}

test("combined device filters seek sparse sources, content tiers and sparse devices in time order", () => {
  const ctx = setup(), hub = ctx.db;
  try {
    hub.db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<8033)
      INSERT INTO records(id,schema,device,source,kind,t_start,context,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
      SELECT printf('%026d',n),1,CASE WHEN n>8000 THEN 'win-abcdefgh' WHEN n=7 THEN 'mac-zzzzzzzz' WHEN n%3=0 THEN 'mac' ELSE 'mac-abcdefgh' END,
        CASE WHEN n<=100 OR n>8000 THEN 'manual.note' ELSE 'mac.screen' END,'event','2025-02-04T12:00:00Z',
        json_object('app','synthetic','window',n%41),'Fixture','inventory','{}','normal',0,'2025-02-04T12:00:00Z',n FROM seq;
      INSERT INTO records_fts(rowid,title,body) SELECT rowid,title,body FROM records`);
    const opts = { prioritizeContent: true };
    const rare = { device: "mac", source: "manual.note" }, common = { device: "mac", q: "inventory" };
    const tiny = { device: "mac-zzzzzzzz", source: "mac.screen" };
    checkPages(hub, rare, opts, 3);
    checkPages(hub, common, opts, 3);
    checkPages(hub, tiny, opts, 1);
    const pagePlans = (filters: Record<string, string>) => capturePlans(hub, () => {
      hub.list(new URLSearchParams({ ...filters, limit: "20" }), opts);
    }).filter(p => p.sql.includes("SELECT r.rowid,r.t_start_ms,r.id,")).flatMap(p => p.detail);
    expect(pagePlans(rare).some(line => line.includes("records_source_time"))).toBe(true);
    expect(pagePlans(common).some(line => line.includes("records_content_time"))).toBe(true);
    expect(pagePlans(tiny).some(line => line.includes("records_device_time"))).toBe(true);
    // One new Mac record after it wakes up must not make its long screen history look sparse.
    hub.db.exec("UPDATE records SET device='mac',source='mac.screen' WHERE t_start_ms=8033");
    expect(pagePlans(rare).some(line => line.includes("records_source_time"))).toBe(true);
    expect(pagePlans(common).some(line => line.includes("records_content_time"))).toBe(true);
    const dated = { ...rare, from: new Date(2).toISOString(), to: new Date(8033).toISOString() };
    checkPages(hub, dated, opts, 2, 50);
    const plans = capturePlans(hub, () => hub.list(new URLSearchParams({ ...dated,
      cursor: recordListCursor(50, String(50).padStart(26, "0"), 0), limit: "10" }), opts));
    const page = plans.find(p => p.sql.includes("SELECT r.rowid,r.t_start_ms,r.id,"));
    expect(page).toBeDefined();
    expect(page!.sql).not.toMatch(/r\.t_start_ms\s*<=\s*\?/);
  } finally { ctx.cleanup(); }
});

test("ordered search pages over skewed screen history match the exact result and cursor", () => {
  const ctx = setup();
  try {
    seed(ctx.db);
    // The source picker used to read every row in the range before the first search could run.
    const projection = new Projection(ctx.db, recent);
    for (const includePrivate of [true, false]) {
      const sources = capturePlans(ctx.db, () => {
        expect(projection.recordSources("2025-05-01T00:00:00Z", "2025-07-01T00:00:00Z", includePrivate))
          .toEqual({ sources: ["mac.screen", "manual.note", "windows.screen"] });
      });
      expect(sources.some(p => p.detail.some(line => line.includes("records_source_time (source=?")))).toBe(true);
    }
    expect(ctx.db.db.prepare("SELECT count(DISTINCT context) FROM records").pluck().get()).toBe(257);
    const day = { from: "2025-06-15T00:00:00Z", to: "2025-06-15T23:59:59Z" };
    const recentTerms = ctx.db.db.prepare(`SELECT count(*) AS total,
      sum(instr(body,'commonword')>0) AS common, sum(instr(body,'marker')>0) AS marker,
      sum(instr(body,'commonword')>0 AND instr(body,'marker')>0) AS overlap
      FROM records WHERE t_start_ms>=?`).get(recent);
    expect(recentTerms).toEqual({ total: 700, common: 2, marker: 247, overlap: 1 });
    checkPages(ctx.db, { q: "commonword" }, agent, 3);
    checkPages(ctx.db, { q: "commonword", source: "mac.screen" }, agent, 3);
    checkPages(ctx.db, { q: "commonword", ...day }, visibleAgent, 2);
    checkPages(ctx.db, { q: "commonword marker", ...day }, agent, 2);
    checkPages(ctx.db, { q: "commonword marker", source: "mac.screen", device: "mac" }, visibleAgent, 3);
    checkPages(ctx.db, { q: "scatterword" }, { collapseScreenMatches: true }, 3);
    checkPages(ctx.db, { q: "鸮" }, agent, 1);
    // This vocabulary contains only one Han initial. A miss shouldn't probe
    // every possible bigram or walk 32k entries just to choose an index.
    const miss = capturePlans(ctx.db, () => {
      expect(ctx.db.list(new URLSearchParams({ q: "龘" }), visibleAgent)).toEqual({ records: [], next_cursor: null });
    });
    const probes = miss.filter(p => p.sql.includes("records_fts MATCH"));
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.length).toBeLessThan(5);
    expect(miss.some(p => p.sql.includes("SELECT 1 FROM records r INDEXED BY records_time"))).toBe(false);
    expect(miss.some(p => p.sql.includes("r.body LIKE") && !p.sql.includes(">= (?,?)"))).toBe(false);
    checkPages(ctx.db, { device: "mac" }, {}, 3);
    checkPages(ctx.db, { device: "mac" }, {}, 2, rows / 4);
    checkPages(ctx.db, { device: "windows", source: "mac.screen" }, agent, 3);
    checkPages(ctx.db, { device: "mac-12345678" }, {}, 1);

    const plans = capturePlans(ctx.db, () => {
      ctx.db.list(new URLSearchParams({ q: "commonword", limit: "20", ...day }), visibleAgent);
      ctx.db.list(new URLSearchParams({ device: "mac", limit: "20" }));
    });
    expect(plans.some(p => p.detail.some(line => line.includes("records_skeleton_time")))).toBe(true);
    expect(plans.some(p => p.sql.includes("MATCH ? AND rowid BETWEEN ? AND ?"))).toBe(true);
    expect(plans.some(p => p.sql.includes("FROM records_fts f") && !p.sql.includes("rowid BETWEEN"))).toBe(false);
    expect(plans.some(p => p.detail.some(line => line.includes("records_device_time (device=?")))).toBe(true);
    expect(plans.some(p => p.detail.some(line => line.includes("MULTI-INDEX OR")))).toBe(false);
  } finally { ctx.cleanup(); }
}, 30_000);
