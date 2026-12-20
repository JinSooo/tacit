import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toLocalIso, ulid } from "../../packages/record/index.ts";
import { WINDOWS_AUDIO_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import { AgentReads } from "../src/agent.ts";
import { conversationDetail } from "../src/conversations.ts";
import { conversationStep, type LLM } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { isLocalAudio } from "../src/record-sources.ts";
import { createHandler } from "../src/server.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

const device = "win-abcdefgh", otherPC = "win-hgfedcba";
const ended = Date.now() - 40 * 60_000;
let ctx: ReturnType<typeof setup>;
let call: (path: string, method?: string, body?: unknown) => Promise<Response>;

beforeEach(() => {
  ctx = setup();
  updateGeneral(ctx.db, { language: "zh" });
  writeFileSync(join(ctx.dir, "windows-device.json"), JSON.stringify({ device }));
  const handler = createHandler({ db: ctx.db, token: ctx.config.token, port: 47823, mode: "mac", settings: { dataDir: ctx.dir, env: {} } });
  call = async (path, method = "GET", body) => handler(new Request("http://127.0.0.1:47823" + path, {
    method, headers: { host: "127.0.0.1:47823", authorization: `Bearer ${ctx.config.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
});
afterEach(() => ctx.cleanup());

const talk = (owner: string) => fixture({
  source: WINDOWS_AUDIO_SOURCE, device: owner, source_ref: ulid(), kind: "span", title: "合成对话",
  t_start: toLocalIso(ended - 120_000), t_end: toLocalIso(ended), context: { app: null }, capture: { method: "asr" },
  body: `[${toLocalIso(ended - 120_000).slice(11, 19)}] 我：温室的浇水排班改到周三早上，${"请提前一天把新的排班表贴在门口，并通知大家。".repeat(14)}`,
});
const ingest = async (owner: string, records: unknown[]) => {
  const response = await call("/v1/ingest", "POST", { device: owner, records });
  expect(await response.json()).toMatchObject({ accepted: records.length, rejected: [] });
};

test("Windows 本机录音会写单场总结，不再一直停在没有总结", async () => {
  const own = talk(device);
  await ingest(device, [own]);
  expect(isLocalAudio(ctx.db, [own.id])).toBe(true);
  expect(conversationDetail(ctx.db, own.id).state).toBe("waiting");
  const llm: LLM = { async complete<T>() {
    return { ok: true, data: { title: "浇水排班", summary: "温室的浇水排班改到周三早上。", points: [] } as T, ms: 0 };
  } };
  expect(await conversationStep({ db: ctx.db, llm }, Date.now())).toMatchObject({ calls: 1, done: 1, pending: 0 });
  expect(conversationDetail(ctx.db, own.id)).toMatchObject({ state: "ready", title: "浇水排班" });
});

test("别的电脑送来的录音仍由那台电脑自己总结和重听", async () => {
  const foreign = talk(otherPC);
  await ingest(otherPC, [foreign]);
  expect(isLocalAudio(ctx.db, [foreign.id])).toBe(false);
  expect(conversationDetail(ctx.db, foreign.id).state).toBe("unavailable");
  const response = await call("/v1/audio/conversation-relisten/members", "POST", { record_id: foreign.id });
  expect(response.status).toBe(403);
});

test("只有这台电脑自己的设备号能拿到转写术语和重听能力", async () => {
  const sync = async (owner: string) => (await call(`/v1/audio/sync?device=${owner}&local_terms=1&conversation_relisten=1`)).json();
  expect(await sync(device)).toMatchObject({ transcription_terms: [], conversation_relisten: 1 });
  for (const owner of ["mac", otherPC]) {
    const reply = await sync(owner);
    expect(reply).not.toHaveProperty("transcription_terms");
    expect(reply).not.toHaveProperty("conversation_relisten");
  }
});

test("Windows 本机录音的重听结果会替换显示的文字，原文不变", async () => {
  const own = talk(device);
  await ingest(device, [own]);
  const members = await call("/v1/audio/conversation-relisten/members", "POST", { record_id: own.id });
  expect(members.status).toBe(200);
  const original = own.body.slice(own.body.indexOf("：") + 1);
  const response = await call("/v1/audio/conversation-relisten", "POST", {
    record_id: own.id, revision_id: own.id, batch_id: ulid(),
    lines: [{ line_index: 0, original_text: original, replacement: "温室改到周三早上浇水。" }],
  });
  expect(await response.json()).toEqual({ duplicate: false });
  const detail = conversationDetail(ctx.db, own.id);
  expect(detail.turns.map(turn => turn.text)).toEqual(["温室改到周三早上浇水。"]);
  expect(detail.records[0]?.body).toBe(own.body);
});

test("刚说完、还没整理的 Windows 微信和录音也算项目依据", () => {
  const store = new DistillStore(ctx.db);
  store.upsertProject({ id: "p", name: "合成苗圃", keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
  const said = talk(device);
  const chat = weChatMessage({ source: WINDOWS_WECHAT_SOURCE, device, at: toLocalIso(ended + 60_000), body: "排班表周二贴出来" });
  expect(ctx.db.ingest([said, chat]).accepted).toBe(2);
  store.upsertThread({ id: "t", title: "浇水排班", status: "active", domain: "work", project_id: "p", project_hint: "p",
    first_ms: ended, last_ms: ended, needs_regen: 1 });
  for (const [index, record] of [said, chat].entries()) {
    const frame = ulid(), at = Date.parse(record.t_start);
    store.createFrame({ id: frame, key: `fixture:${index}`, record_ids: [record.id], t_start_ms: at, t_end_ms: at,
      chars: record.body.length, private: 0, status: "new" });
    store.assign(frame, "t", "user", 1);
  }
  expect(new AgentReads(ctx.db).pendingProjectEvidence("p", Date.now()).map(row => row.id)).toEqual([chat.id, said.id]);
});
