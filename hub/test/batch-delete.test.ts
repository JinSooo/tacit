import { expect, spyOn, test } from "bun:test";
import { DistillStore } from "../src/distill/store.ts";
import { startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";
import { toLocalIso } from "../../packages/record/index.ts";

test("recent deletion seeks both bounds and preserves the overlap rules at the millisecond edges", () => {
  const ctx = setup();
  try {
    const end = Date.parse("2026-06-18T16:00:00Z"), start = end - 15 * 60_000;
    const at = (ms: number) => new Date(ms).toISOString();
    const span = (from: number, to: string) => fixture({ kind: "span", t_start: at(from), t_end: to });
    const removed = [fixture({ t_start: at(start) }), fixture({ t_start: at(end) }),
      span(start - 1000, "2026-06-18T17:45:00.001+02:00")];
    const kept = [span(start - 1000, "2026-06-18T17:45:00.000+02:00"), fixture({ t_start: at(start - 1) }),
      span(end + 1, at(end + 1000))];
    expect(ctx.db.ingest([...removed, ...kept]).accepted).toBe(6);
    const prepare = spyOn(ctx.db.db, "prepare");
    let preview, selectionSQL;
    try {
      preview = ctx.db.previewRecentDeletion(15, end);
      selectionSQL = prepare.mock.calls.find(([sql]) => sql.includes("julianday(t_end)"))?.[0];
    } finally { prepare.mockRestore(); }
    expect(preview.count).toBe(3);
    expect(selectionSQL).toBeDefined();
    const plan = ctx.db.db.prepare<unknown[], { detail: string }>("EXPLAIN QUERY PLAN " + selectionSQL).all(start, end, at(start), start);
    const details = plan.map(row => row.detail).join("\n");
    expect(details).toMatch(/records_time \(t_start_ms>\? AND t_start_ms<\?\)/);
    expect(details).toMatch(/records_span_end \(<expr>>\?\)/);
    expect(ctx.db.forgetRecent(preview, end)).toEqual({ deleted: 3 });
    for (const r of removed) expect(ctx.db.get(r.id)).toBeNull();
    for (const r of kept) expect(ctx.db.get(r.id)).not.toBeNull();
  } finally { ctx.cleanup(); }
});

test("批量真删一次撤下派生内容，连带修正，保留其他记录并阻止重导入", async () => {
  const ctx = setup(), store = new DistillStore(ctx.db);
  const records = Array.from({length: 100}, (_, i) => fixture({source_ref: `bulk-${i}`}));
  const keep = fixture({body:"保留的记录"});
  ctx.db.ingest([...records, keep]);
  const correction = fixture({source:"manual.correction", corrects:records[0]!.id, capture:{method:"manual"}});
  ctx.db.ingest([correction]);
  store.upsertThread({id:"bulk", title:"待删除派生文字", brief:"待删除摘要", status:"active", needs_regen:0});
  store.createFrame({id:"bulk-frame", key:"bulk", record_ids:records.map(r=>r.id).concat(keep.id), t_start_ms:0,t_end_ms:1, chars:100,private:0,status:"new"});
  store.assign("bulk-frame","bulk","user",1);
  const before = store.getState<number>("content_revision") ?? 0;
  const server = startServer({db:ctx.db,token:ctx.config.token,agentToken:"limited",port:0});
  try {
    const call = (token:string, ids:unknown) => fetch(`http://127.0.0.1:${server.port}/v1/records`, {method:"DELETE",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({ids})});
    expect((await call("limited",records.map(r=>r.id))).status).toBe(403);
    expect((await call(ctx.config.token,[records[0]!.id,"bad"])).status).toBe(400);
    expect(ctx.db.get(records[0]!.id)).not.toBeNull();
    const result = await call(ctx.config.token,records.map(r=>r.id));
    expect(result.status).toBe(200); expect(await result.json()).toEqual({deleted:101});
    expect(ctx.db.get(correction.id)).toBeNull(); expect(ctx.db.get(keep.id)?.body).toBe(keep.body);
    expect(store.thread("bulk")?.brief).toBeNull();
    expect(store.frames()[0]?.record_ids).toEqual([keep.id]);
    expect(store.getState("content_revision")).toBe(before+1);
    expect(ctx.db.ingest([...records,correction]).duplicates).toBe(101);
    expect(ctx.db.db.pragma("integrity_check",{simple:true})).toBe("ok");
  } finally { await server.stop(true);ctx.cleanup(); }
});

test("最近范围通过真实 HTTP 预览后再删除，保留窗口外记录和旧记录的私密修正", async () => {
  const ctx = setup(), store = new DistillStore(ctx.db);
  const server = startServer({ db: ctx.db, token: ctx.config.token, agentToken: "synthetic-agent", port: 0 });
  const post = (path: string, body: unknown, token = ctx.config.token) => fetch(server.url.origin + path, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const preview = () => post("/v1/privacy/forget/preview", { minutes: 15 });
  const confirm = (p: { minutes: number; to: string; selection: string }) =>
    post("/v1/privacy/forget", { minutes: p.minutes, to: p.to, selection: p.selection });
  try {
    const time = (minutes: number) => toLocalIso(Date.now() + minutes * 60_000);
    const recent = fixture({ t_start: time(-2), body: "合成紫色步道标牌" });
    const spanning = fixture({ kind: "span", t_start: time(-55), t_end: time(-8) });
    const old = fixture({ t_start: time(-30) }), future = fixture({ t_start: time(25) });
    const oldPrivate = fixture({ source: "manual.correction", corrects: old.id, sensitivity: "private", t_start: time(-3) });
    const correction = fixture({ source: "manual.correction", corrects: recent.id, t_start: time(5) });
    const records = [recent, spanning, old, future, oldPrivate, correction];
    expect((await (await post("/v1/ingest", { device: "mac", records })).json()).accepted).toBe(6);
    store.upsertThread({ id: "trail", title: "步道", brief: "合成步道摘要", status: "active", needs_regen: 0 });
    store.createFrame({ id: "trail-frame", key: "trail", record_ids: [recent.id, old.id],
      t_start_ms: 0, t_end_ms: 1, chars: 1, private: 0, status: "new" });
    store.assign("trail-frame", "trail", "user", 1);
    for (const path of ["/v1/privacy/forget/preview", "/v1/privacy/forget"]) {
      expect((await post(path, { minutes: 15 }, "synthetic-agent")).status).toBe(403);
    }
    for (const minutes of [0, 1441, 1.5, "15"]) expect((await post("/v1/privacy/forget/preview", { minutes })).status).toBe(400);
    expect((await post("/v1/privacy/forget", { minutes: 15 })).status).toBe(400);
    const first = await (await preview()).json();
    expect(first.count).toBe(3);
    expect(Date.parse(first.to) - Date.parse(first.from)).toBe(15 * 60_000);
    expect(store.thread("trail")?.brief).toBe("合成步道摘要");
    const extra = fixture({ source: "manual.correction", corrects: recent.id, t_start: time(10) });
    expect(ctx.db.ingest([extra]).accepted).toBe(1);
    expect((await confirm(first)).status).toBe(409);
    expect(ctx.db.get(recent.id)?.body).toBe(recent.body);
    const final = await (await preview()).json();
    expect(final.count).toBe(4);
    const afterPreview = fixture({ t_start: toLocalIso(Date.parse(final.to) + 1000) });
    expect(ctx.db.ingest([afterPreview]).accepted).toBe(1);
    expect(await (await confirm(final)).json()).toEqual({ deleted: 4 });
    expect((await confirm(final)).status).toBe(409);
    expect(ctx.db.ingest([recent, spanning, correction, extra]).duplicates).toBe(4);
    for (const r of [old, future, oldPrivate, afterPreview]) expect(ctx.db.get(r.id)).not.toBeNull();
    expect(ctx.db.effective(old.id)?.sensitivity).toBe("private");
    expect(store.thread("trail")?.brief).toBeNull();
    expect(store.frames()[0]?.record_ids).toEqual([old.id]);
    expect(ctx.db.list(new URLSearchParams({ q: "紫色步道" })).records).toEqual([]);
  } finally { await server.stop(true); ctx.cleanup(); }
});
