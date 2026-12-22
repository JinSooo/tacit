import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { constants, Database, SQLiteError } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HubDB } from "../../hub/src/db.ts";
import { AgentReads } from "../../hub/src/agent.ts";
import screenCases from "../../schema/fixtures/screen-exclusions.json";
import { runPlugin } from "../../hub/src/run-plugin.ts";
import { validateRecord, type RecordV1 } from "../../packages/record/index.ts";
import { historyCopyDirectory, withHistoryCopy } from "./history-copy.ts";
import { withHistoryDatabase } from "./sqlite.ts";
import { BROWSERS, MAX_VISIT_RECEIPTS, WINDOWS_BROWSERS, cleanUrl, collectBrowserHistory, type Browser, type BrowserState } from "./main.ts";

const homes: string[] = [];
const databases: Database[] = [];
const NOW = Date.parse("2026-11-08T04:00:00Z");
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(browser: Browser, profile = "Default", home?: string, wal = process.platform === "win32") {
  home ??= mkdtempSync(join(tmpdir(), "ra-browser-test-"));
  if (!homes.includes(home)) homes.push(home);
  const file = join(home, browser.pathGlob.replace("*", profile));
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  databases.push(db);
  if (wal) db.exec("PRAGMA journal_mode=WAL;");
  switch (browser.engine) {
    case "chromium":
      db.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR);
        CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, transition INTEGER NOT NULL DEFAULT 0);`);
      break;
    case "firefox":
      db.exec(`CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR);
        CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, place_id INTEGER, visit_date INTEGER, visit_type INTEGER);`);
      break;
    case "safari":
      db.exec(`CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT NOT NULL);
        CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER NOT NULL, visit_time REAL NOT NULL, title TEXT);`);
  }
  function add(id: number, time: number, url = `https://example.org/${id}`, title: string | null = "合成页面") {
    switch (browser.engine) {
      case "chromium":
        db.run("INSERT INTO urls VALUES (?, ?, ?)", [id, url, title]);
        db.run("INSERT INTO visits VALUES (?, ?, ?, ?)", [id, id, (time - Date.UTC(1601, 0, 1)) * 1000, 7]);
        break;
      case "firefox":
        db.run("INSERT INTO moz_places VALUES (?, ?, ?)", [id, url, title]);
        db.run("INSERT INTO moz_historyvisits VALUES (?, ?, ?, ?)", [id, id, time * 1000, 2]);
        break;
      case "safari":
        db.run("INSERT INTO history_items VALUES (?, ?)", [id, url]);
        db.run("INSERT INTO history_visits VALUES (?, ?, ?, ?)", [id, id, (time - Date.UTC(2001, 0, 1)) / 1000, title]);
    }
  }
  return { home, file, db, add };
}

async function collect(home: string, browsers: readonly Browser[], state?: BrowserState, since?: Date, now = NOW + 120_000, platform: NodeJS.Platform = "darwin") {
  const records: RecordV1[] = [];
  const logs: string[] = [];
  const result = await collectBrowserHistory({
    platform, home, browsers, device: platform === "win32" ? "test-win" : "test-mac", state, since, now,
    onRecord: (record) => { expect(validateRecord(record)).toEqual({ ok: true }); records.push(record); },
    log: (message) => logs.push(message),
  });
  return { ...result, records, logs };
}

test("Mac browser activity uses the screen exclusion contract, including subdomains and app IDs", async () => {
  for (const sample of screenCases.cases) {
    const browser = BROWSERS.find(item => item.bundleId === sample.app)!;
    const f = fixture(browser);
    const file = join(f.home, "screen-exclusions.json");
    writeFileSync(file, JSON.stringify(screenCases));
    f.add(1, NOW + 2_000, sample.url);
    const records: RecordV1[] = [];
    const result = await collectBrowserHistory({ platform: "darwin", home: f.home, browsers: [browser], device: "mac",
      exclusionsFile: file, now: NOW + 60_000, onRecord: r => records.push(r) });
    expect(result.failed).toBe(false);
    expect(records.length === 0).toBe(sample.skip);
  }
});

test("new Mac exclusions prevent replaying private visits without withdrawing earlier history", async () => {
  const safari = BROWSERS.find(item => item.engine === "safari")!;
  const f = fixture(safari);
  const file = join(f.home, "screen-exclusions.json");
  const records: RecordV1[] = [];
  const options = { platform: "darwin" as const, home: f.home, browsers: [safari], device: "mac",
    exclusionsFile: file, now: NOW + 120_000, onRecord: (r: RecordV1) => records.push(r) };
  f.add(1, NOW - 5_000, "https://private.example/before", "EarlierBeacon");
  f.add(2, NOW + 1_000, "https://private.example/hiddenpath", "HiddenBeacon");
  f.add(3, NOW + 2_000, "https://public.example/outside", "PublicBeacon");
  writeFileSync(file, JSON.stringify(screenCases));
  const first = await collectBrowserHistory(options);
  expect(first.failed).toBe(false);
  expect(records.map(r => r.title)).toEqual(["EarlierBeacon", "PublicBeacon"]);
  expect(JSON.stringify([records, first.state])).not.toMatch(/HiddenBeacon|hiddenpath/);
  const hub = new HubDB(join(f.home, "test.sqlite"), "synthetic");
  try {
    expect(hub.ingest(records).accepted).toBe(2);
    const agent = new AgentReads(hub);
    const search = (q: string) => agent.read("search", new URLSearchParams({ tool: "codex", q })).body;
    expect(search("EarlierBeacon")).toMatchObject({ records: [{ title: "EarlierBeacon" }] });
    expect(search("HiddenBeacon")).toMatchObject({ records: [] });
    expect(search("hiddenpath")).toMatchObject({ records: [] });
  } finally { hub.close(); }
  records.length = 0;
  // This matches the closed interval written by the Swift client on removal.
  writeFileSync(file, JSON.stringify({ active: [], closed: [{
    digest: "cbd8cc5db682a4e9b0d2e1f01fed03e54f64762043b5b250e60573745bb646d5", since: NOW, until: NOW + 5_000,
  }] }));
  f.add(4, NOW + 5_000, "https://private.example/after", "LaterBeacon");
  expect((await collectBrowserHistory({ ...options, state: first.state, since: new Date(NOW - 10_000) })).failed).toBe(false);
  expect(records.map(r => r.title)).toContain("LaterBeacon");
  expect(JSON.stringify(records)).not.toMatch(/HiddenBeacon|hiddenpath/);
  records.length = 0;
  writeFileSync(file, "{");
  const corrupt = await collectBrowserHistory({ ...options, log: () => {} });
  expect(corrupt.failed).toBe(true);
  expect(records).toHaveLength(0);
});

test("同站连续访问跨插件轮次合并，保留各地址与最后页标题", async () => {
  const chrome = BROWSERS[0]!;
  const f = fixture(chrome);
  const legacy: BrowserState = { version: 1, profiles: { "Chrome:Default": { lastId: 1, recent: [] } } };
  f.add(1, NOW - 21_000, "https://example.org/old", "已入库的旧页");
  f.add(2, NOW - 11_000, "https://example.org/new-1", "站内第一页");
  f.add(3, NOW - 4_000, "https://example.org/new-2", "站内第二页");
  const open = await collect(f.home, [chrome], legacy, undefined, NOW);
  expect(open.records).toEqual([]);
  expect(JSON.stringify(open.state)).not.toContain("example.org");

  f.add(4, NOW + 4_000, "https://example.org/new-3", "站内最后一页");
  f.add(5, NOW + 7_000, "https://example.net/final", "另一个站点");
  const closed = await collect(f.home, [chrome], open.state, undefined, NOW + 40_000);
  expect(closed.records.map(r => r.title)).toEqual(["站内最后一页", "另一个站点"]);
  expect(closed.records[0]).toMatchObject({
    source_ref: "Chrome:Default:2", kind: "span", context: { url: "https://example.org/new-3" },
  });
  expect(closed.records[0]?.body).toBe("站内最后一页\nhttps://example.org/new-1\nhttps://example.org/new-2\nhttps://example.org/new-3");
  const replay = await collect(f.home, [chrome], closed.state, new Date(NOW - 30_000), NOW + 40_000);
  expect(replay.records.map(r => r.source_ref)).toEqual(["Chrome:Default:1", "Chrome:Default:2", "Chrome:Default:5"]);
  expect((await collect(f.home, [chrome], closed.state, undefined, NOW + 50_000)).records).toEqual([]);
  const hub = new HubDB(join(f.home, "tacit-validation.sqlite"), "synthetic");
  try {
    expect(hub.ingest([replay.records[0]!, ...closed.records])).toMatchObject({ accepted: 3, rejected: [] });
    expect(hub.ingest(replay.records)).toMatchObject({ duplicates: 3, rejected: [] });
    for (const path of ["new-1", "new-2", "new-3"]) {
      const matches = hub.list(new URLSearchParams({ q: `https://example.org/${path}` })).records;
      expect(matches.map(record => record.id)).toEqual([closed.records[0]?.id]);
    }
    expect(hub.get(replay.records[0]!.id)?.body).toBe("已入库的旧页\nhttps://example.org/old");
  } finally { hub.close(); }
});

test("同页再次访问延后站内片段关闭，随后同站页面跨轮仍合并", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const first = "https://example.org/start", last = "https://example.org/next";
  f.add(1, NOW - 35_000, first, "首访");
  f.add(2, NOW - 10_000, first, "再次访问");
  const open = await collect(f.home, [chrome], undefined, undefined, NOW);
  f.add(3, NOW + 10_000, last, "站内最后一页");

  const verify = async (state?: BrowserState) => {
    const closed = await collect(f.home, [chrome], state, undefined, NOW + 41_000);
    expect(closed.records).toHaveLength(1);
    const [record] = closed.records;
    expect(record).toMatchObject({ title: "站内最后一页", source_ref: "Chrome:Default:1", kind: "span",
      context: { url: last }, body: `站内最后一页\n${first}\n${last}` });
    expect(Date.parse(record!.t_start)).toBe(NOW - 35_000);
    expect(Date.parse(record!.t_end!)).toBe(NOW + 10_000);
  };
  await verify();
  expect(open.records).toEqual([]);
  await verify(open.state);
});

test("重导保留已入库的站内片段边界，迟到的页面仍能单独找到", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.add(1, NOW, "https://example.org/first", "已入库的第一页");
  const first = await collect(f.home, [chrome], undefined, undefined, NOW + 40_000);
  expect(first.records.map(r => r.source_ref)).toEqual(["Chrome:Default:1"]);
  f.add(2, NOW + 20_000, "https://example.org/late", "迟到的同站页面");
  const second = await collect(f.home, [chrome], first.state, undefined, NOW + 60_000);
  expect(second.records.map(r => r.source_ref)).toEqual(["Chrome:Default:2"]);

  const replay = await collect(f.home, [chrome], second.state, new Date(NOW), NOW + 60_000);
  const fields = ({ source_ref, t_start, t_end, title, body }: RecordV1) => ({ source_ref, t_start, t_end, title, body });
  expect(replay.records.map(fields)).toEqual([...first.records, ...second.records].map(fields));
});

test("迟到访问跨过待写片段的游标时，等到能完整提交再写入", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.add(1, NOW + 40_000, "https://other.example/active", "尚未结束的页面");
  f.add(2, NOW, "https://example.org/first", "迟到的第一页");
  const open = await collect(f.home, [chrome], undefined, undefined, NOW + 50_000);
  f.add(3, NOW + 20_000, "https://example.org/late", "迟到的第二页");
  const closed = await collect(f.home, [chrome], open.state, undefined, NOW + 75_000);

  expect(open.records).toEqual([]);
  expect(closed.records.map(r => r.source_ref)).toEqual(["Chrome:Default:2", "Chrome:Default:1"]);
  expect(closed.records[0]?.body).toBe("迟到的第二页\nhttps://example.org/first\nhttps://example.org/late");
  const replay = await collect(f.home, [chrome], closed.state, new Date(NOW), NOW + 80_000);
  expect(replay.records.map(r => r.source_ref)).toEqual(closed.records.map(r => r.source_ref));
});

test("重导对夹在新访问中的旧行保持原记录键，往返页面使用最后看到的标题", async () => {
  const chrome = BROWSERS[0]!;
  const f = fixture(chrome);
  const legacy: BrowserState = { version: 1, profiles: { "Chrome:Default": { lastId: 1, recent: [] } } };
  f.add(1, NOW - 20_000, "https://third.example/old", "浏览器已有的旧记录");
  f.add(2, NOW - 25_000, "https://site.example/step-one", "起始页");
  f.add(3, NOW - 15_000, "https://site.example/step-two", "中间页");
  f.add(4, NOW - 13_000, "https://site.example/step-one", "返回到的最后一页");
  const current = await collect(f.home, [chrome], legacy);
  const replay = await collect(f.home, [chrome], current.state, new Date(NOW - 31_000));
  expect(current.records.map(r => r.source_ref)).toEqual(["Chrome:Default:2"]);
  expect(replay.records.map(r => r.source_ref)).toEqual(["Chrome:Default:1", "Chrome:Default:2"]);
  expect(replay.records[1]).toMatchObject({
    title: "返回到的最后一页",
    body: "返回到的最后一页\nhttps://site.example/step-one\nhttps://site.example/step-two",
    context: { url: "https://site.example/step-one" },
  });
});

describe.each([BROWSERS[0]!, BROWSERS[3]!, BROWSERS[4]!])("$name 引擎", (browser) => {
  test("时间、默认七天、字段和显式回溯", async () => {
    const f = fixture(browser);
    f.add(1, NOW - 8 * 86400_000);
    f.add(2, NOW - 7 * 86400_000);
    f.add(3, NOW - 51_000, "https://name:password@example.org/path?token=synthetic%2f&x=1+2", "多行\n合成标题");
    f.add(4, NOW - 50_000, "https://example.net/empty", null);
    const first = await collect(f.home, [browser], undefined, undefined, NOW);
    expect(first.failed).toBe(false);
    expect(first.records.map((r) => Date.parse(r.t_start))).toEqual([NOW - 7 * 86400_000, NOW - 51_000, NOW - 50_000]);
    const record = first.records[1]!;
    const profile = browser.engine === "safari" ? "Safari" : "Default";
    expect(record.source_ref).toBe(`${browser.name}:${profile}:3`);
    expect(record.context).toEqual({
      app: browser.bundleId, url: "https://example.org/path?token=synthetic%2f&x=1+2",
      extra: { profile, ...(browser.engine === "safari" ? {} : { transition: browser.engine === "chromium" ? 7 : 2 }) },
    });
    expect(record.title).toBe("多行 合成标题");
    expect(record.body).toBe("多行 合成标题\nhttps://example.org/path?token=synthetic%2f&x=1+2");
    expect(record.kind).toBe("event");
    expect(record.source).toBe("mac.browser");
    expect(record.capture.method).toBe("db");
    expect(first.records[2]!.title).toBe("example.net");
    expect((await collect(f.home, [browser], undefined, new Date(NOW - 9 * 86400_000))).records).toHaveLength(4);
  });

  test("跳过内部页、本地地址和无效 URL，过滤项仍推进游标", async () => {
    const f = fixture(browser);
    const skip = ["chrome://settings", "about:blank", "file:///tmp/example", "data:text/plain,example",
      "chrome-extension://synthetic/page", "moz-extension://synthetic/page", "safari-web-extension://synthetic/page",
      "http://localhost:3000/path", "http://127.0.0.1/path", "http://127.2.3.4/", "http://[::1]/", "http://localhost./",
      "http://sub.localhost/", "not a URL"];
    skip.forEach((url, i) => f.add(i + 1, NOW - 1000, url));
    const result = await collect(f.home, [browser]);
    expect(result.records).toHaveLength(0);
    expect(Object.values(result.state.profiles)[0]!.lastId).toBe(skip.length);
    expect((await collect(f.home, [browser], result.state)).records).toHaveLength(0);
  });

  test("以第一次为基准去重，跨轮次保留，31 秒重新记录", async () => {
    const f = fixture(browser);
    const url = "https://example.org/repeat";
    f.add(1, NOW, url);
    f.add(2, NOW + 20_000, url);
    f.add(3, NOW + 30_000, url);
    const first = await collect(f.home, [browser]);
    expect(first.records).toHaveLength(1);
    expect(Object.values(first.state.profiles)[0]!.lastId).toBe(3);
    expect(JSON.stringify(first.state)).not.toContain(url);
    f.add(4, NOW + 25_000, url);
    const second = await collect(f.home, [browser], first.state);
    expect(second.records).toHaveLength(0);
    f.add(5, NOW + 31_000, url);
    f.add(6, NOW + 50_000, url);
    const third = await collect(f.home, [browser], second.state);
    expect(third.records.map((r) => r.source_ref?.split(":").at(-1))).toEqual(["5"]);
    expect((await collect(f.home, [browser], third.state)).records).toHaveLength(0);
    // 长时间未调用时，已有 profile 仍从主键继续，不受首次七天窗口限制。
    f.add(7, NOW - 20 * 86400_000, "https://example.org/backdated");
    expect((await collect(f.home, [browser], third.state)).records).toHaveLength(1);
    // 显式 --since（重新导入）从头扫描：已有 state 也能读到比游标旧的访问，重放结果与增量一致（hub 按 source_ref 去重），游标不倒退。
    const rescan = await collect(f.home, [browser], third.state, new Date(NOW));
    expect(rescan.records.map((r) => r.source_ref?.split(":").at(-1))).toEqual(["1", "5"]);
    expect(Object.values(rescan.state.profiles)[0]!.lastId).toBe(7);
    const all = await collect(f.home, [browser], third.state, new Date(NOW - 30 * 86400_000));
    expect(all.records.map((r) => r.source_ref?.split(":").at(-1))).toEqual(["7", "1", "5"]);
  });


});

test.each([...BROWSERS, ...WINDOWS_BROWSERS])("$name 在独立进程读取未 checkpoint 的 WAL，三个源文件逐字节不变", async (browser) => {
  const f = fixture(browser, process.platform === "win32" ? "synthetic # profile" : "synthetic #? profile");
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  f.add(1, Date.now() - 60_000);
  const files = ["", "-wal", "-shm"].map(suffix => f.file + suffix);
  const before = files.map(file => readFileSync(file));
  // SQLite connections in the same process may share a writable SHM mapping.
  // The built-in plugin runs in its own process, separate from browser writers.
  const proc = Bun.spawn([process.execPath, "--eval", `
    import { collectBrowserHistory } from ${JSON.stringify(join(import.meta.dir, "main.ts"))};
    import { denyHistoryWrites } from ${JSON.stringify(join(import.meta.dir, "mac-sandbox.ts"))};
    if (process.platform === "darwin") denyHistoryWrites();
    const result = await collectBrowserHistory({
      home: ${JSON.stringify(f.home)}, device: "wal-fixture", browsers: [${JSON.stringify(browser)}],
      onRecord: record => console.log(JSON.stringify(record)),
    });
    process.exitCode = Number(result.failed);
  `], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect([code, stderr]).toEqual([0, ""]);
  expect(JSON.parse(stdout).context.url).toBe("https://example.org/1");
  expect(files.map(file => readFileSync(file))).toEqual(before);
});

test("空闲 WAL 数据库没有旁文件时读取成功且不新建旁文件", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.db.exec("PRAGMA journal_mode=WAL;");
  f.add(1, NOW);
  f.db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  databases.splice(databases.indexOf(f.db), 1);
  f.db.close();
  expect(readdirSync(dirname(f.file))).toEqual(["History"]);
  const before = readFileSync(f.file);
  const result = await collect(f.home, [chrome], undefined, undefined, undefined, process.platform);
  expect(result.records.map(record => record.source_ref)).toEqual(["Chrome:Default:1"]);
  expect(readdirSync(dirname(f.file))).toEqual(["History"]);
  expect(readFileSync(f.file)).toEqual(before);
});

test("读取事务只看见开始时已提交的行，并发提交由下一轮读取", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  f.add(1, NOW, "https://first.example/a");
  const initial = await collect(f.home, [chrome]);
  withHistoryDatabase(f.file, db => {
    const query = db.query<{ id: number }, []>("SELECT id FROM visits ORDER BY id");
    expect(query.all()).toEqual([{ id: 1 }]);
    const writer = Bun.spawnSync([process.execPath, "--eval", `
      import { Database } from "bun:sqlite";
      const db = new Database(${JSON.stringify(f.file)});
      db.exec("BEGIN; INSERT INTO urls VALUES (2, 'https://second.example/b', 'Fictional page'); INSERT INTO visits VALUES (2, 2, ${(NOW - Date.UTC(1601, 0, 1)) * 1000}, 0); COMMIT");
      db.close();
    `]);
    expect([writer.exitCode, writer.stderr.toString()]).toEqual([0, ""]);
    expect(query.all()).toEqual([{ id: 1 }]);
  });
  const after = await collect(f.home, [chrome], initial.state);
  expect(after.records.map(record => record.source_ref)).toEqual(["Chrome:Default:2"]);
  expect(after.state.profiles["Chrome:Default"]?.lastId).toBe(2);
});

test.each(["callback", "callback with EBUSY", "schema"])("原地读取发生 %s 错误时原样上抛且不复制", (failure) => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  const original = new Error("Fictional callback failure");
  if (failure === "callback with EBUSY") Object.assign(original, { code: "EBUSY" });
  const before = snapshot(f.file);
  let copies = 0;
  let reads = 0, thrown: unknown;
  try {
    withHistoryDatabase(f.file, db => {
      reads++;
      if (failure === "schema") db.query("SELECT fictional_missing_column FROM visits").all();
      throw original;
    }, "darwin", (from, to) => {
      copies++;
      copyFileSync(from, to);
    });
  } catch (error) {
    thrown = error;
  }
  if (failure !== "schema") expect(thrown).toBe(original);
  else expect(thrown).toMatchObject({ code: "SQLITE_ERROR", message: expect.stringContaining("fictional_missing_column") });
  expect(reads).toBe(1);
  expect(copies).toBe(0);
  expect(existsSync(historyCopyDirectory())).toBe(false);
  expect(snapshot(f.file)).toEqual(before);
});

test("所有 Chromium 路径均可发现，profile 独立推进及去重", async () => {
  const first = fixture(BROWSERS[0]!);
  first.add(1, NOW, "https://example.org/shared");
  fixture(BROWSERS[0]!, "Profile 2", first.home).add(1, NOW, "https://example.org/shared");
  fixture(BROWSERS[1]!, "Default", first.home).add(1, NOW, "https://example.org/shared");
  fixture(BROWSERS[2]!, "Default", first.home).add(1, NOW, "https://example.org/shared");
  const result = await collect(first.home, BROWSERS.slice(0, 3));
  expect(result.records).toHaveLength(4);
  expect(new Set(result.records.map((r) => r.source_ref)).size).toBe(4);
  expect(Object.keys(result.state.profiles)).toHaveLength(4);
  expect((await collect(first.home, BROWSERS.slice(0, 3), result.state)).records).toHaveLength(0);
});

test.skipIf(process.platform === "win32")("SIGKILL 不留明文副本，下一轮从已保存的 ID 续读", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  f.add(1, NOW - 60_000);
  const initial = await collect(f.home, [chrome]);
  const secret = "https://fictional.example/path?raw=crash-fixture";
  f.add(2, NOW, secret);
  f.add(3, NOW + 1_000, "https://another.example/next");
  const scratch = join(f.home, "scratch");
  mkdirSync(scratch);
  const child = Bun.spawn([process.execPath, "--eval", `
    import { collectBrowserHistory, BROWSERS } from ${JSON.stringify(join(import.meta.dir, "main.ts"))};
    await collectBrowserHistory({
      home: ${JSON.stringify(f.home)}, browsers: [BROWSERS[0]], device: "crash-fixture",
      state: ${JSON.stringify(initial.state)}, now: ${NOW + 120_000},
      onRecord: () => {
        process.stdout.write("read\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      },
    });
  `], { env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }, stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let tempFiles: string[] = [];
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("read\n");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    tempFiles = readdirSync(scratch, { recursive: true }) as string[];
    await reader.cancel();
  }
  expect(child.signalCode).toBe("SIGKILL");
  expect(readFileSync(f.file + "-wal").includes(secret)).toBe(true);
  expect(tempFiles).toEqual([]);
  const resumed = await collect(f.home, [chrome], initial.state);
  expect(resumed.records.map(r => r.context?.url)).toEqual([secret, "https://another.example/next"]);
  expect(resumed.state.profiles["Chrome:Default"]?.lastId).toBe(3);
});

test.skipIf(process.platform === "win32")("SQLite 事务仍打开时被强杀，源文件字节和临时目录保持原样", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  f.add(1, NOW, "https://fixture.example/page?raw=active-read");
  const files = ["", "-wal", "-shm"].map(suffix => f.file + suffix);
  const before = files.map(file => readFileSync(file));
  const scratch = join(f.home, "scratch");
  mkdirSync(scratch);
  const proc = Bun.spawn([process.execPath, "--eval", `
    import { withHistoryDatabase } from ${JSON.stringify(join(import.meta.dir, "sqlite.ts"))};
    import { denyHistoryWrites } from ${JSON.stringify(join(import.meta.dir, "mac-sandbox.ts"))};
    if (process.platform === "darwin") denyHistoryWrites();
    withHistoryDatabase(${JSON.stringify(f.file)}, db => {
      console.log(db.inTransaction, db.query("SELECT url FROM urls").get().url);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `], { env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }, stdout: "pipe", stderr: "inherit" });
  const reader = proc.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("true https://fixture.example/page?raw=active-read\n");
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    await reader.cancel();
  }
  expect(proc.signalCode).toBe("SIGKILL");
  expect(readdirSync(scratch)).toEqual([]);
  expect(files.map(file => readFileSync(file))).toEqual(before);
});

test("Safari 缺少历史库时给出固定诊断，其他浏览器仍正常工作", async () => {
  const f = fixture(BROWSERS[0]!);
  f.add(1, NOW);
  const result = await collect(f.home, [BROWSERS[4]!, BROWSERS[0]!]);
  expect(result.records).toHaveLength(1);
  expect(result.failed).toBe(false);
  expect(result.logs).toEqual(["Safari：历史库不存在，已跳过。"]);
});

test.skipIf(process.platform !== "darwin")("系统沙箱拒绝 Safari，允许 Chrome 只读 WAL 并继续产出", async () => {
  const safari = BROWSERS[4]!, chrome = BROWSERS[0]!;
  const f = fixture(safari);
  const allowed = fixture(chrome, "Default", f.home);
  allowed.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  allowed.add(1, Date.now() - 60_000);
  const files = ["", "-wal", "-shm"].map(suffix => allowed.file + suffix);
  const before = files.map(file => readFileSync(file));
  const profile = `(version 1)(allow default)(deny file-write*)(deny file-read-data (literal ${JSON.stringify(realpathSync(f.file))}))`;
  const proc = Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile, process.execPath, "--eval", `
    import { collectBrowserHistory } from ${JSON.stringify(join(import.meta.dir, "main.ts"))};
    import { emitCheckpoint, emitRecord } from ${JSON.stringify(join(import.meta.dir, "../../packages/record/index.ts"))};
    const result = await collectBrowserHistory({ device: "sandbox-fixture", onRecord: emitRecord });
    if (result.failed) process.exitCode = 1;
    else emitCheckpoint(result.state);
  `], { env: { ...process.env, RA_BROWSER_HOME: f.home }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(1);
  expect(stderr).toMatch(/Safari.*EACCES/);
  expect(stdout.trim().split("\n").map(line => JSON.parse(line).record?.source_ref)).toEqual(["Chrome:Default:1"]);
  expect(files.map(file => readFileSync(file))).toEqual(before);
});

test("损坏的 Safari 库给出库错误而不是权限提示", async () => {
  const safari = BROWSERS[4]!, f = fixture(safari, "Default", undefined, false);
  writeFileSync(f.file, "fictional corrupt database");
  const result = await collect(f.home, [safari]);
  expect(result).toMatchObject({ failed: true, records: [], logs: ["Safari：历史库错误或无法输出记录，已跳过。"] });
});

test("其他浏览器损坏时保留原游标，继续处理其余浏览器", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  writeFileSync(f.file, "合成损坏数据库");
  fixture(BROWSERS[3]!, "test-profile", f.home).add(1, NOW);
  const result = await collect(f.home, [BROWSERS[0]!, BROWSERS[3]!], undefined, undefined, undefined, process.platform);
  expect(result.failed).toBe(true);
  expect(result.records).toHaveLength(1);
  expect(result.state.profiles["Chrome:Default"]).toBeUndefined();
});

test("换库后重叠访问与墓碑保持有效，恢复旧库后只接收没读过的访问", async () => {
  const chrome = BROWSERS[0]!, old = fixture(chrome, "Default", undefined, false);
  old.add(500, NOW - 60_000, "https://old.example/start");
  old.add(501, NOW - 50_000, "https://old.example/end");
  old.add(502, NOW - 45_000, "https://kept.example/page");
  databases.splice(databases.indexOf(old.db), 1);
  old.db.close();
  const first = await collect(old.home, [chrome]);
  expect(first.records.map(record => record.source_ref)).toEqual(["Chrome:Default:500", "Chrome:Default:502"]);
  const hub = new HubDB(join(old.home, "fictional-hub.sqlite"), "synthetic");
  try {
    expect(hub.ingest(first.records)).toMatchObject({ accepted: 2 });
    expect(hub.deleteMany([first.records[0]!.id])).toBe(1);
    renameSync(old.file, old.file + ".backup");

    const fresh = fixture(chrome, "Default", old.home, false);
    // A restored fragment can contain only the second page of the deleted span,
    // and the import can give that same visit a different row ID.
    fresh.add(1, NOW - 50_000, "https://old.example/end");
    fresh.add(2, NOW - 45_000, "https://kept.example/page");
    fresh.add(3, NOW - 30_000, "https://fresh.example/new");
    databases.splice(databases.indexOf(fresh.db), 1);
    fresh.db.close();
    const recovered = await collect(old.home, [chrome], first.state);
    expect(recovered.records.map(record => record.context?.url)).toEqual(["https://fresh.example/new"]);
    expect(recovered.state.profiles["Chrome:Default"]?.lastId).toBe(3);
    expect(hub.ingest(recovered.records)).toMatchObject({ accepted: 1 });
    expect((await collect(old.home, [chrome], recovered.state)).records).toEqual([]);
    const replay = await collect(old.home, [chrome], recovered.state, new Date(NOW - 120_000));
    expect(replay.records.map(record => record.source_ref)).toEqual(recovered.records.map(record => record.source_ref));
    expect(hub.ingest(replay.records)).toMatchObject({ duplicates: 1 });

    renameSync(fresh.file, fresh.file + ".newer");
    renameSync(old.file + ".backup", old.file);
    const restored = new Database(old.file);
    restored.exec(`DELETE FROM visits WHERE id = 500;
      INSERT INTO urls VALUES (503, 'https://restored.example/new', 'A fictional restored page');
      INSERT INTO visits VALUES (503, 503, ${(NOW - Date.UTC(1601, 0, 1)) * 1000}, 0);`);
    restored.close();
    const resumed = await collect(old.home, [chrome], recovered.state);
    expect(resumed.records.map(record => record.context?.url)).toEqual(["https://restored.example/new"]);
    expect(hub.ingest(resumed.records)).toMatchObject({ accepted: 1 });
    expect(hub.list(new URLSearchParams()).records.map(record => record.context?.url).sort())
      .toEqual(["https://fresh.example/new", "https://kept.example/page", "https://restored.example/new"]);
  } finally {
    hub.close();
  }
});

test("原文件清库且主键涨过旧上限时仍识别变化，新访问不会撞旧墓碑", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.add(1, NOW - 60_000, "https://prior.example/one");
  const first = await collect(f.home, [chrome]);
  const hub = new HubDB(join(f.home, "fictional-hub.sqlite"), "synthetic");
  try {
    expect(hub.ingest(first.records)).toMatchObject({ accepted: 1 });
    expect(hub.deleteMany([first.records[0]!.id])).toBe(1);
    f.db.exec("DELETE FROM visits; DELETE FROM urls");
    f.add(1, NOW, "https://fresh.example/one");
    f.add(2, NOW + 1_000, "https://elsewhere.example/two");
    const current = await collect(f.home, [chrome], first.state);
    expect(current.records.map(record => record.context?.url)).toEqual(["https://fresh.example/one", "https://elsewhere.example/two"]);
    expect(hub.ingest(current.records)).toMatchObject({ accepted: 2, duplicates: 0 });
    const retry = await collect(f.home, [chrome], first.state);
    expect(retry.records.map(record => record.source_ref)).toEqual(current.records.map(record => record.source_ref));
    expect(hub.ingest(retry.records)).toMatchObject({ accepted: 0, duplicates: 2 });
  } finally {
    hub.close();
  }
});

test("原库锚点缺行时继续采集晚到的旧访问，访问键保持不变", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const day = 86400_000;
  for (let id = 1; id <= 5; id++) f.add(id, NOW - (6 - id) * 60_000, `https://example.test/${id}`);
  const first = await collect(f.home, [chrome]);
  expect(first.records).toHaveLength(5);
  f.db.run("DELETE FROM visits WHERE id = 4");
  f.add(6, NOW - 20 * day, "https://example.test/late");
  f.add(7, NOW, "https://example.test/current");
  const next = await collect(f.home, [chrome], first.state);
  expect(next.records.map(record => [record.source_ref, record.context?.url])).toEqual([
    ["Chrome:Default:6", "https://example.test/late"],
    ["Chrome:Default:7", "https://example.test/current"],
  ]);
  expect(next.state.profiles["Chrome:Default"]?.lastId).toBe(7);
});

test("原库锚点缺行后仍读取停采期间超过七天的积压", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const day = 86400_000;
  for (let id = 1; id <= 5; id++) f.add(id, NOW - (6 - id) * 60_000, `https://example.test/${id}`);
  const first = await collect(f.home, [chrome]);
  expect(first.records).toHaveLength(5);
  f.add(6, NOW + 60_000, "https://example.test/backlog");
  f.db.run("DELETE FROM visits WHERE id = 5");
  f.add(7, NOW + 9 * day - 60_000, "https://example.test/current");
  const resumed = await collect(f.home, [chrome], first.state, undefined, NOW + 9 * day);
  expect(resumed.records.map(record => [record.source_ref, record.context?.url])).toEqual([
    ["Chrome:Default:6", "https://example.test/backlog"],
    ["Chrome:Default:7", "https://example.test/current"],
  ]);
});

test("删除原库末行后仍读取晚到访问和超过七天的积压，保留编号", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const day = 86400_000;
  for (let id = 1; id <= 5; id++) f.add(id, NOW - (6 - id) * 60_000, `https://example.test/${id}`);
  const first = await collect(f.home, [chrome]);
  const saved = first.state.profiles["Chrome:Default"]!;
  expect(saved.lastId).toBe(5);
  f.db.run("DELETE FROM visits WHERE id = 5");
  const deleted = await collect(f.home, [chrome], first.state);
  expect(deleted.records).toEqual([]);
  expect(deleted.state.profiles["Chrome:Default"]).toMatchObject({ lastId: 4, database: { fileId: saved.database!.fileId } });
  f.add(6, NOW - 20 * day, "https://example.test/late");
  f.add(7, NOW + 60_000, "https://example.test/backlog");
  f.add(8, NOW + 9 * day - 60_000, "https://example.test/current");
  const next = await collect(f.home, [chrome], deleted.state, undefined, NOW + 9 * day);
  expect(next.records.map(record => [record.source_ref, record.context?.url])).toEqual([
    ["Chrome:Default:6", "https://example.test/late"],
    ["Chrome:Default:7", "https://example.test/backlog"],
    ["Chrome:Default:8", "https://example.test/current"],
  ]);
});

test.skipIf(process.platform === "win32")("删除末行后 SQLite 复用同一 ID，新访问能入库且重导编号稳定", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const now = Date.now();
  for (let id = 1; id <= 5; id++) f.add(id, now - (7 - id) * 60_000, `https://example.test/${id}`);
  const first = await collect(f.home, [chrome], undefined, undefined, now);
  expect(first.records.map(record => record.source_ref)).toEqual([1, 2, 3, 4, 5].map(id => `Chrome:Default:${id}`));
  const hub = new HubDB(join(f.home, "fictional-hub.sqlite"), "synthetic");
  try {
    expect(hub.ingest(first.records)).toMatchObject({ accepted: 5 });
    expect(hub.deleteMany([first.records[4]!.id])).toBe(1);
    const insertVisit = (time: number) => f.db.run("INSERT INTO visits (url, visit_time) VALUES (?, ?)",
      [5, (time - Date.UTC(1601, 0, 1)) * 1000]).lastInsertRowid;
    f.db.run("DELETE FROM visits WHERE id = 5");
    const deleted = await collect(f.home, [chrome], first.state, undefined, now);
    expect(insertVisit(now - 2 * 60_000)).toBe(5);
    const restored = await collect(f.home, [chrome], deleted.state, undefined, now);
    expect(restored.records).toEqual([]);
    const restoredReplay = await collect(f.home, [chrome], restored.state, new Date(now - 7 * 60_000), now);
    expect(restoredReplay.records.map(record => record.source_ref)).toEqual(first.records.slice(0, 4).map(record => record.source_ref));
    f.db.run("DELETE FROM visits WHERE id = 5");
    const stateFile = join(f.home, "state.json");
    writeFileSync(stateFile, JSON.stringify(deleted.state));
    f.db.run("UPDATE urls SET url = ?, title = ? WHERE id = 5", ["https://example.test/reused", "Synthetic reused row"]);
    expect(insertVisit(now - 60_000)).toBe(5);
    const output = await cli(f.home, ["--device", "test-mac", "--state", stateFile]);
    expect(output.code).toBe(0);
    const [visit, checkpoint] = output.stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(visit.record.context.url).toBe("https://example.test/reused");
    expect(visit.record.source_ref).toMatch(/^Chrome:Default:v2:[A-Za-z0-9_-]{43}$/);
    expect(checkpoint.state.profiles["Chrome:Default"].lastId).toBe(5);
    expect(hub.ingest([visit.record])).toMatchObject({ accepted: 1, duplicates: 0 });
    expect((await collect(f.home, [chrome], checkpoint.state, undefined, now)).records).toEqual([]);
    const later = now + 8 * 86400_000;
    const expired = await collect(f.home, [chrome], checkpoint.state, undefined, later);
    expect(expired.state.profiles["Chrome:Default"]?.database?.seen).toEqual([]);
    const replay = await collect(f.home, [chrome], expired.state, new Date(now - 7 * 60_000), later);
    expect(replay.records.map(record => record.source_ref)).toEqual([
      ...first.records.slice(0, 4).map(record => record.source_ref), visit.record.source_ref,
    ]);
    expect(hub.ingest(replay.records)).toMatchObject({ accepted: 0, duplicates: 5 });
  } finally { hub.close(); }
});

test("旧游标升级前已回退时，只重读比最后已知访问更新的行", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.add(1, NOW - 70_000, "https://old.example/deleted");
  f.add(2, NOW - 10_000, "https://new.example/arrival");
  const legacy: BrowserState = { version: 1, profiles: {
    "Chrome:Default": { lastId: 500, recent: [["a".repeat(64), NOW - 60_000]] },
  } };
  const upgraded = await collect(f.home, [chrome], legacy);
  expect(upgraded.records.map(record => record.context?.url)).toEqual(["https://new.example/arrival"]);
  expect(upgraded.state.profiles["Chrome:Default"]?.lastId).toBe(2);
  expect((await collect(f.home, [chrome], upgraded.state)).records).toEqual([]);
});

test("原库旧片段首行过期后重导，片段余下的页面不会绕过墓碑", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  f.add(1, NOW - 90_000, "https://deleted.example/start");
  f.add(2, NOW - 80_000, "https://deleted.example/end");
  for (let id = 3; id <= 7; id++) f.add(id, NOW - 70_000 + id, `https://other-${id}.example/page`);
  const first = await collect(f.home, [chrome]);
  const hub = new HubDB(join(f.home, "fictional-hub.sqlite"), "synthetic");
  try {
    expect(hub.ingest(first.records)).toMatchObject({ accepted: 6 });
    expect(hub.deleteMany([first.records[0]!.id])).toBe(1);
    f.db.exec("DELETE FROM visits WHERE id = 1");
    const replay = await collect(f.home, [chrome], first.state, new Date(NOW - 100_000));
    expect(replay.records.map(record => record.source_ref)).toEqual(first.records.slice(1).map(record => record.source_ref));
    expect(hub.ingest(replay.records)).toMatchObject({ accepted: 0, duplicates: 5 });
  } finally {
    hub.close();
  }
});

test("URL 原始查询串不变，凭据含冒号、编码及 @ 时完全移除", () => {
  expect(cleanUrl("https://user:p%40ss:word@example.org/a?b=%2f&b=+1#fragment")?.url)
    .toBe("https://example.org/a?b=%2f&b=+1#fragment");
  expect(cleanUrl("https://u:p@ss@example.org/a")?.url).toBe("https://example.org/a");
  expect(cleanUrl("https://example.org/?email=a@b")?.url).toBe("https://example.org/?email=a@b");
});

async function cli(home: string, args: string[], env: NodeJS.ProcessEnv = {}, launcher: string[] = []) {
  const scratch = env.TMPDIR ?? mkdtempSync(join(home, "cli-tmp-"));
  const proc = Bun.spawn([...launcher, process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { ...process.env, RA_BROWSER_HOME: home, TMPDIR: scratch, TMP: scratch, TEMP: scratch, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

test.skipIf(process.platform !== "darwin")("Mac browser plugin discovers exclusions from the runner state directory", async () => {
  const f = fixture(BROWSERS[0]!);
  const path = join(f.home, "plugins", "browser", "state.json");
  mkdirSync(dirname(path), { recursive: true });
  const now = Date.now();
  f.add(1, now - 100_000, "https://private.example/keep-out", "HiddenFixture");
  f.add(2, now - 60_000, "https://public.example/keep-in", "PublicFixture");
  writeFileSync(join(f.home, "screen-exclusions.json"), JSON.stringify({
    active: [{ kind: "site", value: "private.example", since: now - 110_000 }], closed: [],
  }));
  const result = await cli(f.home, ["--device", "test-mac", "--state", path]);
  expect(result.code).toBe(0);
  expect(result.stdout).not.toMatch(/private\.example|keep-out|HiddenFixture/);
  expect(result.stdout).toContain("PublicFixture");
});

test.skipIf(process.platform === "win32")("CLI 输出 JSONL 和末尾单个 checkpoint，state 只读，环境变量替换 home", async () => {
  const f = fixture(BROWSERS[0]!);
  f.add(1, Date.now() - 60_000);
  const first = await cli(f.home, ["--device", "test-mac"]);
  expect(first.code).toBe(0);
  const lines = first.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(lines.map((line) => line.type)).toEqual(["record", "checkpoint"]);
  expect(validateRecord(lines[0].record)).toEqual({ ok: true });
  const stateFile = join(f.home, "state.json");
  const stateText = JSON.stringify(lines[1].state);
  writeFileSync(stateFile, stateText);
  const second = await cli(f.home, ["--device", "test-mac", "--state", stateFile]);
  expect(second.code).toBe(0);
  expect(second.stdout.trim().split("\n").map((line) => JSON.parse(line).type)).toEqual(["checkpoint"]);
  expect(readFileSync(stateFile, "utf8")).toBe(stateText);
  const filtered = await cli(f.home, ["--device", "test-mac", "--since", "2099-01-01T00:00:00Z"]);
  expect(filtered.code).toBe(0);
  expect(filtered.stdout).not.toContain('"type":"record"');
});

test.skipIf(process.platform === "win32")("CLI 输入错误或损坏库非零退出且不输出 checkpoint", async () => {
  const f = fixture(BROWSERS[0]!);
  const stateFile = join(f.home, "state.json");
  writeFileSync(stateFile, '{"version":1,"profiles":{"Chrome:Default":{"lastId":"bad","recent":[]}}}');
  for (const args of [[], ["--device", "BAD"], ["--device", "mac", "--since", "bad"],
    ["--device", "mac", "--state"], ["--device", "mac", "--state", stateFile]]) {
    const result = await cli(f.home, args);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.length).toBeGreaterThan(0);
  }
  writeFileSync(f.file, "合成损坏数据库");
  const failed = await cli(f.home, ["--device", "test-mac"]);
  expect(failed.code).toBe(1);
  expect(failed.stdout).not.toContain('"type":"checkpoint"');
});

test("Windows 分别从 Local 和 Roaming 读四种浏览器，并用 exe 标识多个 profile", async () => {
  const local = mkdtempSync(join(tmpdir(), "ra-browser-local-"));
  const roaming = mkdtempSync(join(tmpdir(), "ra-browser-roaming-"));
  for (const browser of WINDOWS_BROWSERS) {
    const { add } = fixture(browser, "Default", browser.rootVariable === "APPDATA" ? roaming : local);
    add(1, NOW);
  }
  fixture(WINDOWS_BROWSERS[0]!, "Profile 2", local).add(1, NOW);
  const records: RecordV1[] = [];
  const result = await collectBrowserHistory({
    platform: "win32", env: { LOCALAPPDATA: local, APPDATA: roaming }, now: NOW + 60_000,
    device: "win-fixture", onRecord: record => records.push(record),
  });
  expect(result.failed).toBe(false);
  expect(records.map(record => [record.source, record.context?.app, record.source_ref])).toEqual([
    ["windows.browser", "chrome.exe", "Chrome:Default:1"],
    ["windows.browser", "chrome.exe", "Chrome:Profile 2:1"],
    ["windows.browser", "msedge.exe", "Edge:Default:1"],
    ["windows.browser", "brave.exe", "Brave:Default:1"],
    ["windows.browser", "firefox.exe", "Firefox:Default:1"],
  ]);
  expect(Object.keys(result.state.profiles)).toHaveLength(5);
});

test("Windows reads a stable history in place without creating a copy or sidecars", () => {
  const f = fixture(WINDOWS_BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  closeFixture(f);
  const bytes = readFileSync(f.file);
  const rows = withHistoryDatabase(f.file, db => db.query("SELECT id FROM visits").all(), "win32",
    () => { throw new Error("unnecessary history copy"); });
  expect(rows).toEqual([{ id: 1 }]);
  expect(readdirSync(dirname(f.file))).toEqual(["History"]);
  expect(readFileSync(f.file)).toEqual(bytes);
});

test("Windows discards a stale in-place read if the browser commits during the query", () => {
  const f = fixture(WINDOWS_BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  let reads = 0;
  const rows = withHistoryDatabase(f.file, db => {
    const result = db.query("SELECT id FROM visits ORDER BY id").all();
    if (++reads === 1) f.add(2, NOW + 1_000, "https://fixture.test/new", "x".repeat(8192));
    return result;
  }, "win32");
  expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
});

test("Windows 复制遇到 EBUSY 时给出固定诊断，其他浏览器继续输出", async () => {
  const chrome = fixture(WINDOWS_BROWSERS[0]!, "Default", undefined, true);
  const edge = fixture(WINDOWS_BROWSERS[1]!, "Default", chrome.home);
  chrome.add(1, NOW, "https://example.test/chrome");
  edge.add(1, NOW, "https://example.test/edge");
  const records: RecordV1[] = [], logs: string[] = [];
  const result = await collectBrowserHistory({
    platform: "win32", env: { LOCALAPPDATA: chrome.home }, now: NOW + 60_000, lang: "en",
    device: "win-fixture", onRecord: record => records.push(record), log: message => logs.push(message),
    copyFile: (from, to, mode) => {
      if (from === chrome.file) throw Object.assign(new Error("Fictional failure detail"), { code: "EBUSY" });
      copyFileSync(from, to, mode);
    },
  });
  expect(records.map(record => record.context?.app)).toEqual(["msedge.exe"]);
  expect(result).toMatchObject({ failed: true, state: { profiles: { "Edge:Default": { lastId: 1 } } } });
  expect(Object.keys(result.state.profiles)).toEqual(["Edge:Default"]);
  expect(logs).toEqual(["Chrome: History database is busy or awaiting recovery. Will retry."]);
});

test("复制中途异常时清除已写的副本及临时目录", () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  const original = new Error("Fictional copy failure");
  const read = () => { throw new Error("Unexpected read after copy failure"); };
  let partialCopy: string | undefined;
  expect(() => withHistoryCopy(f.file, read, (from, to) => {
    if (from === f.file + "-wal") throw original;
    copyFileSync(from, to);
    expect(existsSync(to)).toBe(true);
    partialCopy = String(to);
  })).toThrow(original);
  expect(partialCopy).toBeDefined();
  expect(existsSync(historyCopyDirectory())).toBe(false);
});

test.skipIf(process.platform === "win32")("在 Mac 模拟 Windows 时独占 WAL 用临时副本读取", async () => {
  const chrome = fixture(WINDOWS_BROWSERS[0]!, "Default", undefined, false);
  const edge = fixture(WINDOWS_BROWSERS[1]!, "Default", chrome.home);
  chrome.add(1, NOW);
  edge.add(1, NOW);
  closeFixture(chrome);
  const writer = await lockedWriter(chrome.file, "WAL", "UPDATE urls SET title = 'Windows fixture';");
  try {
    expect(() => withHistoryDatabase(chrome.file, db => {
      expect(statSync(historyCopyDirectory()).mode & 0o777).toBe(0o700);
      expect(db.query("SELECT id FROM visits").all()).toEqual([{ id: 1 }]);
      throw new Error("fictional read failure");
    }, "win32")).toThrow("fictional read failure");
    expect(existsSync(historyCopyDirectory())).toBe(false);
    const records: RecordV1[] = [], logs: string[] = [];
    const result = await collectBrowserHistory({
      platform: "win32", env: { LOCALAPPDATA: chrome.home }, now: NOW + 60_000, lang: "en",
      device: "win-fixture", onRecord: record => records.push(record), log: message => logs.push(message),
    });
    expect(records.map(record => record.context?.app)).toEqual(["chrome.exe", "msedge.exe"]);
    expect(result).toMatchObject({ failed: false, state: { profiles: { "Chrome:Default": { lastId: 1 } } } });
    expect(logs).toEqual([]);
    expect(existsSync(historyCopyDirectory())).toBe(false);
  } finally { await writer.stop(); }
});

function closeFixture(f: ReturnType<typeof fixture>) {
  databases.splice(databases.indexOf(f.db), 1);
  f.db.close();
}

async function lockedWriter(file: string, mode: "TRUNCATE" | "WAL", setup: string) {
  const proc = Bun.spawn([process.execPath, "--eval", `
    import { Database } from "bun:sqlite";
    import { createInterface } from "node:readline";
    const db = new Database(process.argv[1]);
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=${mode}; PRAGMA wal_autocheckpoint=0;");
    db.exec(process.argv[2]);
    console.log("locked");
    for await (const sql of createInterface({ input: process.stdin })) {
      db.exec(sql);
      console.log("done");
    }
    db.close();
  `, file, setup], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = proc.stdout.getReader();
  const line = async () => new TextDecoder().decode((await reader.read()).value);
  async function stop() {
    proc.stdin.end();
    await proc.exited;
    await reader.cancel();
  }
  try {
    expect(await line()).toBe("locked\n");
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    async exec(sql: string) {
      proc.stdin.write(sql + "\n");
      proc.stdin.flush();
      expect(await line()).toBe("done\n");
    },
    stop,
  };
}

function scratchEnv(dir: string): NodeJS.ProcessEnv {
  mkdirSync(dir);
  return { TMPDIR: dir, TMP: dir, TEMP: dir, LC_ALL: "en_US.UTF-8" };
}

function snapshot(file: string) {
  return Object.fromEntries(readdirSync(dirname(file)).sort().map(name =>
    [name, readFileSync(join(dirname(file), name))]));
}

function readExclusiveInChild(file: string, env: NodeJS.ProcessEnv) {
  return Bun.spawn([process.execPath, "--eval", `
    import { closeSync, openSync, readdirSync, statSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { historyCopyDirectory } from ${JSON.stringify(join(import.meta.dir, "history-copy.ts"))};
    import { denyHistoryWrites } from ${JSON.stringify(join(import.meta.dir, "mac-sandbox.ts"))};
    import { withHistoryDatabase } from ${JSON.stringify(join(import.meta.dir, "sqlite.ts"))};
    const file = process.argv[1];
    denyHistoryWrites();
    let writeDenied = false;
    try { closeSync(openSync(file, "r+")); }
    catch (error) { writeDenied = ["EACCES", "EPERM"].includes(error.code); }
    console.log("reading");
    const result = withHistoryDatabase(file, db => {
      const copied = readdirSync(tmpdir()).length > 0;
      return {
        writeDenied,
        copied,
        permissions: copied ? statSync(historyCopyDirectory()).mode & 0o777 : null,
        ids: db.query("SELECT id FROM visits ORDER BY id").values().flat(),
      };
    });
    console.log(JSON.stringify(result));
  `, file], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
}

async function exclusiveResult(proc: ReturnType<typeof readExclusiveInChild>, duringRead?: () => Promise<void>) {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const stderr = new Response(proc.stderr).text();
  let stdout = "";
  try {
    if (duringRead) {
      stdout = decoder.decode((await reader.read()).value, { stream: true });
      expect(stdout).toBe("reading\n");
      await duringRead();
    }
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      stdout += decoder.decode(result.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  expect([await proc.exited, await stderr]).toEqual([0, ""]);
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

test.skipIf(process.platform !== "darwin")("独占 TRUNCATE 空闲时免锁读取，源文件逐字节不变，全程无副本", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  closeFixture(f);
  const writer = await lockedWriter(f.file, "TRUNCATE", "UPDATE urls SET title = 'Idle lock fixture';");
  const scratch = join(f.home, "scratch"), env = scratchEnv(scratch);
  try {
    const before = snapshot(f.file);
    expect(Object.keys(before)).toEqual(["History", "History-journal"]);
    expect(before["History-journal"]?.length).toBe(0);
    expect(await exclusiveResult(readExclusiveInChild(f.file, env)))
      .toEqual({ copied: false, permissions: null, writeDenied: true, ids: [1] });
    expect(snapshot(f.file)).toEqual(before);
    expect(readdirSync(scratch)).toEqual([]);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin")("转为免锁读取后回调异常也不重试或复制", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW, "https://example.test/locked");
  closeFixture(f);
  const writer = await lockedWriter(f.file, "TRUNCATE", "UPDATE urls SET title = 'Idle lock fixture';");
  try {
    const original = new Error("Fictional immutable read failure");
    const before = snapshot(f.file);
    let attempts = 0, completedQueries = 0, copies = 0;
    expect(() => withHistoryDatabase(f.file, db => {
      attempts++;
      expect(db.query("SELECT id FROM visits").all()).toEqual([{ id: 1 }]);
      completedQueries++;
      throw original;
    }, "darwin", (from, to) => {
      copies++;
      copyFileSync(from, to);
    })).toThrow(original);
    expect(attempts).toBe(2);
    expect(completedQueries).toBe(1);
    expect(copies).toBe(0);
    expect(existsSync(historyCopyDirectory())).toBe(false);
    expect(snapshot(f.file)).toEqual(before);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin").each([true, false])("免锁读取遇到 SQLITE_CORRUPT 时只重试有写入迹象的库（%s）", async (changed) => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW, "https://example.test/locked");
  const pageSize = f.db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
  const { rootpage } = f.db.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_schema WHERE name = 'visits'").get()!;
  const offset = pageSize * (rootpage - 1);
  closeFixture(f);
  const writer = await lockedWriter(f.file, "TRUNCATE", "UPDATE urls SET title = 'Synthetic locked visit';");
  const setPageType = (byte: number) => {
    const fd = openSync(f.file, "r+");
    try { writeSync(fd, Uint8Array.of(byte), 0, 1, offset); }
    finally { closeSync(fd); }
  };
  try {
    const originalPageType = readFileSync(f.file)[offset]!;
    if (!changed) setPageType(0);
    const before = snapshot(f.file);
    let immutableReads = 0, copies = 0;
    let corruption: unknown;
    const read = () => withHistoryDatabase(f.file, db => {
      // This query reaches page 1 only. It fails under the exclusive lock,
      // leaving the visits page unread when the immutable attempt reaches it.
      db.query("PRAGMA schema_version").get();
      const interrupt = ++immutableReads === 1 && changed;
      if (interrupt) setPageType(0);
      try {
        return db.query("SELECT id FROM visits").all();
      } catch (error) {
        corruption = error;
        throw error;
      } finally {
        if (interrupt) {
          setPageType(originalPageType);
          utimesSync(f.file, new Date(NOW), new Date(NOW));
        }
      }
    }, "darwin", (from, to) => {
      copies++;
      copyFileSync(from, to);
    });
    if (changed) {
      expect(read()).toEqual([{ id: 1 }]);
      expect(immutableReads).toBe(2);
    } else {
      let failure: unknown;
      try { read(); } catch (error) { failure = error; }
      expect(failure).toBe(corruption);
      expect(immutableReads).toBe(1);
    }
    expect(corruption).toBeInstanceOf(SQLiteError);
    expect(corruption).toMatchObject({ code: "SQLITE_CORRUPT" });
    expect(copies).toBe(0);
    expect(snapshot(f.file)).toEqual(before);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin")("正在独占事务中时等待提交，读到新行且全程无副本", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  closeFixture(f);
  const writer = await lockedWriter(f.file, "TRUNCATE", `BEGIN EXCLUSIVE;
    INSERT INTO urls VALUES (2, 'https://new.example/committed', 'Synthetic visit');
    INSERT INTO visits VALUES (2, 2, ${(NOW - Date.UTC(1601, 0, 1)) * 1000}, 0);`);
  const scratch = join(f.home, "scratch"), env = scratchEnv(scratch);
  try {
    expect(statSync(f.file + "-journal").size).toBeGreaterThan(0);
    expect(await exclusiveResult(readExclusiveInChild(f.file, env), async () => {
      await Bun.sleep(120);
      await writer.exec("COMMIT;");
    })).toEqual({ copied: false, permissions: null, writeDenied: true, ids: [1, 2] });
    expect(readdirSync(scratch)).toEqual([]);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin")("独占事务一直未提交时，副本恢复已提交页，下轮读到新访问", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  f.db.exec("CREATE TABLE spilled (value);");
  closeFixture(f);
  const committed = readFileSync(f.file);
  const writer = await lockedWriter(f.file, "TRUNCATE", `PRAGMA cache_size=1; PRAGMA cache_spill=ON; BEGIN EXCLUSIVE;
    DELETE FROM visits;
    INSERT INTO urls VALUES (2, 'https://new.example/next-round', 'Synthetic visit');
    INSERT INTO visits VALUES (2, 2, ${(NOW - Date.UTC(1601, 0, 1)) * 1000}, 0);
    INSERT INTO spilled VALUES (zeroblob(200000));`);
  const scratch = join(f.home, "scratch"), env = scratchEnv(scratch);
  try {
    const before = snapshot(f.file);
    expect(before["History-journal"]?.length).toBeGreaterThan(0);
    expect(before.History?.equals(committed)).toBe(false);
    expect(await exclusiveResult(readExclusiveInChild(f.file, env)))
      .toEqual({ copied: true, permissions: 0o700, writeDenied: true, ids: [1] });
    expect(snapshot(f.file)).toEqual(before);
    expect(readdirSync(scratch)).toEqual([]);
    await writer.exec("COMMIT;");
    const resumed = await collect(f.home, [BROWSERS[0]!]);
    expect(resumed.records.map(record => record.source_ref)).toEqual(["Chrome:Default:2"]);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin")("独占 WAL 在实际写入禁令下仍能读取副本，清理后源库不变", async () => {
  const f = fixture(BROWSERS[0]!, "Default", undefined, false);
  f.add(1, NOW);
  closeFixture(f);
  const writer = await lockedWriter(f.file, "WAL", `INSERT INTO urls VALUES (2, 'https://wal.example/committed', 'Synthetic WAL visit');
    INSERT INTO visits VALUES (2, 2, ${(NOW - Date.UTC(1601, 0, 1)) * 1000}, 0);`);
  const scratch = join(f.home, "scratch"), env = scratchEnv(scratch);
  try {
    const before = snapshot(f.file);
    expect(Object.keys(before)).toEqual(["History", "History-wal"]);
    expect(before["History-wal"]?.length).toBeGreaterThan(0);
    expect(await exclusiveResult(readExclusiveInChild(f.file, env)))
      .toEqual({ copied: true, permissions: 0o700, writeDenied: true, ids: [1, 2] });
    expect(snapshot(f.file)).toEqual(before);
    expect(readdirSync(scratch)).toEqual([]);
  } finally { await writer.stop(); }
});

test.skipIf(process.platform !== "darwin")("CLI 启动清掉强杀遗留副本，保留仍活跃及无关目录", async () => {
  const f = fixture(BROWSERS[0]!);
  f.add(1, Date.now() - 60_000);
  fixture(BROWSERS[4]!, "Default", f.home);
  const scratch = join(f.home, "scratch"), env = scratchEnv(scratch);
  const killed = Bun.spawn([process.execPath, "--eval", `
    import { withHistoryCopy } from ${JSON.stringify(join(import.meta.dir, "history-copy.ts"))};
    withHistoryCopy(process.argv[1], () => {
      console.log("copied");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `, f.file], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
  const reader = killed.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("copied\n");
  } finally {
    killed.kill("SIGKILL");
    await killed.exited;
    await reader.cancel();
  }
  expect(readdirSync(scratch)).toEqual([expect.stringMatching(new RegExp(`^ra-browser-${killed.pid}-`))]);
  const live = `ra-browser-${process.pid}-${"1".repeat(24)}`;
  const staleLive = `ra-browser-${process.pid}-${"2".repeat(24)}`;
  mkdirSync(join(scratch, live));
  mkdirSync(join(scratch, staleLive));
  const old = new Date(Date.now() - 61 * 60_000);
  utimesSync(join(scratch, staleLive), old, old);
  mkdirSync(join(scratch, "ra-browser-AbC123"));
  mkdirSync(join(scratch, "unrelated"));
  const link = `ra-browser-${process.pid}-${"3".repeat(24)}`;
  symlinkSync(join(scratch, "unrelated"), join(scratch, link));
  const result = await cli(f.home, ["--device", "cleanup-fixture"], env);
  expect([result.code, result.stderr]).toEqual([0, ""]);
  expect(readdirSync(scratch).sort()).toEqual([live, link, "unrelated"]);
});

test.skipIf(process.platform !== "darwin")("实际系统沙箱拒绝初始化时，CLI 固定提示一次并继续采集", async () => {
  const f = fixture(BROWSERS[0]!);
  f.add(1, Date.now() - 60_000);
  fixture(BROWSERS[4]!, "Default", f.home);
  const env = scratchEnv(join(f.home, "scratch"));
  const result = await cli(f.home, ["--device", "sandbox-fixture"], env, [
    "/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)",
  ]);
  expect(result.code).toBe(0);
  expect(result.stderr.trim()).toBe("Could not enable browser history write protection. Continuing with read-only collection.");
  expect(result.stdout.trim().split("\n").map(line => JSON.parse(line).type)).toEqual(["record", "checkpoint"]);
});

test("旧 checkpoint 只为恢复窗口内的访问建立回执", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const day = 86400_000, epoch = Date.UTC(1601, 0, 1);
  f.db.exec("CREATE INDEX visits_time ON visits (visit_time);");
  f.db.run(`WITH RECURSIVE old(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM old WHERE id < 10000)
    INSERT INTO visits (id, url, visit_time) SELECT id, 1, ? - id FROM old`, [(NOW - 90 * day - epoch) * 1000]);
  f.db.run("INSERT INTO urls VALUES (1, 'https://old.example/outside', 'Synthetic old page');");
  f.add(10001, NOW - 6 * day);
  f.add(10002, NOW - 2 * day);
  f.add(10003, NOW);
  const query = spyOn(Database.prototype, "query");
  try {
    const legacy: BrowserState = { version: 1, profiles: { "Chrome:Default": { lastId: 10002, recent: [] } } };
    const result = await collect(f.home, [chrome], legacy);
    expect(result.records.map(record => record.source_ref)).toEqual(["Chrome:Default:10003"]);
    const receipts = result.state.profiles["Chrome:Default"]?.database?.seen;
    expect(receipts?.map(receipt => receipt[2])).toEqual([NOW - 2 * day, NOW - 6 * day, NOW]);
    const sql = query.mock.calls.map(([sql]) => sql).find(sql => sql.includes("WHERE v.visit_time >= ?"));
    expect(sql).toBeDefined();
    const plan = f.db.query<{ detail: string }, [number, number, number]>("EXPLAIN QUERY PLAN " + sql)
      .all((NOW - 7 * day - 300_000 - epoch) * 1000, 10002, MAX_VISIT_RECEIPTS + 1);
    expect(plan.some(row => row.detail.includes("visits_time (visit_time>?)"))).toBe(true);
    expect(f.db.query(sql!).all((NOW - 7 * day - 300_000 - epoch) * 1000, 10002, MAX_VISIT_RECEIPTS + 1)).toHaveLength(2);
  } finally { query.mockRestore(); }
});

test("回执按时间和条数裁剪，换库重导不会复活已裁掉的访问", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const beforeWindow = NOW - 8 * 86400_000;
  const overflowTime = NOW - 10_000_000;
  f.add(1, beforeWindow, "https://old.example/expired");
  f.add(2, overflowTime, "https://old.example/overflow");
  f.db.run(`WITH RECURSIVE sample(id) AS (VALUES (3) UNION ALL SELECT id + 1 FROM sample WHERE id < ?)
    INSERT INTO urls SELECT id, 'https://example.invalid/' || id, 'Synthetic page' FROM sample`, [MAX_VISIT_RECEIPTS + 2]);
  f.db.run(`INSERT INTO visits (id, url, visit_time) SELECT id, id, ? + id * 1000000 FROM urls WHERE id >= 3`,
    [(overflowTime - Date.UTC(1601, 0, 1)) * 1000]);
  const first = await collect(f.home, [chrome], undefined, new Date(beforeWindow - 1));
  expect(first.records[0]?.context?.url).toBe("https://old.example/expired");
  const progress = first.state.profiles["Chrome:Default"]?.database;
  expect(progress?.seen).toHaveLength(MAX_VISIT_RECEIPTS);
  expect(progress?.forgottenThrough).toBe(overflowTime);
  closeFixture(f);
  renameSync(f.file, f.file + ".previous");
  const replacement = fixture(chrome, "Default", f.home);
  replacement.add(10, beforeWindow, "https://old.example/expired");
  replacement.add(11, overflowTime, "https://old.example/overflow");
  replacement.add(12, NOW, "https://new.example/arrival");
  const recovered = await collect(f.home, [chrome], first.state, new Date(beforeWindow - 1));
  expect(recovered.records.map(record => record.context?.url)).toEqual(["https://new.example/arrival"]);
  expect(recovered.state.profiles["Chrome:Default"]?.database?.seen).toHaveLength(MAX_VISIT_RECEIPTS);
  const aged = await collect(f.home, [chrome], recovered.state, undefined, NOW + 8 * 86400_000);
  expect(aged.state.profiles["Chrome:Default"]?.database?.seen).toEqual([]);
  expect(aged.state.profiles["Chrome:Default"]?.database?.overlap).toBe(0);
});

test.each(["original", "replacement"])("历史库未再更换时回溯已过期的回执，保留 %s 访问键", async (kind) => {
  const chrome = BROWSERS[0]!;
  let f = fixture(chrome, "Default", undefined, false);
  const day = 86400_000;
  let state: BrowserState | undefined;
  if (kind === "replacement") {
    f.add(1, NOW - day, "https://example.test/previous");
    state = (await collect(f.home, [chrome], undefined, undefined, NOW - day + 60_000)).state;
    closeFixture(f);
    renameSync(f.file, f.file + ".previous");
    f = fixture(chrome, "Default", f.home, false);
  }
  const firstRecords: RecordV1[] = [];
  for (const [index, offset] of [0, 1, 12].entries()) {
    const time = NOW + offset * day;
    f.add(index + 1, time, `https://example.test/replay/${index}`);
    const round = await collect(f.home, [chrome], state, undefined, time + 60_000);
    expect(round.records).toHaveLength(1);
    firstRecords.push(round.records[0]!);
    state = round.state;
  }
  expect(state?.profiles["Chrome:Default"]?.database?.seen.map(receipt => receipt[2])).toEqual([NOW + 12 * day]);
  const replay = await collect(f.home, [chrome], state, new Date(NOW - 30 * day), NOW + 12 * day + 60_000);
  expect(replay.records.map(record => [record.source_ref, record.context?.url]))
    .toEqual(firstRecords.map(record => [record.source_ref, record.context?.url]));
});

test("未出现和读取失败的配置也会裁掉过期回执", async () => {
  const chrome = BROWSERS[0]!, removed = fixture(chrome, "Removed");
  const broken = fixture(chrome, "Broken", removed.home);
  removed.add(1, NOW, "https://example.test/removed");
  broken.add(1, NOW, "https://example.test/broken");
  const first = await collect(removed.home, [chrome]);
  expect(first.records).toHaveLength(2);
  closeFixture(removed);
  closeFixture(broken);
  rmSync(removed.file);
  writeFileSync(broken.file, "Fictional damaged database");
  const next = await collect(removed.home, [chrome], first.state, undefined, NOW + 8 * 86400_000);
  expect(next.failed).toBe(true);
  expect(next.state.profiles["Chrome:Broken"]?.database?.seen).toEqual([]);
  const removedProgress = next.state.profiles["Chrome:Removed"]?.database;
  if (removedProgress) expect(removedProgress.seen).toEqual([]);
  expect(first.state.profiles["Chrome:Removed"]?.database?.seen).toHaveLength(1);
  expect(first.state.profiles["Chrome:Broken"]?.database?.seen).toHaveLength(1);
});

test("CLI 在配置已移除时仍输出裁过回执的进度", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome, "Removed");
  const now = Date.now(), old = now - 8 * 86400_000;
  f.add(1, old, "https://example.test/removed");
  const first = await collect(f.home, [chrome], undefined, undefined, old + 60_000);
  expect(first.state.profiles["Chrome:Removed"]?.database?.seen).toHaveLength(1);
  closeFixture(f);
  rmSync(f.file);
  const stateFile = join(f.home, "state.json");
  writeFileSync(stateFile, JSON.stringify(first.state));
  const next = await cli(f.home, ["--device", "test-device", "--state", stateFile]);
  expect(next.code).toBe(0);
  const checkpoint = JSON.parse(next.stdout.trim());
  expect(checkpoint.type).toBe("checkpoint");
  expect(checkpoint.state.profiles["Chrome:Removed"].database.seen).toEqual([]);
});

test.skipIf(process.platform === "win32")("宿主保留有失败的采集轮次前的进度，恢复后才裁掉过期回执", async () => {
  const chrome = BROWSERS[0]!, broken = fixture(chrome, "Broken");
  const healthy = fixture(chrome, "Healthy", broken.home);
  const now = Date.now(), old = now - 8 * 86400_000;
  broken.add(1, old, "https://example.test/broken");
  healthy.add(1, old, "https://example.test/healthy");
  const first = await collect(broken.home, [chrome], undefined, undefined, old + 60_000);
  expect(first.records).toHaveLength(2);
  expect(first.state.profiles["Chrome:Broken"]?.database?.seen).toHaveLength(1);
  healthy.add(2, now - 60_000, "https://example.test/current");
  closeFixture(broken);
  closeFixture(healthy);
  writeFileSync(broken.file, "Fictional damaged database");
  const stateFile = join(broken.home, "plugins", "browser", "state.json");
  mkdirSync(dirname(stateFile), { recursive: true });
  const saved = JSON.stringify(first.state);
  writeFileSync(stateFile, saved);
  const db = new HubDB(join(broken.home, "fictional-hub.sqlite"), "synthetic");
  const env = { ...process.env, ...scratchEnv(join(broken.home, "scratch")), RA_BROWSER_HOME: broken.home };
  const run = () => runPlugin({
    db, dataDir: broken.home, name: "browser", command: [process.execPath, join(import.meta.dir, "main.ts")],
    env, report: () => {},
  });
  try {
    expect(await run()).toMatchObject({ exitCode: 1, accepted: 1, stateWritten: false });
    expect(readFileSync(stateFile, "utf8")).toBe(saved);
    rmSync(broken.file);
    expect(await run()).toMatchObject({ exitCode: 0, duplicates: 1, stateWritten: true });
    const next = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(next.profiles["Chrome:Broken"]).toMatchObject({ lastId: 1, database: { seen: [] } });
    expect(next.profiles["Chrome:Healthy"]).toMatchObject({ lastId: 2 });
  } finally { db.close(); }
});

test.skipIf(process.platform === "win32")("CLI 接受旧版不带时间的回执，升级后只保留窗口内的新格式", async () => {
  const chrome = BROWSERS[0]!, f = fixture(chrome);
  const now = Date.now(), old = now - 8 * 86400_000, recent = now - 60_000;
  f.add(1, old, "https://expired.example/page");
  f.add(2, recent, "https://recent.example/page");
  // Model the previous checkpoint format's two-element receipts.
  const prior = await collect(f.home, [chrome], undefined, new Date(old - 1), now);
  const profile = prior.state.profiles["Chrome:Default"]!;
  const [currentReceipt] = profile.database!.seen;
  expect(currentReceipt?.[2]).toBe(recent);
  const oldHash = "a".repeat(43);
  profile.database!.seen = [[oldHash, 1], [currentReceipt![0], currentReceipt![1]]];
  delete profile.database!.forgottenThrough;
  delete profile.database!.anchorRows;
  const file = join(f.home, "legacy-state.json");
  writeFileSync(file, JSON.stringify(prior.state));
  const result = await cli(f.home, ["--device", "receipt-fixture", "--state", file]);
  expect(result.code).toBe(0);
  const lines = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(lines.map(line => line.type)).toEqual(["checkpoint"]);
  const upgraded = lines[0].state.profiles["Chrome:Default"].database;
  expect(upgraded.seen).toEqual([currentReceipt]);
  expect(upgraded.anchors).toBe(profile.database!.anchors);
  expect(upgraded.anchorRows).toEqual([[2, expect.any(String)], [1, expect.any(String)]]);
});

test("Windows exclusions hide browser history in polling and imports, including after a rule is removed", async () => {
  const [chrome, edge] = WINDOWS_BROWSERS;
  const f = fixture(chrome);
  const other = fixture(edge, "Default", f.home);
  const exclusionsFile = join(f.home, "windows-collector.json");
  const records: RecordV1[] = [];
  const options = {
    platform: "win32" as const, home: f.home, env: { LOCALAPPDATA: f.home }, browsers: [chrome, edge], device: "win-sample",
    exclusionsFile, now: NOW + 120_000, onRecord: (record: RecordV1) => records.push(record),
  };
  f.add(1, NOW + 2_000, "https://sub.private.example/hidden", "Secret site");
  f.add(2, NOW + 3_000, "https://also-private.example/visible", "Visible site");
  other.add(1, NOW + 4_000, "https://public.example/hidden", "Secret app");
  const active = [
    { kind: "site", value: "private.example", since: NOW },
    { kind: "app", value: "msedge.exe", since: NOW },
  ];
  writeFileSync(exclusionsFile, JSON.stringify({ screen_exclusions: { active, closed: [] }, browser: true }));
  const first = await collectBrowserHistory(options);
  expect(first.failed).toBe(false);
  expect(records.map(r => r.title)).toEqual(["Visible site"]);
  expect(JSON.stringify(first.state)).not.toMatch(/Secret site|Secret app|\/hidden/);

  const closed = active.map(rule => ({
    digest: new Bun.CryptoHasher("sha256").update(`${rule.kind}:${rule.value}`).digest("hex"), since: rule.since, until: NOW + 5_000,
  }));
  writeFileSync(exclusionsFile, JSON.stringify({ screen_exclusions: { active: [], closed } }));
  records.length = 0;
  f.add(3, NOW + 6_000, "https://private.example/restored", "Resumed site");
  const imported = await collectBrowserHistory({ ...options, since: new Date(NOW) });
  expect(imported.failed).toBe(false);
  expect(records.map(r => r.title)).toEqual(["Visible site", "Resumed site"]);

  for (const broken of ['{"screen_exclusions":null}', "{invalid"]) {
    writeFileSync(exclusionsFile, broken);
    records.length = 0;
    const failed = await collectBrowserHistory({ ...options, since: new Date(NOW) });
    expect(failed.failed).toBe(true);
    expect(records).toEqual([]);
  }
});

test("暂停时段内的访问不会在恢复、重读或迟到写入时补采", async () => {
  for (const [platform, browser] of [["darwin", BROWSERS[0]!], ["win32", WINDOWS_BROWSERS[0]!]] as const) {
    const f = fixture(browser);
    const env = { RA_CAPTURE_PAUSES: JSON.stringify([NOW, NOW + 5000]) };
    const records: RecordV1[] = [];
    const options = { home: f.home, platform, browsers: [browser], device: "desktop", env,
      now: NOW + 120_000, onRecord: (r: RecordV1) => records.push(r) };
    f.add(1, NOW - 1000, "https://example.org/shared", "暂停前");
    f.add(2, NOW, "https://example.org/hidden", "窗口内");
    f.add(3, NOW + 5000, "https://example.org/shared", "恢复后");
    const result = await collectBrowserHistory(options);
    expect(result.failed).toBe(false);
    expect(records.map(r => r.title)).toEqual(["暂停前", "恢复后"]);
    f.add(4, NOW + 4999, "https://example.org/late", "迟到");
    records.length = 0;
    const next = await collectBrowserHistory({ ...options, state: result.state });
    expect(records).toEqual([]);
    expect(Object.values(next.state.profiles)[0]?.lastId).toBe(4);
    await collectBrowserHistory({ ...options, state: next.state, since: new Date(NOW - 2000) });
    expect(records.map(r => r.title)).toEqual(["暂停前", "恢复后"]);
  }
});

test("即使暂停期间没有访问，也不会合成跨越暂停的浏览片段", async () => {
  const browser = BROWSERS[0]!, f = fixture(browser);
  const records: RecordV1[] = [];
  f.add(1, NOW - 1000);
  f.add(2, NOW + 5000);
  const options = { home: f.home, browsers: [browser], platform: "darwin" as const, device: "desktop",
    now: NOW + 120_000, onRecord: (r: RecordV1) => records.push(r) };
  await collectBrowserHistory({ ...options, env: { RA_CAPTURE_PAUSES: JSON.stringify([NOW, NOW + 5000]) } });
  expect(records.map(r => r.kind)).toEqual(["event", "event"]);
  await expect(collectBrowserHistory({ ...options, env: { RA_CAPTURE_PAUSES: "[0]" } })).rejects.toThrow();
});
