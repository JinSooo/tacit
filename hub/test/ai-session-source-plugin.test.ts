import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { PluginManager, pluginSource } from "../src/plugin-manager.ts";
import { startServer } from "../src/server.ts";
import { setup } from "./helpers.ts";

test.skipIf(process.platform !== "darwin")("the example installs, imports appended AI batches, and preserves manifest names and keys on replay", async () => {
  const ctx = setup();
  const folder = mkdtempSync(join(tmpdir(), "tacit-ai-export-"));
  const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0 });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const directory = resolve(import.meta.dir, "../../examples/ai-session-plugin");
    const installation = join(folder, "plugin-host");
    const manager = new PluginManager(installation);
    const preview = await manager.prepare(directory);
    const file = join(folder, "sessions.jsonl");
    const generate = (...args: string[]) => {
      const child = Bun.spawnSync([process.execPath, "--no-env-file", join(directory, "sample.mjs"), ...args]);
      expect(child.exitCode).toBe(0);
      return child.stdout.toString();
    };
    const first = generate();
    writeFileSync(file, first);
    const { manifest } = manager.install(preview.ticket, { path: file });
    writeFileSync(join(installation, "token"), ctx.config.token);

    async function run(...args: string[]) {
      const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli.ts"),
        "plugin-run", manifest.id, "--hub", origin, ...args], {
        env: { PATH: process.env.PATH, RA_DATA_DIR: installation }, stdout: "pipe", stderr: "pipe",
      });
      const [output, error, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ status, error, failure: status ? output : undefined }).toEqual({ status: 0, error: "", failure: undefined });
      const result = JSON.parse(output);
      expect(result).toMatchObject({ rejected: 0, protocolErrors: 0, stateWritten: true });
      return result;
    }

    expect(await run()).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(await run()).toMatchObject({ accepted: 0, duplicates: 0 });
    appendFileSync(file, generate("--append"));
    expect(await run()).toMatchObject({ accepted: 1, duplicates: 0 });
    const start = localDayStartAt(Date.parse(JSON.parse(first).t_start));
    expect(await run("--since", new Date(start).toISOString())).toMatchObject({ accepted: 0, duplicates: 2 });

    async function get(path: string, params?: Record<string, string>) {
      const url = new URL(path, origin);
      url.search = new URLSearchParams(params).toString();
      const response = await fetch(url, { headers: { authorization: `Bearer ${ctx.config.token}` } });
      expect(response.status).toBe(200);
      return response.json();
    }

    const source = pluginSource(manifest.id);
    const search = await get("/v1/agent/search", { tool: "codex", source, q: "蓝莓探针" });
    expect(search.records).toHaveLength(1);
    expect(search.records[0]).toMatchObject({ source, source_name: manifest.name, title: "月球温室种植计划" });
    const detail = await get("/v1/agent/get", { tool: "codex", id: search.records[0].id, level: "detail" });
    expect(detail.item).toMatchObject({ source_name: manifest.name, source_ref: "moon-garden#b1" });
    expect(detail.item.body).toContain("[我] 温室入口统一使用蓝莓探针");
    expect(detail.item.body).toContain("\n\n[AI] 已更新种植计划");
    const day = await get("/v1/days/" + localDateString(start));
    expect(day.drafts).toMatchObject([{ title: "月球温室种植计划", apps: [{ source, name: manifest.name }] }]);
    expect(day.drafts[0].record_ids).toHaveLength(2);
  } finally {
    await server.stop(true);
    ctx.cleanup();
    rmSync(folder, { recursive: true, force: true });
  }
}, 15_000);
