import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserSource, WINDOWS_BROWSER_SOURCE, WINDOWS_SCREEN_SOURCE } from "../../packages/record/desktop-sources.ts";
import { toLocalIso } from "../../packages/record/index.ts";
import { frameKey, sliceFrames } from "../src/distill/frames.ts";
import { frameView } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { pluginRecordPolicy } from "../src/plugin-policy.ts";
import { runPlugin } from "../src/run-plugin.ts";
import { createHandler } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

const device = "win-fixture";
const screen = () => fixture({
  device, source: WINDOWS_SCREEN_SOURCE, title: "合成工作窗口", context: { app: "notepad.exe", window: "合成工作窗口" },
});
const browser = () => fixture({
  device, source: WINDOWS_BROWSER_SOURCE, source_ref: "Chrome:Default:42",
  context: { app: "chrome.exe", url: "https://synthetic.example/visit" },
});

test("本机 /v1/ingest 接收 Windows 骨架，浏览器要求稳定键并能安全重读", async () => {
  const ctx = setup();
  try {
    const handler = createHandler({ db: ctx.db, token: ctx.config.token, port: 12345 });
    const ingest = async (records: unknown[]) => {
      const response = await handler(new Request("http://127.0.0.1:12345/v1/ingest", {
        method: "POST", headers: { host: "127.0.0.1:12345", authorization: "Bearer " + ctx.config.token, "content-type": "application/json" },
        body: JSON.stringify({ device, records }),
      }));
      expect(response.status).toBe(200);
      return response.json();
    };
    const window = screen(), visit = browser();
    expect(await ingest([window, { ...visit, source_ref: null }, visit])).toMatchObject({
      accepted: 2, rejected: [{ index: 1, errors: [expect.stringContaining("/source_ref")] }],
    });
    expect(await ingest([browser()])).toMatchObject({ accepted: 0, duplicates: 1, rejected: [] });
    const other = { ...screen(), source: "windows.unrecognized" };
    expect(ctx.db.ingest([other], device, "windows")).toMatchObject({ accepted: 0, rejected: [{ index: 0 }] });
    expect(ctx.db.ingest([window], device, "mac").rejected).toHaveLength(1);
    expect(ctx.db.ingest([window, visit], device, "windows")).toMatchObject({ accepted: 0, duplicates: 2, rejected: [] });
  } finally { ctx.cleanup(); }
});

test("Windows 骨架参与窗口切段与搜索排序，正文不交给整理模型", () => {
  const ctx = setup();
  try {
    const window = screen(), visit = browser();
    const start = Date.parse(window.t_start);
    const repeated = { ...screen(), t_start: toLocalIso(start + 30_000) };
    const note = fixture({ source: "manual.note", t_start: toLocalIso(start - 60_000) });
    expect(ctx.db.ingest([window, visit, repeated, note]).accepted).toBe(4);
    expect(frameKey(window)).toBe("window:notepad.exe:合成工作窗口");
    const segments = sliceFrames([window, visit, repeated], 0, start + 3_600_000).frames;
    expect(segments).toHaveLength(2);
    expect(segments.find(frame => frame.key.startsWith("window:"))?.record_ids).toEqual([window.id, repeated.id]);
    const store = new DistillStore(ctx.db);
    for (const [i, frame] of segments.entries()) {
      const view = frameView(store, { ...frame, id: "fixture-" + i }, { maxRecords: 10, excerpt: () => 1000 });
      expect(view.records.map(record => record.excerpt)).toEqual(frame.record_ids.map(() => ""));
    }
    const hits = ctx.db.list(new URLSearchParams({ q: "合成的测试内容" }), { prioritizeContent: true, collapseScreenMatches: true }).records;
    expect(hits[0]?.id).toBe(note.id);
    expect(hits.map(record => record.id)).toEqual(expect.arrayContaining([repeated.id, visit.id]));
    expect(hits).toHaveLength(3);
  } finally { ctx.cleanup(); }
});

test("run-plugin 只接收白名单内的 Windows 浏览器来源", async () => {
  const ctx = setup();
  try {
    const allowedSource = browserSource("win32"), visit = browser();
    const differentSource = { ...visit, source: browserSource("darwin") };
    expect(pluginRecordPolicy(visit, allowedSource)).toBe("allow");
    expect(pluginRecordPolicy(differentSource, allowedSource)).toBe("invalid");
    expect(pluginRecordPolicy({ ...visit, source_ref: null }, allowedSource)).toBe("invalid");
    const file = join(ctx.dir, "browser-fixture.ts");
    writeFileSync(file, [visit, differentSource].map(record =>
      "console.log(" + JSON.stringify(JSON.stringify({ type: "record", record })) + ");").join("\n"));
    expect(await runPlugin({
      db: ctx.db, dataDir: ctx.dir, name: "browser", device, allowedSource, command: [process.execPath, file],
    })).toMatchObject({ accepted: 1, rejected: 1, protocolErrors: 0 });
    expect(ctx.db.get(visit.id)?.source).toBe(WINDOWS_BROWSER_SOURCE);
  } finally { ctx.cleanup(); }
});
