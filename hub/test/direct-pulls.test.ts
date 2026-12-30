import { expect, spyOn, test } from "bun:test";
import { DirectPulls } from "../src/devices/direct-pulls.ts";
import { unpaired } from "../src/devices/envelope.ts";
import * as files from "../src/file-operations.ts";
import { receiptTransaction, receiptWritten } from "../src/history-durability.ts";
import { setup } from "./helpers.ts";

test("sibling pulls finish after commit, and a removed device rolls back only its own savepoint", async () => {
  const ctx = setup();
  try {
    const sql = ctx.db.db, queue = new DirectPulls(sql);
    sql.exec("CREATE TEMP TABLE requests(n INTEGER)");
    const insert = sql.prepare("INSERT INTO requests VALUES(?)");
    expect(await queue.run(batched => batched)).toBe(false);
    const read = (n: number) => queue.run(batched => {
      if (n === 1) expect(batched).toBe(true);
      expect(sql.inTransaction).toBe(true);
      insert.run(n);
      if (n === 2) throw unpaired();
      return n;
    }).then(n => {
      expect(sql.inTransaction).toBe(false);
      return n;
    });
    const [a, b, c] = await Promise.allSettled([read(1), read(2), read(3)]);
    expect(a).toEqual({ status: "fulfilled", value: 1 });
    expect(b).toMatchObject({ status: "rejected", reason: { status: 401 } });
    expect(c).toEqual({ status: "fulfilled", value: 3 });
    expect(sql.prepare("SELECT n FROM requests ORDER BY rowid").pluck().all()).toEqual([1, 3]);
  } finally { ctx.cleanup(); }
});

test("a failed outer commit cannot deliver a successful pull, even for an earlier reader", async () => {
  const ctx = setup();
  try {
    const sql = ctx.db.db, queue = new DirectPulls(sql);
    sql.exec(`PRAGMA foreign_keys=ON;
      CREATE TEMP TABLE parents(n INTEGER PRIMARY KEY);
      CREATE TEMP TABLE children(n INTEGER REFERENCES parents(n) DEFERRABLE INITIALLY DEFERRED);
      INSERT INTO parents VALUES (1)`);
    const read = (n: number) => queue.run(() => {
      sql.prepare("INSERT INTO children VALUES (?)").run(n);
      return n;
    });
    const results = await Promise.allSettled([read(1), read(2)]);
    for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "SQLITE_CONSTRAINT_FOREIGNKEY" } });
    expect(sql.inTransaction).toBe(false);
    expect(sql.prepare("SELECT * FROM children").all()).toHaveLength(0);
    expect(await read(1)).toBe(1);
  } finally { ctx.cleanup(); }
});

test("a stream of serial pulls lets an already queued shutdown run before the next page", async () => {
  const ctx = setup();
  try {
    const queue = new DirectPulls(ctx.db.db);
    let reads = 0;
    await queue.run(() => {
      reads++;
      setTimeout(() => queue.stop(), 0);
    });
    const next = await Promise.allSettled([queue.run(() => ++reads)]);
    expect(next[0]).toMatchObject({ status: "rejected", reason: { status: 503 } });
    expect(reads).toBe(1);
    expect(ctx.db.db.inTransaction).toBe(false);
  } finally { ctx.cleanup(); }
});

test("a burst yields between groups and shutdown rejects all reads still waiting", async () => {
  const ctx = setup();
  try {
    const queue = new DirectPulls(ctx.db.db);
    const entered: number[] = [];
    const replies = Array.from({ length: 100 }, (_, n) => queue.run(() => {
      if (n === 0) setTimeout(() => queue.stop(), 0);
      entered.push(n);
      return n;
    }));
    const results = await Promise.allSettled(replies);
    expect(entered.length).toBeGreaterThan(0);
    expect(entered.length).toBeLessThan(replies.length);
    expect(entered).toEqual(Array.from({ length: entered.length }, (_, i) => i));
    expect(results.filter(r => r.status === "fulfilled").length).toBe(entered.length);
    for (const result of results.slice(entered.length)) expect(result).toMatchObject({ status: "rejected", reason: { status: 503 } });
  } finally { ctx.cleanup(); }
});

test.if(process.platform === "darwin")("a pending directory flush cannot consume a queued pull's nonce on failure", async () => {
  const ctx = setup();
  const sql = ctx.db.db, queue = new DirectPulls(sql);
  const sync = spyOn(files, "syncDirectory");
  try {
    sql.exec("CREATE TABLE receipts(id TEXT PRIMARY KEY)");
    const insert = sql.prepare("INSERT INTO receipts VALUES (?)");
    const read = () => queue.run(() => insert.run("pull").changes);
    const pending = read();
    const fail = () => { throw Error("directory unavailable"); };
    sync.mockImplementationOnce(fail).mockImplementationOnce(fail);
    expect(() => receiptTransaction(sql, () => {
      insert.run("upload");
      receiptWritten(sql);
    })).toThrow("directory unavailable");
    await expect(pending).rejects.toThrow("directory unavailable");
    expect(sql.prepare("SELECT id FROM receipts").pluck().all()).toEqual(["upload"]);
    expect(await read()).toBe(1);
  } finally { sync.mockRestore(); ctx.cleanup(); }
});

test("only a slow commit lets a small backlog share more cheap reads without delaying a yield", async () => {
  const ctx = setup();
  const sql = ctx.db.db, queue = new DirectPulls(sql);
  let now = 0, costAtCommit = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => {
    // Advance only after SQLite actually commits the pending group.
    if (!sql.inTransaction && costAtCommit) { now += costAtCommit; costAtCommit = 0; }
    return now;
  });
  try {
    sql.exec("CREATE TEMP TABLE applied(n INTEGER PRIMARY KEY)");
    const insert = sql.prepare("INSERT INTO applied VALUES (?)");
    const count = sql.prepare("SELECT count(*) FROM applied").pluck();
    async function burst(cost: number) {
      sql.exec("DELETE FROM applied");
      const replies = Array.from({ length: 10 }, (_, n) => queue.run(() => {
        insert.run(n);
        now += cost;
        return n;
      }));
      await replies[0];
      const committed = count.get();
      expect(await Promise.all(replies)).toEqual(replies.map((_, n) => n));
      expect(count.get()).toBe(10);
      return committed;
    }
    expect(await burst(1)).toBe(6);
    await queue.run(() => { costAtCommit = 80; });
    expect(await burst(1)).toBe(10);
    expect(await burst(1)).toBe(6);
    await queue.run(() => { costAtCommit = 80; });
    expect(await burst(8)).toBe(4);
  } finally { clock.mockRestore(); ctx.cleanup(); }
});

test("a slow first pull yields to a device change before a backlog resumes in order", async () => {
  const ctx = setup();
  let current = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(() => current);
  try {
    const sql = ctx.db.db;
    const queue = new DirectPulls(sql);
    sql.exec(`CREATE TEMP TABLE visits(n INTEGER);
      CREATE TEMP TABLE devices_for_test(allowed INTEGER);
      INSERT INTO devices_for_test VALUES (1)`);
    const log = sql.prepare("INSERT INTO visits VALUES (?)");
    const access = sql.prepare("SELECT allowed FROM devices_for_test").pluck();
    const calls: number[] = [];
    const requests = Array.from({ length: 64 }, (_, n) => queue.run(() => {
      calls.push(n);
      log.run(n);
      if (n === 0) current += 75;
      if (n % 2 && !access.get()) throw unpaired();
      return n;
    }));
    const settled = Promise.allSettled(requests);
    expect(await requests[0]).toBe(0);
    expect(calls).toEqual([0]);
    sql.exec("UPDATE devices_for_test SET allowed=0");
    const results = await settled;
    expect(calls).toEqual(requests.map((_, n) => n));
    expect(sql.prepare("SELECT n FROM visits ORDER BY rowid").pluck().all()).toEqual(calls.filter(n => n % 2 === 0));
    for (const [n, result] of results.entries()) {
      if (n % 2) expect(result).toMatchObject({ status: "rejected", reason: { status: 401 } });
      else expect(result).toEqual({ status: "fulfilled", value: n });
    }
  } finally { clock.mockRestore(); ctx.cleanup(); }
});

test("a deep backlog shares commits but can discard a whole group and continue in order", async () => {
  const ctx = setup();
  const clock = spyOn(performance, "now").mockReturnValue(100);
  try {
    const sql = ctx.db.db, queue = new DirectPulls(sql);
    sql.exec('CREATE TEMP TABLE applied(n INTEGER PRIMARY KEY)');
    const record = sql.prepare("INSERT INTO applied VALUES (?)");
    const entered: number[] = [];
    const requests = Array.from({ length: 64 }, (_, n) => queue.run(() => {
      entered.push(n);
      record.run(n);
      if (n === 13) throw Error("storage unavailable");
      return n;
    }));
    const results = await Promise.allSettled(requests);
    // No unexecuted member of the failed group can report success. Later
    // groups must still run once, in order, using a fresh transaction.
    const resumed = results.findIndex(r => r.status === "fulfilled");
    expect(resumed).toBeGreaterThan(13);
    expect(resumed).toBeLessThan(requests.length);
    for (const r of results.slice(0, resumed)) expect(r).toMatchObject({ status: "rejected", reason: { message: "storage unavailable" } });
    const remaining = requests.map((_, i) => i).slice(resumed);
    expect(entered).toEqual([...Array.from({ length: 14 }, (_, i) => i), ...remaining]);
    expect(results.slice(resumed)).toEqual(remaining.map(value => ({ status: "fulfilled", value })));
    expect(sql.prepare("SELECT n FROM applied ORDER BY n").pluck().all()).toEqual(remaining);
  } finally { clock.mockRestore(); ctx.cleanup(); }
});
