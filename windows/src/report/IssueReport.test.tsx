import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { api } from "../api";
import { SettingsStage } from "../settings/testing";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { LoadFailed } from "../ui/States";
import { diagnosticSummary } from "./DiagnosticsPreview";
import { IssueReportPreview, IssueReportProvider } from "./IssueReport";
import { fitShare, issueAddress, type ReportContext } from "./share";

beforeAll(installDom);
afterAll(removeDom);

test("a failed page previews a local report before GitHub, even when the service is down", async () => {
  const originals = { noteDiagnosticButton: api.noteDiagnosticButton, reportContext: api.reportContext, openDiagnosticIssue: api.openDiagnosticIssue };
  const pending = deferred<ReportContext>();
  const note = api.noteDiagnosticButton = mock(async () => {});
  api.reportContext = () => pending.promise;
  const open = api.openDiagnosticIssue = mock(async () => {});
  const retry = mock(() => {});
  const view = await render(<IssueReportProvider lang="en">
    <LoadFailed lang="en" report="timeline_load" retry={retry}>Timeline unavailable</LoadFailed>
    <LoadFailed lang="en" report="summary">Summary unavailable</LoadFailed>
  </IssueReportProvider>);
  try {
    await click(byText(view.container, "button", "Retry"));
    expect(retry).toHaveBeenCalledTimes(1);
    const report = byText(view.container, ".load-failed button", "Report") as HTMLButtonElement;
    report.focus();
    await click(report);
    const dialog = view.container.querySelector('dialog[aria-label="Report preview"]')!;
    expect(dialog).not.toBeNull();
    expect(byText(dialog, "button", "Open in GitHub")).toBeUndefined();
    expect(open).not.toHaveBeenCalled();

    pending.resolve({ version: "0.4.0", system: { platform: "Windows", build: 26100 }, buttons: ["retry"], incomplete: true });
    await settle();
    expect(view.container.querySelectorAll("dialog")).toHaveLength(1);
    expect(dialog.textContent).toContain("Timeline failed to load");
    expect(dialog.textContent).toContain("- retry");
    expect(open).not.toHaveBeenCalled();
    await click(byText(dialog, "button", "Open in GitHub"));
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe(issueAddress);
    expect(url.searchParams.get("title")).toBe("Timeline failed to load");
    expect(url.searchParams.get("body")).toBe(dialog.querySelector(".issue-report-body p")?.textContent);
    expect(note.mock.calls.map(([id]) => id)).toEqual(["retry", "report.open", "report.github"]);
    await click(byText(dialog, "button", "Close"));
    await settle(20);
    expect(view.container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(report);
  } finally {
    await view.unmount();
    Object.assign(api, originals);
  }
});

test("a preview too long for GitHub still copies the whole report", async () => {
  const report = fitShare("Fictional issue", ["字".repeat(200)], [], "Recent button presses", []);
  const write = mock(async () => {});
  const original = navigator.clipboard.writeText;
  navigator.clipboard.writeText = write;
  const view = await render(<IssueReportPreview lang="en" preview={report} close={() => {}} />);
  try {
    const dialog = view.container.querySelector("dialog")!;
    expect(byText(dialog, "button", "Open in GitHub")).toBeUndefined();
    await click(byText(dialog, "button", "Copy"));
    expect(write).toHaveBeenCalledWith(report.text);
  } finally {
    await view.unmount();
    navigator.clipboard.writeText = original;
  }
});

test("the diagnostics preview opens and copies fixed startup information with the service down", async () => {
  const originals = { diagnostics: api.diagnostics, serviceStatus: api.serviceStatus };
  const service = api.serviceStatus = mock(async () => { throw new Error("offline"); });
  api.diagnostics = async () => ({
    version: "0.4.0", system: { platform: "Windows", build: 26100 }, architecture: "x86_64", background_service: "db_key_missing",
    screen: { sent: 17, last_error: "cannot open C:\\Fictional\\notes.db", queued_batches: 2 }, private_title: "Fictional memo",
  });
  const write = mock(async () => {});
  const original = navigator.clipboard.writeText;
  navigator.clipboard.writeText = write;
  const view = await render(<SettingsStage panel="advanced" ready={false} />);
  try {
    await click(byText(view.container, "button", "Preview and copy"));
    const dialog = view.container.querySelector('dialog[aria-label="Diagnostics"]')!;
    const text = dialog.querySelector("pre")?.textContent;
    expect(text).toContain("Background service unreachable");
    expect(text).toContain("db_key_missing");
    expect(text).toContain("Windows 26100");
    expect(text).not.toContain("Fictional");
    expect(service).not.toHaveBeenCalled();
    await click(byText(dialog, "button", "Copy"));
    expect(write).toHaveBeenCalledWith(text);
  } finally {
    await view.unmount();
    Object.assign(api, originals);
    navigator.clipboard.writeText = original;
  }
});

test("equal diagnostic events fold before the newest 30 are selected and raw error fields never enter the copy", () => {
  const summary = diagnosticSummary({}, { distill: { last_error: { error: "fictitiousToken" } } }, [
    { at: "2026-01-01T10:00:00Z", step: "assign", category: "timeout", failed: 1, error: "Fixture private text" },
    { at: "2026-01-01T10:01:00Z", step: "assign", category: "timeout", failed: 1, error: "Fixture private title" },
    { at: "2026-01-01T10:02:00Z", step: "assign", category: "timeout", failed: 2, error: "Fixture private path" },
  ], "en");
  expect(summary.match(/"code":"timeout"/g)).toHaveLength(2);
  expect(summary).toContain('"at":"2026-01-01T10:01:00Z","times":2');
  expect(summary).not.toContain("Fixture private");
  expect(summary).not.toContain("fictitiousToken");
});

test("diagnostics explain model failures and keep startup and setup status after the service recovers", () => {
  const at = "2026-01-01T10:01:00Z";
  const summary = diagnosticSummary({ startup_error: "db_open_failed",
    setup: { at, version: "4.5.6", build: "789", ok: false, reason: "database", exit_code: 2 },
    recording: { save_error: "outbox_quarantined", outbox_quarantined: 5 } }, {
    source_health: { issues: [{}], wechat: { ax: 4, ocr: 2 } },
    distill: { last_error: { error: "auth:401" }, cooldown: { until: at, kind: "cli_missing" } },
  }, [], "zh");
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
