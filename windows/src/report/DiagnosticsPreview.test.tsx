import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import fixture from "../../../schema/fixtures/diagnostic-log-preview.json";
import { api } from "../api";
import { byText, click, installDom, removeDom, render, settle } from "../testing";
import { DiagnosticsPreview, diagnosticSummary } from "./DiagnosticsPreview";

beforeAll(installDom);
afterAll(removeDom);

test("reload diagnostics show only known reasons with counts and local times, even offline", () => {
  const since = "2026-12-18T17:34:55+08:00", last = "2026-12-18T17:45:00+08:00";
  const entries = {
    "clear.sync_removed": { total: 6, peak: 3, last, title: "fictitious title" },
    "position.restore": { total: 0, peak: 0, last },
    "timeline.load": { total: 7, peak: 3, last: "fictitious time" },
    "fictitious location": { total: 2, peak: 1, last },
  };
  const report = (lang: "en" | "zh") => diagnosticSummary({ page_reloads: { since, entries } }, null, [], lang);
  expect(report("zh")).toContain(`主窗口重读（本次运行，自 ${since}）\nclear.sync_removed  6 次，最多一分钟 3 次，最近 ${last}`);
  expect(report("en")).toContain(`Main window reloads (this run, since ${since})\nclear.sync_removed  6 times, at most 3 in a minute, last ${last}`);
  expect(report("en")).not.toMatch(/position\.restore|timeline\.load|fictitious/);
  expect(diagnosticSummary({ page_reloads: { since, entries: {} } }, {}, [], "en")).not.toContain("Main window reloads");
});

const recording = {
  updated_at: "2026-01-01T10:01:00Z", waiting: 8, sent: 17, rejected: 1, dropped: 2,
  outbox_bytes: 2048, outbox_dropped: 6, save_error: "network", outbox_degraded: true,
  transcription: { pending: 3, failed: 1 },
};

test("copies local counters and grouped events while the background service is unreachable", async () => {
  const originals = { diagnostics: api.diagnostics, serviceStatus: api.serviceStatus };
  const service = api.serviceStatus = mock(async () => { throw new Error("Fictional error text"); });
  api.diagnostics = async () => ({ background_service: "db_key_missing", recording, recent_events: fixture.events });
  const copy = mock(async () => {});
  const writeText = navigator.clipboard.writeText;
  navigator.clipboard.writeText = copy;
  const view = await render(<DiagnosticsPreview lang="en" ready={false} close={() => {}} />);
  try {
    await settle();
    const text = view.container.querySelector("pre")?.textContent;
    expect(text).toContain("Background service unreachable");
    for (const line of [
      "Waiting to be saved  8", "Saved this session  17", "Rejected  1", "Discarded  2",
      "Pending upload size  2048 B", "Pending records discarded  6", "Save error category  Can't reach background service",
      "Awaiting transcription  3", "Transcription failed  1", "Pending uploads retried from memory  Yes",
    ]) expect(text).toContain(line);
    expect(text?.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))).toEqual(fixture.events);
    expect(service).not.toHaveBeenCalled();
    await click(byText(view.container, "button", "Copy"));
    expect(copy).toHaveBeenCalledWith(text);
  } finally {
    await view.unmount();
    Object.assign(api, originals);
    navigator.clipboard.writeText = writeText;
  }
});

test("preview keeps optional counters absent and filters personal fields from logs", () => {
  const logs = Object.values(fixture.logs).slice(0, 3).flatMap(rows => rows.slice(Number(rows[0] === "this is not JSON")));
  const report = diagnosticSummary({ recording: { ...recording, transcription: null, outbox_degraded: false } },
    null, logs.map(row => JSON.parse(row)), "zh");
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
