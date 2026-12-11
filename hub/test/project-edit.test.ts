import { expect, test } from "bun:test";
import { DistillStore } from "../src/distill/store.ts";
import { projectStep, type LLM } from "../src/distill/run.ts";
import { createHandler } from "../src/server.ts";
import { localDateString } from "../src/local-date.ts";
import { fixture, setup } from "./helpers.ts";

function seed() {
  const ctx = setup(), store = new DistillStore(ctx.db), now = Date.now();
  store.upsertProject({ id: "plants", name: "苗圃", confirmed: 0,
    keys: { repos: ["/fixtures/plants"], hosts: [], chats: [] }, needs_regen: 1 });
  store.upsertProject({ id: "garden", name: "花园", confirmed: 1,
    keys: { repos: ["/fixtures/garden"], hosts: [], chats: [] } });
  store.upsertThread({ id: "labels", title: "核对标签", project_id: "plants", project_hint: "plants",
    domain: "work", status: "active", brief: "已经核对第一批标签", last_ms: now });
  const port = 50188, host = `127.0.0.1:${port}`;
  const handler = createHandler({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken,
    port, env: { RA_DATA_DIR: ctx.dir } });
  const http = (method: string, path: string, body?: unknown, agent = false) => handler(new Request(`http://${host}${path}`, {
    method, headers: { host, Authorization: `Bearer ${agent ? ctx.config.agentToken : ctx.config.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { ...ctx, store, now, http };
}

test("project rename validates, redacts, confirms and survives a project summarization round", async () => {
  const ctx = seed();
  try {
    const path = "/v1/projects/plants";
    for (const name of [null, 12, "", "   ", "甲".repeat(61), "苗\n圃", "苗\u0085圃"]) {
      expect((await ctx.http("PATCH", path, { name })).status).toBe(400);
    }
    expect((await ctx.http("PATCH", path, {})).status).toBe(400);
    expect((await ctx.http("PATCH", "/v1/projects/missing", { name: "苗圃" })).status).toBe(404);
    const secret = "sk-proj-" + "aB3_".repeat(12);
    const redacted = await ctx.http("PATCH", path, { name: secret });
    expect(redacted.status).toBe(200);
    expect(await redacted.text()).not.toContain(secret);
    expect(ctx.store.project("plants")!.name).toContain("OpenAI");
    ctx.store.createPending({ id: "example", kind: "project", payload: { project_id: "plants" }, created_at: new Date(ctx.now).toISOString() });
    const name = "春季苗圃";
    const renamed = await ctx.http("PATCH", path, { name: `  ${name}  ` });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ id: "plants", name, confirmed: 1, thread_count: 1 });
    expect(ctx.store.pending()).toEqual([]);

    const llm: LLM = { async complete<T>(req: Parameters<LLM["complete"]>[0]) {
      const data = req.task === "project"
        ? { goal: "整理苗圃", status: "已更新标签", people: [], resolutions: [] }
        : { brief: "标签已更新" };
      return { ok: true, data: data as T, ms: 1 };
    } };
    expect(await projectStep({ db: ctx.db, llm }, ctx.store, ctx.now + 1)).toMatchObject({ updated: 1, failed: 0 });
    expect(ctx.store.project("plants")).toMatchObject({ name, brief: "标签已更新", confirmed: 1 });
  } finally { ctx.cleanup(); }
});

test("project merge transfers assigned records and saved timeline activity to the destination", async () => {
  const ctx = seed();
  try {
    const path = "/v1/projects/plants/merge";
    for (const target of [undefined, null, 1, "plants", "missing", "../garden"]) {
      expect((await ctx.http("POST", path, { target })).status).toBe(400);
    }
    const stamp = new Date(ctx.now).toISOString(), date = localDateString(ctx.now);
    const rec = fixture({ source: "manual.note", t_start: stamp, title: "核对标签" });
    expect(ctx.db.ingest([rec]).accepted).toBe(1);
    ctx.store.createFrame({ id: "frame-labels", key: "fixture:labels", record_ids: [rec.id],
      t_start_ms: ctx.now, t_end_ms: ctx.now, chars: rec.body.length, private: 0, status: "new" });
    ctx.store.assign("frame-labels", "labels", "user", 1);
    ctx.store.upsertDay({ date, detail: { items: [{
      id: "segment:example", title: rec.title, description: rec.body, t_start: stamp, t_end: stamp,
      active_seconds: 0, apps: [], sources: [rec.source], project_id: "plants", record_ids: [rec.id], evidence: [],
    }] } });
    const response = await ctx.http("POST", path, { target: "garden" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "garden", name: "花园", thread_count: 1,
      keys: { repos: ["/fixtures/garden", "/fixtures/plants"] } });
    expect(ctx.store.project("plants")).toBeNull();
    expect(await (await ctx.http("GET", "/v1/projects/garden?level=evidence")).json()).toMatchObject({ records: [{ id: rec.id }] });
    expect(await (await ctx.http("GET", "/v1/timeline?project_id=garden")).json()).toMatchObject({
      days: [{ date, items: [{ project_id: "garden", record_ids: [rec.id] }] }],
    });
    expect(await (await ctx.http("GET", "/v1/timeline?project_id=plants")).json()).toMatchObject({ days: [] });
  } finally { ctx.cleanup(); }
});

test("thread status accepts only the supported changes and can restore an active task", async () => {
  const ctx = seed();
  try {
    const path = "/v1/threads/labels";
    for (const status of [undefined, null, ["done"], "", "paused", "archived", "DONE"]) {
      expect((await ctx.http("PATCH", path, { status })).status).toBe(400);
    }
    expect((await ctx.http("PATCH", "/v1/threads/missing", { status: "done" })).status).toBe(404);
    expect((await ctx.http("PATCH", path, { status: "done" }, true)).status).toBe(403);
    expect((await ctx.http("PATCH", "/v1/projects/plants", { name: "花苗" }, true)).status).toBe(403);
    expect((await ctx.http("POST", "/v1/projects/plants/merge", { target: "garden" }, true)).status).toBe(403);
    for (const status of ["done", "active", "abandoned", "active"]) {
      ctx.store.setState("now", { brief: "旧事项缓存", detail: { threads: [] }, updated_at: new Date(ctx.now).toISOString() });
      const response = await ctx.http("PATCH", path, { status });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: "labels", title: "核对标签", status, project_id: "plants" });
      expect(await (await ctx.http("GET", "/v1/now")).text()).not.toContain("旧事项缓存");
    }
  } finally { ctx.cleanup(); }
});
