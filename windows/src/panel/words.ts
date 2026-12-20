import type { Lang } from "../i18n";

export function panelWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    comma: l("，", ", "),
    pause: l("暂停", "Pause"),
    open: l("打开 Tacit", "Open Tacit"),
    confirm: l("待确认", "To confirm"),
    hour: l("近 1 小时", "Past hour"),
    hours: l("小时", "hr"),
    minutes: l("分钟", "min"),
    seconds: l("秒", "sec"),
    grantPermission: l("授权…", "Grant permission…"),
    copiedText: l("复制了一段文字", "Copied text"),
    copiedFrom: (app: string) => l(`从 ${app} 复制`, `Copied from ${app}`),
    period: (from: string, to: string) => l(`${from} 至 ${to}`, `${from} to ${to}`),
    now: l("此刻", "Current activity"),
    noCurrent: l("记录一会儿之后，这里会写出你此刻在做什么。", "Your current activity will appear here after Tacit has recorded for a while."),
    failed: l("最近一次整理失败", "Last summary failed"),
    requestFailed: l("后台服务暂时无法完成操作，请重试。", "The background service couldn't complete the request. Try again."),
    currentError: l("读不到此刻在做什么。", "Couldn't load current activity."),
    currentStale: l("未能更新此刻", "Couldn't refresh current activity"),
    recentError: l("读不到最近的记录", "Couldn't load recent records"),
    recentStale: (time: string) => l(`未能更新最近记录，更新于 ${time}`, `Couldn't refresh recent records, updated at ${time}`),
    empty: l("还没有记录", "No records yet"),
    notStarted: l("还没开始记录", "Not recording yet"),
    pauseError: l("未能更改记录状态。", "Couldn't change recording status."),
  };
}
