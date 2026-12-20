import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { sourceHealth } from "../src/source-health.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.parse("2026-12-12T02:00:00+08:00");
const quietAntigravity = {
  kind: "quiet_source" as const, source: "antigravity.session", tool: "Antigravity", foreground_minutes: 30,
};

function screen(app: string, start: number, end: number, device = "mac") {
  return fixture({ device, kind: "span", t_start: toLocalIso(start), t_end: toLocalIso(end), context: { app } });
}

function wechat(count: number, at: number, method: "ax" | "ocr" | "file") {
  return Array.from({ length: count }, (_, i) => ({
    ...weChatMessage({ at: toLocalIso(at + i), body: `合成消息 ${method}-${i}`, occurrence: i }),
    capture: { method },
  }));
}

test("AI 会话没记到时，前台满 30 分钟才提示；没用过和只有 29 分钟的工具不提示", () => {
  const from = now - day;
  const records = [
    screen("com.google.antigravity", from - 12 * minute, from + 10 * minute),
    screen("com.google.antigravity", from + 5 * minute, from + 30 * minute),
    screen("com.openai.codex", now - 29 * minute, now + minute),
    screen("com.openai.codex", from - 5 * minute, from),
    fixture({ context: { app: "ai.opencode.desktop" }, t_start: toLocalIso(now - 2 * minute) }),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now)).toEqual({ issues: [quietAntigravity], wechat: { ax: 0, ocr: 0 } });
});

test("和不读会话的用法共用一个应用时不提示：只在 Claude 桌面应用里聊天不算漏记", () => {
  const records = [screen("com.anthropic.claudefordesktop", now - 90 * minute, now - 10 * minute)];
  expect(ctx.db.ingest(records).accepted).toBe(1);
  expect(sourceHealth(ctx.db, now).issues).toEqual([]);
});

test("长时间编辑代码不能证明使用过 AI 会话，办公助手仍可提示漏记", () => {
  const apps = ["com.todesktop.230313mzl4w4u92", "com.microsoft.VSCode", "cn.trae.app", "cn.qwenwork.desktop.mac"];
  ctx.db.ingest(apps.map(app => screen(app, now - 80 * minute, now - 10 * minute)));
  expect(sourceHealth(ctx.db, now).issues.map(x => x.source)).toEqual(["qwenwork.session"]);
});

test("T3 Code 里跑 Claude 或 Codex 时，记到它们的对话就不算 T3 漏记", () => {
  const records = [
    screen("com.t3tools.t3code", now - 90 * minute, now - 10 * minute),
    fixture({ source: "claude_code.session", source_ref: "fixture-t3-claude", t_start: toLocalIso(now - 30 * minute) }),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(2);
  expect(sourceHealth(ctx.db, now).issues).toEqual([]);
});

test("T3 Code 用满 30 分钟却一条 AI 对话都没有时提示", () => {
  expect(ctx.db.ingest([screen("com.t3tools.t3code", now - 90 * minute, now - 10 * minute)]).accepted).toBe(1);
  expect(sourceHealth(ctx.db, now).issues).toEqual([
    { kind: "quiet_source", source: "t3_code.session", tool: "T3 Code", foreground_minutes: 80 },
  ]);
});

test("同一设备的会话可以稍晚到达，状态缓存 5 分钟后更新", () => {
  const usage = screen("com.google.antigravity", now - 45 * minute, now - 15 * minute);
  const oldSession = fixture({ source: "antigravity.session", source_ref: "fixture-old", t_start: toLocalIso(now - day - 1) });
  expect(ctx.db.ingest([usage, oldSession]).accepted).toBe(2);
  expect(sourceHealth(ctx.db, now).issues).toEqual([quietAntigravity]);

  expect(ctx.db.ingest([fixture({ source: "antigravity.session", source_ref: "fixture-recent", t_start: toLocalIso(now - 11 * minute) })]).accepted).toBe(1);
  expect(sourceHealth(ctx.db, now + 5 * minute - 1).issues).toEqual([quietAntigravity]);
  expect(sourceHealth(ctx.db, now + 5 * minute).issues).toEqual([]);
});

test("另一台设备的成功和同台较早的成功都不能掩盖之后漏记，前台时长也不跨设备相加", () => {
  const other = "mac-bbbbbbbb";
  const records = [
    screen("com.google.antigravity", now - 150 * minute, now - 95 * minute),
    screen("com.google.antigravity", now - 45 * minute, now - 15 * minute),
    screen("com.google.antigravity", now - 45 * minute, now - 15 * minute, other),
    screen("com.openai.codex", now - 80 * minute, now - 60 * minute),
    screen("com.openai.codex", now - 60 * minute, now - 40 * minute, other),
    fixture({ source: "antigravity.session", source_ref: "prior", t_start: toLocalIso(now - 130 * minute) }),
    fixture({ source: "antigravity.session", device: other, source_ref: "elsewhere", t_start: toLocalIso(now - 32 * minute) }),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now, other).issues).toEqual([]);
  expect(sourceHealth(ctx.db, now, "mac").issues).toEqual([quietAntigravity]);
  expect(sourceHealth(ctx.db, now).issues).toEqual([quietAntigravity]);
});

test("最近一次采集尚有余量，跨日开始的会话按覆盖时段计入", () => {
  const records = [
    screen("com.google.antigravity", now - day, now - day + 60 * minute),
    screen("com.google.antigravity", now - 30 * minute, now),
    fixture({ source: "antigravity.session", source_ref: "span", kind: "span",
      t_start: toLocalIso(now - day - 20 * minute), t_end: toLocalIso(now - day + 10 * minute) }),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now).issues).toEqual([]);
  expect(sourceHealth(ctx.db, now + 5 * minute).issues).toEqual([quietAntigravity]);
});

test("微信只比较同一台设备的读取方式，另一台仍能直接读取也提示", () => {
  const other = "mac-bbbbbbbb";
  const records = [...wechat(20, now - minute, "ocr"), ...wechat(3, now - 2 * day, "ax"),
    ...wechat(2, now - 2 * minute, "ax").map(r => ({ ...r, device: other }))];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now, other)).toEqual({ issues: [], wechat: { ax: 2, ocr: 0 } });
  expect(sourceHealth(ctx.db, now, "mac")).toEqual({
    issues: [{ kind: "wechat_ocr_only", source: "mac.wechat" }], wechat: { ax: 0, ocr: 20 },
  });
});

test("微信近期全靠截图认字且历史直接读取超过半数时提示", () => {
  const from = now - day;
  const records = [
    ...wechat(20, from, "ocr"),
    ...wechat(1, now - minute, "file"),
    ...wechat(3, from - 2 * day, "ocr"),
    ...wechat(4, from - 7 * day, "ax"),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now)).toEqual({
    issues: [{ kind: "wechat_ocr_only", source: "mac.wechat" }], wechat: { ax: 0, ocr: 20 },
  });
});

test.each([
  { currentAX: 0, currentOCR: 20, oldAX: 0 },
  { currentAX: 0, currentOCR: 20, oldAX: 2 },
  { currentAX: 0, currentOCR: 19, oldAX: 3 },
  { currentAX: 1, currentOCR: 20, oldAX: 3 },
])("微信只在近期至少 20 条自动读取全靠截图、历史偏向直接读时才提示 %#", ({ currentAX, currentOCR, oldAX }) => {
  const records = [
    ...wechat(currentAX, now - minute, "ax"),
    ...wechat(currentOCR, now - minute, "ocr"),
    ...wechat(1, now - minute, "file"),
    ...wechat(oldAX, now - 2 * day, "ax"),
    ...wechat(2, now - 2 * day, "ocr"),
    ...wechat(4, now - 9 * day, "ax"),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now)).toEqual({ issues: [], wechat: { ax: currentAX, ocr: currentOCR } });
});

test("WorkBuddy 桌面版长时间在前台却没有问答时提示，收到同机问答后消退", () => {
  ctx.db.ingest([screen("com.tencent.workbuddy.mac", now - 65 * minute, now - 10 * minute)]);
  expect(sourceHealth(ctx.db, now).issues).toEqual([
    { kind: "quiet_source", source: "workbuddy.session", tool: "WorkBuddy", foreground_minutes: 55 },
  ]);
  ctx.db.ingest([fixture({ device: "mac", source: "workbuddy.session", source_ref: "fixture-workbuddy", t_start: toLocalIso(now - 20 * minute) })]);
  expect(sourceHealth(ctx.db, now + 5 * minute).issues).toEqual([]);
});

test.each([
  ["workbuddy.exe", "workbuddy.session", "WorkBuddy"],
  ["qwenwork.exe", "qwenwork.session", "千问办公"],
  ["doubaowork.exe", "doubaowork.session", "豆包工作"],
  ["codex.exe", "codex.session", "Codex"],
] as const)("a quiet Windows %s is reported until sessions arrive from the same PC", (app, source, tool) => {
  const device = "win-aaaaaaaa";
  const record = { ...screen(app, now - 65 * minute, now - 10 * minute, device), source: "windows.screen" };
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  expect(sourceHealth(ctx.db, now, device).issues).toEqual([
    { kind: "quiet_source", source, tool, foreground_minutes: 55 },
  ]);
  ctx.db.ingest([fixture({ device, source, source_ref: "fixture-windows", t_start: toLocalIso(now - 20 * minute) })]);
  expect(sourceHealth(ctx.db, now + 5 * minute, device).issues).toEqual([]);
});

test("Windows attention follows the device and skips executables shared with chat", () => {
  const device = "win-aaaaaaaa";
  const records = [
    ...["t3 code.exe", "t3 code (nightly).exe", "claude.exe", "chatgpt.exe", "cursor.exe"].map(
      app => ({ ...screen(app, now - 50 * minute, now - 20 * minute, device), source: "windows.screen" })),
    { ...screen("t3 code (nightly).exe", now - 50 * minute, now - 20 * minute, "win-bbbbbbbb"), source: "windows.screen" },
    fixture({ device: "win-bbbbbbbb", source: "codex.session", source_ref: "desktop-fixture", t_start: toLocalIso(now - 30 * minute) }),
    ...wechat(20, now - minute, "ocr").map(record => ({ ...record, device, source: "windows.wechat" })),
    ...wechat(3, now - 2 * day, "ax"),
  ];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(sourceHealth(ctx.db, now, device)).toEqual({
    issues: [{ kind: "quiet_source", source: "t3_code.session", tool: "T3 Code", foreground_minutes: 30 }],
    wechat: { ax: 0, ocr: 20 },
  });
  expect(sourceHealth(ctx.db, now, "win-bbbbbbbb").issues).toEqual([]);
});
