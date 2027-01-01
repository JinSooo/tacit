import type { Lang } from "../i18n";

export function importWords(lang: Lang) {
  const n = new Intl.NumberFormat(lang);
  const count = (value: number) => n.format(value);
  const messages = (value: number) => `${count(value)} ${value === 1 ? "message" : "messages"}`;
  if (lang === "zh") return {
    title: "微信聊天记录", who: "哪位是你？", neither: "都不是", name: "聊天名称", save: "存入", cancel: "取消", close: "关闭", retry: "重试",
    notChat: "这不是微信聊天记录", onlyMedia: "这批只有图片或视频，没有可存的文字",
    formTitle: (value: number, range: string) => `微信聊天记录 · ${count(value)} 条 · ${range}`,
    saved: (value: number) => `已存入 ${count(value)} 条`,
    previous: (value: number) => `${count(value)} 条之前存过`,
    skipped: (value: number) => `跳过 ${count(value)} 条图片和视频`,
    remaining: (value: number) => `有 ${count(value)} 条消息没能存入。`,
  };
  return {
    title: "WeChat chat history", who: "Which name is yours?", neither: "None of these", name: "Chat name",
    save: "Save", cancel: "Cancel", close: "Close", retry: "Retry",
    notChat: "This isn’t WeChat chat history.", onlyMedia: "This batch only contains photos or videos. There’s no text to save.",
    formTitle: (value: number, range: string) => `WeChat chat history · ${messages(value)} · ${range}`,
    saved: (value: number) => `Saved ${messages(value)}`,
    previous: (value: number) => `${messages(value)} already saved`,
    skipped: (value: number) => `Skipped ${count(value)} ${value === 1 ? "photo or video" : "photos and videos"}`,
    remaining: (value: number) => `Couldn’t save ${messages(value)}.`,
  };
}

export function importTimeRange(first: number, last: number, lang: Lang) {
  const region = Intl.DateTimeFormat().resolvedOptions().locale.split("-").find(item => /^[A-Z]{2}$/.test(item));
  const locale = lang === "en" && region ? `en-${region}` : lang;
  const clock = new Intl.DateTimeFormat(locale, { hour: lang === "zh" ? "2-digit" : "numeric", minute: "2-digit",
    ...(lang === "zh" ? { hourCycle: "h23" } : {}) });
  const monthAndDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
  const thisYear = new Date().getFullYear();
  const day = (date: Date) => {
    const year = date.getFullYear();
    if (lang === "zh") return `${year === thisYear ? "" : `${year} 年 `}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
    return `${monthAndDay.format(date)}${year === thisYear ? "" : `, ${year}`}`;
  };
  const joined = (value: string) => value.replaceAll(" ", "\u00a0");
  const full = (time: number) => joined(`${day(new Date(time))} ${clock.format(time)}`);
  if (first === last) return full(first);
  const end = new Date(first).toDateString() === new Date(last).toDateString() ? joined(clock.format(last)) : full(last);
  return `${full(first)}\u00a0–\u2060\u00a0${end}`;
}
