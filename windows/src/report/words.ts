import { settingsWords } from "../words";
import type { Lang } from "../i18n";

export function reportWords(lang: Lang) {
  const { l, close, copy, failed } = settingsWords(lang);
  return {
    l, close, copy, failed,
    retry: l("重试", "Retry"),
    report: l("报告", "Report"),
    reportProblem: l("报告问题", "Report a problem"),
    reportPreview: l("报告预览", "Report preview"),
    publicIssue: l("GitHub 上的问题是公开的，由你确认后提交。", "GitHub issues are public. You choose whether to submit."),
    openGitHub: l("在 GitHub 打开", "Open in GitHub"),
    diagnostics: l("诊断信息", "Diagnostics"),
    diagnosticsNote: l("包含版本、运行状态和日志事件，不包含记录内容。", "Includes version, runtime status, and log events."),
    previewAndCopy: l("预览并复制…", "Preview and copy…"),
    diagnosticsPreview: l("诊断信息预览", "Diagnostics preview"),
    loadingDiagnostics: l("正在读取诊断信息", "Loading diagnostics"),
    openLogs: l("打开日志文件夹", "Open log folder"),
  };
}
