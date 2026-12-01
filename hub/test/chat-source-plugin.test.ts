import { expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RecordV1 } from "../../packages/record/index.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { PluginManager, pluginSource } from "../src/plugin-manager.ts";
import { startServer } from "../src/server.ts";
import { setup } from "./helpers.ts";

test.skipIf(process.platform !== "darwin")("a local chat plugin imports incrementally and links its timeline conversation to both speakers' messages", async () => {
  const ctx = setup();
  const folder = mkdtempSync(join(tmpdir(), "tacit-chat-export-"));
  const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0 });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const directory = join(folder, "my-plugin");
    cpSync(resolve(import.meta.dir, "../../examples/chat-export-plugin"), directory, { recursive: true });
    const manager = new PluginManager(ctx.dir);
    const preview = await manager.prepare(directory);
    const file = join(folder, "messages.jsonl");
    const now = Date.now();
    const start = localDayStartAt(now);
    const chat = "合成灯塔展览";
    const firstMessageTime = new Date(start + 8 * 3_600_000).toISOString().replace(".000Z", ".0000000000+08:00");
    const messages = [
      { message_id: "m1", time: firstMessageTime, sender: "我", from_me: 1, text: "蓝色展板已经挂好，可以验收。" },
      { message_id: "m2", time: new Date(Math.min(start + 1000, now)).toISOString(), sender: "林舟", from_me: 0, text: "我刚检查过蓝色展板，位置合适。" },
      { message_id: "m3", time: new Date(Math.min(start + 2000, now)).toISOString(), sender: "林舟", from_me: 0, text: "灯塔海报也已印好。" },
    ];
    const lines = messages.map(message => JSON.stringify({ chat_id: "lighthouse", chat, group: 1, ...message }) + "\n");
    writeFileSync(file, "\uFEFF" + lines.slice(0, 2).join(""));
    const { manifest } = manager.install(preview.ticket, { path: file });

    async function run(...args: string[]) {
      const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli.ts"),
        "plugin-run", manifest.id, "--hub", origin, ...args], {
        env: { PATH: process.env.PATH, RA_DATA_DIR: ctx.dir }, stdout: "pipe", stderr: "pipe",
      });
      const [output, error, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ status, error, failure: status ? output : undefined }).toEqual({ status: 0, error: "", failure: undefined });
      const result = JSON.parse(output);
      expect(result).toMatchObject({ rejected: 0, protocolErrors: 0, stateWritten: true });
      return result;
    }
    expect(await run()).toMatchObject({ accepted: 2, duplicates: 0 });
    expect(await run()).toMatchObject({ accepted: 0, duplicates: 0 });
    appendFileSync(file, lines[2]!);
    expect(await run()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await run("--since", new Date(start).toISOString())).toMatchObject({ accepted: 0, duplicates: 3 });

    async function get(path: string) {
      const response = await fetch(origin + path, { headers: { authorization: `Bearer ${ctx.config.token}` } });
      expect(response.status).toBe(200);
      return response.json();
    }
    const search = await get("/v1/records?" + new URLSearchParams({ q: "蓝色展板", body: "1" }));
    expect(search.records.map((record: RecordV1) => record.body).sort()).toEqual(messages.slice(0, 2).map(m => m.text).sort());
    const day = await get("/v1/days/" + localDateString(now));
    expect(day.drafts).toHaveLength(1);
    const [draft] = day.drafts;
    expect(draft).toMatchObject({ title: chat, sources: [pluginSource(manifest.id)] });
    expect(draft.excerpt).toContain("蓝色展板已经挂好");
    expect(draft.record_ids).toHaveLength(3);
    const records: RecordV1[] = await Promise.all(draft.record_ids.map((id: string) => get("/v1/records/" + id)));
    for (const message of messages) {
      expect(records.find(record => record.body === message.text)).toMatchObject({
        context: { chat, extra: { from_me: message.from_me, sender: message.sender } },
        t_start: new Date(message.time).toISOString(),
        source_ref: `chat:lighthouse:${message.message_id}`,
      });
    }
  } finally {
    await server.stop(true);
    ctx.cleanup();
    rmSync(folder, { recursive: true, force: true });
  }
}, 15_000);
