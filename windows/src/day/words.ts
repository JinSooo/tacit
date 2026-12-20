import type { Lang } from "../i18n";
import { words } from "../words";

export function dayWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const t = words(lang);
  return {
    activityCount: (count: number) => l(`${count.toLocaleString("zh-CN")} 段活动`, t.activityCount(count)),
    activeTime: (duration: string) => l(`活跃 ${duration}`, `active for ${duration}`),
    startTime: (time: string) => l(`开始 ${time}`, `started at ${time}`),
    browsing: l("浏览器", "Browser"),
    omittedHelp: l("包含因当天活动段数达到上限而留在原始列表里的记录", "Includes records left out when the daily timeline reached its activity limit"),
    activeTimeHelp: l("活跃时长按记录覆盖的时段算，几个来源同时在记录只算一次", "Active time counts overlapping records only once"),
    expandRecords: (count: number) => l(`展开 ${count.toLocaleString("zh-CN")} 条原始记录`,
      `Expand ${count.toLocaleString("en")} original ${count === 1 ? "record" : "records"}`),
    clearBoth: l("清除两项", "Clear both"),
    collapse: l("收起", "Collapse"),
    clearBothHelp: l("清除来源和设备筛选", "Clear source and device filters"),
    empty: l("这一天没有记录", "No records for this day"),
    noMatches: l("没有符合筛选的记录", "No records match the filters"),
    hideDetails: l("隐藏详情", "Hide details"),
    loadingOriginals: l("正在读取原始记录", "Loading original records…"),
    filtered: (count: number) => l(`筛选后 ${count.toLocaleString("zh-CN")} 条记录`, `Filtered · ${t.recordCount(count)}`),
    fullDay: (count: string) => l(`全天 ${count}`, `Full day · ${count}`),
    groups: (count: number) => l(`${count} 段零碎活动`, `${count} short activities`),
    minorHelp: l("每段不到 2 分钟、还没整理的活动，折在一起", "Groups unsummarized activities shorter than 2 minutes"),
    grouped: (count: number) => l(`连续 ${count} 条同样的记录合成一行`, `${count} consecutive identical records grouped in one row`),
    appTotal: (count: number) => l(`等 ${count} 个应用`, `${count} apps total`),
    count: (count: number) => l(`${count} 条记录`, t.recordCount(count)),
    private: l("含私密记录", "Includes private records"),
    status: {
      paused: l("已暂停", "Paused"), done: l("已完成", "Done"),
      abandoned: l("不做了", "Dropped"), archived: l("已归档", "Archived"),
    } as Record<string, string>,
  };
}
