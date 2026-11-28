import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConnectionPlan } from "../src/agents-install.ts";
import { DEFAULT_TIERS, saveConfig } from "../src/llm/config.ts";
import * as operations from "../src/file-operations.ts";
import { retryFileOperation, syncDirectory } from "../src/file-operations.ts";

test("directory syncing skips Windows and closes POSIX handles even when fsync fails", () => {
  const calls: string[] = [];
  const fs = {
    openSync: () => { calls.push("open"); return 42; },
    fsyncSync: (fd: number) => { calls.push(`fsync:${fd}`); throw new Error("fsync failed"); },
    closeSync: (fd: number) => { calls.push(`close:${fd}`); },
  };
  syncDirectory("data", "win32", fs);
  expect(calls).toEqual([]);
  expect(() => syncDirectory("data", "darwin", fs)).toThrow("fsync failed");
  expect(calls).toEqual(["open", "fsync:42", "close:42"]);
});

test("model and agent config saves recover from a temporary Windows sharing lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-config-lock-"));
  const model = join(dir, "models.json"), agent = join(dir, "settings.json");
  const attempts = new Map<string, number>();
  const replacement = spyOn(operations, "replaceFile").mockImplementation((from, to) => {
    retryFileOperation(() => {
      const n = (attempts.get(to) ?? 0) + 1;
      attempts.set(to, n);
      if (n === 1) throw Object.assign(new Error("synthetic sharing lock"), { code: "EPERM" });
      renameSync(from, to);
    }, "win32", () => {});
  });
  try {
    writeFileSync(model, "{}");
    writeFileSync(agent, "{}");
    await saveConfig(dir, DEFAULT_TIERS, { mode: "mac" });
    saveConnectionPlan({ file: agent, existed: true, before: "{}", after: '{"updated":true}' });
    expect(attempts.get(model)).toBe(2);
    expect(attempts.get(agent)).toBe(2);
    expect(JSON.parse(readFileSync(model, "utf8"))).toEqual({ tiers: DEFAULT_TIERS });
    expect(JSON.parse(readFileSync(agent, "utf8"))).toEqual({ updated: true });
    expect(readdirSync(dir).filter(name => /\.tmp$|\.ra-tmp-/.test(name))).toEqual([]);
  } finally {
    replacement.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows file operations retry sharing failures for a bounded time", () => {
  const busy = Object.assign(new Error(), { code: "EBUSY" });
  const denied = Object.assign(new Error(), { code: "EPERM" });
  const missing = Object.assign(new Error(), { code: "ENOENT" });
  const failures = [busy, denied];
  const delays: number[] = [];
  const wait = (ms: number) => { delays.push(ms); };
  expect(retryFileOperation(() => {
    const failure = failures.shift();
    if (failure) throw failure;
    return "renamed";
  }, "win32", wait)).toBe("renamed");
  expect(delays.splice(0)).toEqual([15, 30]);
  expect(() => retryFileOperation(() => { throw busy; }, "win32", wait)).toThrow(busy);
  expect(delays.splice(0)).toEqual([15, 30, 45, 60]);
  expect(() => retryFileOperation(() => { throw missing; }, "win32", wait)).toThrow(missing);
  expect(() => retryFileOperation(() => { throw busy; }, "darwin", wait)).toThrow(busy);
  expect(delays).toEqual([]);
});
