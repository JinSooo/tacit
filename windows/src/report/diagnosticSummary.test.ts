import { test, expect } from "bun:test";
import fixture from "../../../schema/fixtures/diagnostic-log-preview.json";
import { diagnosticSummary } from "./diagnosticSummary";

test("reload diagnostics show only known reasons with counts and local times, even offline", () => {
  const since = "2026-12-18T17:34:55+08:00",
    last = "2026-12-18T17:45:00+08:00";
  const entries = {
    "clear.sync_removed": { total: 6, peak: 3, last, title: "fictitious title" },
    "position.restore": { total: 0, peak: 0, last },
    "timeline.load": { total: 7, peak: 3, last: "fictitious time" },
    "fictitious location": { total: 2, peak: 1, last },
  };
  const report = (lang: "en" | "zh") => diagnosticSummary({ page_reloads: { since, entries } }, null, [], lang);
  expect(report("zh")).toContain(
    `主窗口重读（本次运行，自 ${since}）\nclear.sync_removed  6 次，最多一分钟 3 次，最近 ${last}`,
  );
  expect(report("en")).toContain(
    `Main window reloads (this run, since ${since})\nclear.sync_removed  6 times, at most 3 in a minute, last ${last}`,
  );
  expect(report("en")).not.toMatch(/position\.restore|timeline\.load|fictitious/);
  expect(diagnosticSummary({ page_reloads: { since, entries: {} } }, {}, [], "en")).not.toContain(
    "Main window reloads",
  );
});

const recording = {
  updated_at: "2026-01-01T10:01:00Z",
  waiting: 8,
  sent: 17,
  rejected: 1,
  dropped: 2,
  outbox_bytes: 2048,
  outbox_dropped: 6,
  save_error: "network",
  outbox_degraded: true,
  transcription: { pending: 3, failed: 1 },
};

test("offline diagnostics include local counters and grouped events", () => {
  const text = diagnosticSummary({ background_service: "db_key_missing", recording }, null, fixture.events, "en");
  expect(text).toContain("Background service unreachable");
  for (const line of [
    "Waiting to be saved  8",
    "Saved this session  17",
    "Rejected  1",
    "Discarded  2",
    "Pending upload size  2048 B",
    "Pending records discarded  6",
    "Save error category  Can't reach background service",
    "Awaiting transcription  3",
    "Transcription failed  1",
    "Pending uploads retried from memory  Yes",
  ])
    expect(text).toContain(line);
  expect(
    text
      ?.split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line)),
  ).toEqual(fixture.events);
});

test("preview keeps optional counters absent and filters personal fields from logs", () => {
  const logs = Object.values(fixture.logs)
    .slice(0, 3)
    .flatMap((rows) => rows.slice(Number(rows[0] === "this is not JSON")));
  const report = diagnosticSummary(
    { recording: { ...recording, transcription: null, outbox_degraded: false } },
    null,
    logs.map((row) => JSON.parse(row)),
    "zh",
  );
  for (const value of ["Fictional", "PrivateProject", "123456", "56789", "等待转写", "转写失败"]) {
    expect(report).not.toContain(value);
  }
  expect(report).toContain("拒收  1");
  expect(report).toContain("待发送记录仅在内存中重试  否");
});

test("English model cooldown lists a plain-language reason with the code", () => {
  const cooldown = { until: "2026-01-01T12:00:00Z", kind: "rate_limited" };
  const report = diagnosticSummary({}, { distill: { cooldown } }, [], "en");
  expect(report).toMatch(/Model retries  .* \(Rate limited \(rate_limited\)\)/);
  expect(report).not.toMatch(/[（）]/);
  expect(report).not.toContain("(budget)");
});

test("equal diagnostic events fold before the newest 30 are selected and raw error fields never enter the copy", () => {
  const summary = diagnosticSummary(
    {},
    { distill: { last_error: { error: "fictitiousToken" } } },
    [
      { at: "2026-01-01T10:00:00Z", step: "assign", category: "timeout", failed: 1, error: "Fixture private text" },
      { at: "2026-01-01T10:01:00Z", step: "assign", category: "timeout", failed: 1, error: "Fixture private title" },
      { at: "2026-01-01T10:02:00Z", step: "assign", category: "timeout", failed: 2, error: "Fixture private path" },
    ],
    "en",
  );
  expect(summary.match(/"code":"timeout"/g)).toHaveLength(2);
  expect(summary).toContain('"at":"2026-01-01T10:01:00Z","times":2');
  expect(summary).not.toContain("Fixture private");
  expect(summary).not.toContain("fictitiousToken");
});

test("diagnostics explain model failures and keep startup and setup status after the service recovers", () => {
  const at = "2026-01-01T10:01:00Z";
  const summary = diagnosticSummary(
    {
      startup_error: "db_open_failed",
      setup: { at, version: "4.5.6", build: "789", ok: false, reason: "database", exit_code: 2 },
      recording: { save_error: "outbox_quarantined", outbox_quarantined: 5 },
    },
    {
      source_health: { issues: [{}], wechat: { ax: 4, ocr: 2 } },
      distill: { last_error: { error: "auth:401" }, cooldown: { until: at, kind: "cli_missing" } },
    },
    [],
    "zh",
  );
  expect(summary).toContain("问题 1 项，微信直接读取 4 条，截图认字 2 条");
  expect(summary).toContain("最近模型错误  密钥无效（auth:401）");
  expect(summary).toContain("没找到命令行工具（cli_missing）");
  expect(summary).toContain("后台服务可达");
  expect(summary).toContain("启动错误类别  db_open_failed");
  expect(summary).toContain("后台准备");
  expect(summary).toContain("Tacit 版本  4.5.6");
  expect(summary).toContain("构建  789");
  expect(summary).toContain("准备失败类别  database");
  expect(summary).toContain("退出码  2");
  expect(summary).toContain("已隔离 5 条损坏的待发送记录。");
});
