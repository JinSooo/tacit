// macOS + python3. bun scripts/benchmark-cold-search.ts [--rows 100000] [--runs 5]
// A remount discards the volume's file cache, not the SSD/controller cache or
// the host's cache of the backing image. Check the DB mapping before each boot.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { get, Agent } from "node:http";
import { HubDB, bigram } from "../hub/src/db.ts";
import { startServer } from "../hub/src/server.ts";
import { DeviceClient, decodePairing } from "../hub/src/devices/client.ts";
import type { ProjectionPage } from "../hub/src/devices/projection.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { localDateString, localDayStartAt } from "../hub/src/local-date.ts";

const key = "synthetic cold search", token = crypto.randomUUID(), agentToken = crypto.randomUUID();
const now = () => performance.now();
const ms = (value: number) => +value.toFixed(2);
const id = (i: number) => String(i).padStart(26, "0");
const ordinary = "蓝标签 orchid";
const sentence = "核对温室育苗批次和本周用水计划".repeat(100);
const cases = {
  singleHit: "苗", singleMiss: "龘", sparseHit: "核", punctuation: "！%，_?", emoji: "🌵",
  long: sentence, mixed: "温室 orchid", spaces: "    ", quotes: '"', quoted: '"orchid"',
};

function seed(file: string, rows: number) {
  const hub = new HubDB(file, key);
  try {
    const record = hub.db.prepare(`INSERT INTO records(id,schema,device,source,kind,t_start,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
      VALUES (?,1,'mac',?,'event',?,?,?,'{"method":"manual"}','normal',0,?,?)`);
    const index = hub.db.prepare("INSERT INTO records_fts(rowid,title,body) VALUES(?,?,?)");
    const sources = ["mac.screen", "mac.wechat", "mac.audio"];
    const base = "温室育苗 garden inventory. Check the water supply and verify sample numbers. ";
    const variants = [base, base + ordinary, base + sentence].map(body => ({ body, terms: bigram(body) }));
    const clock = Date.now(), store = new DistillStore(hub);
    // Keep the bulk history outside the phone's 30-day window. Give the
    // viewer a complete day with one linked segment on each of 29 past days.
    const batch = hub.db.transaction((start: number) => {
      for (let i = start; i < Math.min(rows, start + 10000); i++) {
        const recent = rows - i <= 29;
        const time = recent ? localDayStartAt(clock, i - rows) + 3600000
          : clock - 31 * 86400000 - (rows - i) * 60000;
        const at = new Date(time).toISOString();
        const source = recent ? "mac.wechat" : sources[i % 3]!;
        const title = "Garden " + i;
        const { body, terms } = variants[i === 1 ? 2 : i % 4096 === 0 || recent ? 1 : 0]!;
        const row = record.run(id(i), source, at, title, body, at, time);
        index.run(row.lastInsertRowid, title, terms);
        if (recent) store.upsertDay({ date: localDateString(time), detail: { items: [{
          id: "day-" + i, title: ordinary, description: base, t_start: at, t_end: new Date(time + 60000).toISOString(),
          active_seconds: 60, sources: [source], apps: [{ source, app: null }], devices: ["mac"],
          record_ids: [id(i)], project_id: null, evidence: [{ id: id(i), at, source, title }],
        }] } });
      }
    });
    for (let i = 0; i < rows; i += 10000) batch(i);
  } finally { hub.close(); }
}

async function pull(server: URL, runs: number) {
  const invitation = await fetch(new URL("/v1/settings/devices/pairing", server), {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ role: "view" }),
  });
  assert.equal(invitation.status, 200);
  const pairing = decodePairing((await invitation.json() as { uri: string }).uri);
  const client = await DeviceClient.fromInvite(pairing, server.origin);
  assert.equal((await client.pair(pairing, "android")).status, 200);
  // Repeat initial pulls, not incremental empty polls. Pairing and ACK are outside the timed section.
  const timings: number[] = [];
  for (let attempt = 0; attempt < runs; attempt++) {
    const start = now();
    let cursor = 0, epoch = 0, days = 0;
    for (;;) {
      const { status, body } = await client.send<ProjectionPage>("projection.pull",
        cursor ? { cursor, epoch } : { cursor, window_days: 30 });
      assert.equal(status, 200);
      assert(!body.reset && body.cursor > cursor);
      days += body.changes.filter(row => row.kind === "day" && row.op === "upsert" && JSON.stringify(row.data).includes(ordinary)).length;
      cursor = body.cursor;
      epoch = body.epoch;
      if (!body.more) break;
    }
    const elapsed = now() - start;
    assert.equal(days, 29);
    assert.equal((await client.send("projection.ack", { cursor, epoch })).status, 200);
    timings.push(ms(elapsed));
  }
  return timings;
}

type Endpoint = "records" | "agent";
type Page = { records: { id: string }[]; next_cursor?: string; days?: unknown[]; error?: string };
async function worker(dir: string, endpoint: Endpoint, rows: number, pullRuns: number) {
  const start = now();
  const db = new HubDB(join(dir, "history.db"), key, { fileMustExist: true });
  const opened = now();
  let deviceKey: string | null = null;
  const server = startServer({ db, token, agentToken, port: 0, lanPort: 0, env: {}, settings: { dataDir: dir, env: {} },
    deviceDeps: { keys: { read: () => deviceKey, write: value => { deviceKey = value; } },
      relayKeys: { read: () => null, write() { throw new Error("Unexpected relay"); }, remove() {} },
      name: "Synthetic", addresses: () => ["127.0.0.1"] } });
  const ready = now();
  const agent = new Agent({ keepAlive: true });
  let connected = 0;
  function request(path: string, q: string) {
    return new Promise<{ status: number; page: Page }>((resolve, reject) => {
      const url = new URL(path, server.url);
      url.searchParams.set("q", q);
      get(url, { agent, headers: { Authorization: "Bearer " + (path.startsWith("/v1/agent") ? agentToken : token) } }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", part => { text += part; });
        res.on("error", reject);
        res.on("end", () => {
          try { resolve({ status: res.statusCode!, page: JSON.parse(text) }); } catch (error) { reject(error); }
        });
      }).on("error", reject).on("socket", socket => {
        if (!connected) socket.once("connect", () => { connected = now(); });
      });
    });
  }
  try {
    const route = endpoint === "records" ? "/v1/records?body=1&limit=50" : "/v1/agent/search?tool=benchmark&limit=20";
    const samples: number[] = [];
    const specials: Record<string, number> = {};
    const counts: Record<string, number> = {};
    let firstEnd = 0, firstStart = 0;
    async function search(label: string, q: string) {
      const before = now();
      const { page, status } = await request(route, q);
      const end = now();
      firstStart ||= before;
      firstEnd ||= end;
      const elapsed = ms(end - before);
      const hits = page.records ?? [];
      counts[label] = hits.length;
      const blank = label === "spaces";
      const validation = blank && endpoint === "agent";
      assert.equal(status, validation ? 400 : 200, label + " " + JSON.stringify(page.error));
      if (validation) assert(page.error);
      else assert(Array.isArray(page.records));
      if (["singleMiss", "punctuation", "emoji", "quotes"].includes(label) || validation) {
        assert(!hits.length && !page.next_cursor, label);
      } else if (blank) {
        // /records is also the unfiltered listing. The UI suppresses this
        // request, while /agent/search requires a word or another filter.
        assert(hits.length === 50 && page.next_cursor);
      } else {
        const unique = label === "long" || label === "sparseHit";
        const expected = unique ? 1 : Math.min(endpoint === "records" ? 50 : 20,
          label === "singleHit" ? rows : 29 + Math.ceil((rows - 29) / 4096));
        assert.equal(hits.length, expected, label);
        assert.equal(new Set(hits.map(hit => hit.id)).size, expected, label);
        for (const hit of hits) {
          const n = Number(hit.id.replace(/^v:/, ""));
          assert(n >= 0 && n < rows);
          if (unique) assert.equal(n, 1);
          else if (label !== "singleHit") assert(n % 4096 === 0 || n >= rows - 29, label);
        }
      }
      return elapsed;
    }
    for (let n = 0; n < 10; n++) samples.push(await search("ordinary", ordinary));
    assert(connected >= firstStart && connected <= firstEnd);
    for (const [label, q] of Object.entries(cases)) specials[label] = await search(label, q);
    const metrics: Record<string, number> = { processSetup: ms(start), open: ms(opened - start), listen: ms(ready - opened),
      connect: ms(connected - firstStart), queryToJson: ms(firstEnd - connected), firstHttp: samples[0]!,
      firstTenTotal: ms(samples.reduce((a, b) => a + b)), ...specials };
    if (endpoint === "records") {
      const before = now();
      const [records, timeline] = await Promise.all([request(route, ordinary), request("/v1/timeline", ordinary)]);
      metrics.macParallel = ms(now() - before);
      assert(records.page.records.length && timeline.page.days?.length === 15);
    }
    const phone = pullRuns ? await pull(server.url, pullRuns) : undefined;
    console.log(JSON.stringify({ metrics, samples, counts, phone, firstEnd }));
  } finally {
    agent.destroy();
    await server.stop(true);
    db.close();
  }
}

// mmap without touching the pages. MINCORE_INCORE is bit 0 on Darwin.
function resident(file: string) {
  return Number(execFileSync("python3", ["-c", `
import ctypes as c, mmap, sys
with open(sys.argv[1], 'rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_COPY) as view:
    vec = (c.c_ubyte * ((len(view)+mmap.PAGESIZE-1)//mmap.PAGESIZE))()
    libc = c.CDLL(None, use_errno=True)
    if libc.mincore(c.byref(c.c_char.from_buffer(view)), c.c_size_t(len(view)), vec):
        raise OSError(c.get_errno(), "mincore")
    print(sum(v & 1 for v in vec))
`, file], { encoding: "utf8" }));
}

function benchmark(rows: number, runs: number) {
  const root = mkdtempSync(join(tmpdir(), "tacit-cold-"));
  const image = join(root, "search.sparseimage"), dir = join(root, "db"), file = join(dir, "history.db");
  const disk = (...args: string[]) => execFileSync("hdiutil", [...args, "-quiet"], { stdio: "pipe" });
  let attached = false;
  function mount() {
    if (attached) disk("detach", dir);
    attached = false;
    disk("attach", "-nobrowse", "-mountpoint", dir, image);
    attached = true;
  }
  try {
    disk("create", "-size", "8g", "-type", "SPARSE", "-fs", "HFS+", "-volname", "TacitSynthetic", image);
    mount();
    const start = now();
    seed(file, rows);
    console.log(JSON.stringify({ rows, bytes: statSync(file).size, seed_ms: ms(now() - start), warmResidentPages: resident(file) }));
    for (const endpoint of ["records", "agent"] as const) {
      const series: Record<string, number[]> = {};
      for (let run = 1; run <= runs; run++) {
        mount();
        const pages = resident(file);
        assert.equal(pages, 0, "database pages still resident");
        const raw = execFileSync(process.execPath, [import.meta.path, "--worker"], {
          input: JSON.stringify({ dir, rows, endpoint, pullRuns: endpoint === "agent" && run === runs ? runs : 0 }), encoding: "utf8",
        });
        const { metrics, samples, counts, firstEnd, phone } = JSON.parse(raw);
        metrics.processToJson = ms(firstEnd);
        console.log(JSON.stringify({ rows, endpoint, run, pages, metrics, samples, counts, phone }));
        for (const [label, value] of Object.entries<number>(metrics)) (series[label] ??= []).push(value);
        if (phone) series.androidViewerPull = phone;
        (series.firstTenHttp ??= []).push(...samples);
      }
      for (const [label, values] of Object.entries(series)) {
        values.sort((a, b) => a - b);
        const quantile = (q: number) => values[Math.ceil(values.length * q) - 1]!;
        console.log(JSON.stringify({ rows, endpoint, label, n: values.length, p50_ms: quantile(.5),
          p95_ms: quantile(.95), max_ms: quantile(1), overBudget: quantile(1) > (label === "singleMiss" ? 200 : 1000) }));
      }
    }
  } finally {
    if (attached) disk("detach", dir);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") {
  const { dir, rows, endpoint, pullRuns } = JSON.parse(await Bun.stdin.text());
  await worker(dir, endpoint, rows, pullRuns);
} else {
  assert.equal(process.platform, "darwin", "macOS disk images are required");
  const { values } = parseArgs({ options: { rows: { type: "string" }, runs: { type: "string", default: "5" } } });
  const runs = Number(values.runs);
  assert(Number.isSafeInteger(runs) && runs >= 1);
  console.log("Times in ms. DB file pages cold, backing image and hardware cache unknown. New process per endpoint/run.",
    "First ten repeat the same keyword. Special cases follow. Mac parallel and encrypted Android viewer pull use loopback, no UI.",
    "Blank /records lists unfiltered (Mac suppresses it), blank agent request is HTTP 400. P95 is nearest rank.",
    "connect includes client setup, queryToJson includes HTTP and parsing. processToJson starts at Bun time origin.");
  for (const rows of values.rows ? [Number(values.rows)] : [100000, 1000000]) {
    assert(Number.isSafeInteger(rows) && rows >= 1000);
    benchmark(rows, runs);
  }
}
