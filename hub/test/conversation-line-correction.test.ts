import { expect, test } from "bun:test";
import cases from "../../schema/fixtures/conversation-line-correction.json";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { correctionKey, replaceLine, type LineCorrection } from "../src/conversation-line-correction.ts";
import { conversationDetail, conversationsIn, saveSummary } from "../src/conversations.ts";
import { createHandler, startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

test("shared conversation line corrections count literal lines and Unicode code points", () => {
  for (const sample of cases) {
    const result = replaceLine({ id: sample.revision_id, body: sample.body }, sample, sample.new_text);
    expect<number>(result.status, sample.name).toBe(sample.status);
    if (result.status === 200) expect(result.body, sample.name).toBe(sample.result!);
    if (result.status === 409) expect(result.conflict, sample.name).toEqual({
      current_revision_id: sample.revision_id, current_text: sample.current_text ?? null,
    });
  }
});

const audio = (overrides: Partial<RecordV1> = {}) => fixture({
  source: "android.audio", device: "android-aaaaaaaa", source_ref: ulid(), capture: { method: "asr" },
  t_start: "2026-12-10T10:09:00+08:00", t_end: "2026-12-10T10:11:00+08:00", kind: "span",
  body: "[10:10:01] 我：找北辰码表\n[10:10:01] 对方 1：已经放在抽屉", ...overrides,
});
const correction = (root: RecordV1, meta: LineCorrection, body: string, overrides: Partial<RecordV1> = {}) => fixture({
  source: "manual.correction", corrects: root.id, capture: { method: "manual" }, body,
  t_start: "2026-12-10T10:12:00+08:00", context: { extra: { [correctionKey]: meta } }, ...overrides,
});

async function withLineCorrectionHTTP(run: (ctx: ReturnType<typeof setup>,
    send: (method: string, path: string, body?: unknown) => Promise<Response>) => Promise<void>) {
  const ctx = setup(), token = "fixture-admin";
  const server = startServer({ db: ctx.db, token, port: 0, lanPort: 0, env: { RA_DATA_DIR: ctx.dir } });
  const send = (method: string, path: string, body?: unknown) => fetch(new URL(path, server.url!), {
    method, headers: { authorization: "Bearer " + token }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try { await run(ctx, send); }
  finally { await server.stop(true); ctx.cleanup(); }
}

test("deleting an intermediate sentence version removes every dependent version and its original text", async () => {
  await withLineCorrectionHTTP(async ({ db }, send) => {
    const root = audio({ body: "我：白纸" });
    const first = correction(root, { expected_revision_id: root.id, line_index: 0, original_text: "白纸" }, "我：中间稿独有的纸舟");
    const second = correction(root, { expected_revision_id: first.id, line_index: 0, original_text: "中间稿独有的纸舟" }, "我：蜡笔");
    const third = correction(root, { expected_revision_id: second.id, line_index: 0, original_text: "蜡笔" }, "我：折纸");
    expect(await (await send("POST", "/v1/ingest", { device: root.device, records: [root] })).json()).toMatchObject({ accepted: 1 });
    for (const edit of [first, second, third]) {
      expect(await (await send("POST", "/v1/records", edit)).json()).toMatchObject({ accepted: 1 });
    }
    expect((await send("DELETE", "/v1/records/" + first.id)).status).toBe(200);
    const withdrawn = [];
    for (const id of [first.id, second.id, third.id]) withdrawn.push((await send("GET", "/v1/records/" + id)).status);
    expect(withdrawn).toEqual([404, 404, 404]);
    expect(await (await send("GET", "/v1/records/" + root.id)).text()).not.toContain("中间稿独有的纸舟");
    expect(db.effective(root.id)?.id).toBe(root.id);
    expect(db.db.prepare("SELECT id FROM tombstones ORDER BY id").all()).toEqual(
      [first.id, second.id, third.id].sort().map(id => ({ id })));
    expect(db.db.prepare("SELECT 1 FROM records WHERE instr(body,?) OR instr(context,?)")
      .all("中间稿独有的纸舟", "中间稿独有的纸舟")).toEqual([]);
  });
});

test("a sentence edit refreshes redactions on untouched legacy lines", async () => {
  await withLineCorrectionHTTP(async ({ db }, send) => {
    const root = audio({ body: "我：白纸\n对方 1：折纸" });
    const oldBody = "我：白纸\n对方 1：密码：12345678";
    expect(db.ingest([root]).accepted).toBe(1);
    db.db.prepare("UPDATE records SET body=? WHERE id=?").run(oldBody, root.id);
    const meta = { expected_revision_id: root.id, line_index: 0, original_text: "白纸" };
    const edit = correction(root, meta, oldBody.replace("白纸", "彩纸"));
    const attempt = await send("POST", "/v1/records", edit);
    expect(attempt.status).toBe(200);
    expect(await attempt.json()).toMatchObject({ accepted: 1 });
    expect(db.stored(edit.id)?.body).toBe("我：彩纸\n对方 1：密码：[已脱敏:密码]");
    expect(conversationDetail(db, root.id).records[0]?.line_corrections).toEqual([{ line_index: 0, original_text: "白纸" }]);

    const phoneRoot = audio({ body: root.body });
    expect(db.ingest([phoneRoot], phoneRoot.device).accepted).toBe(1);
    db.db.prepare("UPDATE records SET body=? WHERE id=?").run(oldBody, phoneRoot.id);
    const phoneEdit = correction(phoneRoot, { ...meta, expected_revision_id: phoneRoot.id },
      "我：彩纸\n对方 1：密码：[已脱敏]", { device: phoneRoot.device });
    expect(db.ingest([phoneEdit], phoneRoot.device).accepted).toBe(1);
    expect(db.stored(phoneEdit.id)?.body).toBe(phoneEdit.body);
    expect(conversationDetail(db, phoneRoot.id).records.find(record => record.id === phoneRoot.id)?.line_corrections)
      .toEqual([{ line_index: 0, original_text: "白纸" }]);
  });
});

test("HTTP correction keeps immutable versions and withdraws summaries; rejected writes leave no rows", async () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const token = "fixture-admin";
    const handle = createHandler({ db, token, port: 8123, env: { RA_DATA_DIR: ctx.dir } });
    const send = (method: string, path: string, body?: unknown) => handle(new Request("http://127.0.0.1:8123" + path, {
      method, headers: { host: "127.0.0.1:8123", authorization: "Bearer " + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const root = audio();
    const legacy = fixture({ source: "manual.correction", corrects: root.id, body: root.body,
      t_start: "2026-12-10T10:11:03+08:00" });
    const nested = { ...legacy, id: ulid(), corrects: legacy.id, t_start: "2026-12-10T10:11:04+08:00" };
    expect(db.ingest([root, legacy, nested]).accepted).toBe(3);
    const group = conversationsIn(db, Date.parse(root.t_start), Date.parse(root.t_end!))[0]!;
    saveSummary(db, group, { title: "北辰展台", summary: "检查纸鸢。", points: ["检查码表。"] });
    expect(conversationDetail(db, root.id).summary).toBe("检查纸鸢。");

    const meta = { expected_revision_id: nested.id, line_index: 0, original_text: "找北辰码表" };
    const first = correction(root, meta, root.body.replace("码表", "秒表"));
    const firstReply = await send("POST", "/v1/records", first);
    expect(firstReply.status).toBe(200);
    expect(await firstReply.json()).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    expect(await (await send("POST", "/v1/records", first)).json()).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
    const updated = conversationDetail(db, root.id);
    expect(updated.records[0]).toMatchObject({ revision_id: first.id, body: first.body,
      line_corrections: [{ line_index: 0, original_text: "找北辰码表" }] });
    expect(updated.turns.map(t => t.text)).toEqual(["找北辰秒表", "已经放在抽屉"]);
    expect(updated.summary).toBeNull();
    expect(updated.points).toEqual([]);
    expect(db.get(root.id)?.corrections.map(r => r.id)).toEqual([legacy.id, nested.id, first.id]);

    for (const stale of [meta, { ...meta, expected_revision_id: first.id }]) {
      const attempted = correction(root, stale, first.body.replace("秒表", "秒针"));
      const reply = await send("POST", "/v1/records", attempted);
      expect(reply.status).toBe(409);
      expect(await reply.json()).toMatchObject({ current_revision_id: first.id, current_text: "找北辰秒表" });
      expect(db.stored(attempted.id)).toBeNull();
    }
    for (const body of [first.body.replace("我：", "对方："), first.body.replace("已", "刚").replace("秒表", "秒针")]) {
      const invalid = correction(root, { ...meta, expected_revision_id: first.id, original_text: "找北辰秒表" }, body);
      expect((await send("POST", "/v1/records", invalid)).status).toBe(400);
      expect(db.stored(invalid.id)).toBeNull();
    }
    const invalidMeta = correction(root, { ...meta, line_index: -1 }, first.body);
    expect((await send("POST", "/v1/records", invalidMeta)).status).toBe(400);

    const second = correction(root, { expected_revision_id: first.id, line_index: 1, original_text: "已经放在抽屉" },
      first.body.replace("已经放在抽屉", "放在第二格"));
    expect((await send("POST", "/v1/records", second)).status).toBe(200);
    expect(conversationDetail(db, root.id).records[0]?.line_corrections).toEqual([
      { line_index: 1, original_text: "已经放在抽屉" }, { line_index: 0, original_text: "找北辰码表" },
    ]);
    expect((await send("DELETE", "/v1/records/" + root.id)).status).toBe(200);
    for (const id of [root.id, legacy.id, nested.id, first.id, second.id]) {
      expect((await send("GET", "/v1/records/" + id)).status).toBe(404);
      expect(db.db.prepare("SELECT 1 FROM tombstones WHERE id=?").get(id)).toBeTruthy();
    }
    const removed = correction(root, { ...meta, expected_revision_id: second.id }, second.body);
    const reply = await send("POST", "/v1/records", removed);
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({ current_revision_id: null, current_text: null });
  } finally {
    ctx.cleanup();
  }
});

test("phone may edit a Mac revision of its own root; another device and public transport cannot read conflicts", () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const root = audio();
    expect(db.ingest([root], root.device).accepted).toBe(1);
    const mac = correction(root, { expected_revision_id: root.id, line_index: 0, original_text: "找北辰码表" },
      root.body.replace("码表", "秒表"));
    expect(db.ingest([mac]).accepted).toBe(1);
    const edit = correction(root, { expected_revision_id: mac.id, line_index: 0, original_text: "找北辰秒表" },
      mac.body.replace("秒表", "标尺"), { device: root.device });
    const other = "android-bbbbbbbb";
    expect(db.ingest([{ ...edit, device: other }], other).rejected[0]).not.toHaveProperty("conflict");
    expect(db.ingest([edit], root.device).accepted).toBe(1);
    expect(db.effective(root.id)?.id).toBe(edit.id);
    const rootPrivate = audio({ sensitivity: "private" });
    expect(db.ingest([rootPrivate]).accepted).toBe(1);
    const invalid = correction(rootPrivate, { expected_revision_id: root.id, line_index: 0, original_text: "不匹配" }, edit.body);
    const publicFailure = db.ingest([invalid], undefined, undefined, { publicLineCorrections: true }).rejected[0];
    expect(publicFailure).toMatchObject({ status: 403 });
    expect(publicFailure).not.toHaveProperty("conflict");
    const direct = correction(rootPrivate, { expected_revision_id: rootPrivate.id, line_index: 0, original_text: "找北辰码表" }, mac.body);
    expect(db.ingest([direct]).accepted).toBe(1);
    expect(db.effective(rootPrivate.id)?.sensitivity).toBe("private");
  } finally {
    ctx.cleanup();
  }
});
