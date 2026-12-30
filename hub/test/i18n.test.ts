import { expect, test } from "bun:test";
import { formatCount, formatDate, formatDuration } from "../../packages/i18n/format.ts";
import { parseLang } from "../../packages/i18n/language.ts";
import quiet from "../../schema/fixtures/android-quiet-reply.json";
import speechFixtures from "../../scripts/fixtures/i18n/speech-units.json";
import { resolveLang } from "../src/i18n/accept-language.ts";
import { speakerDisplayName } from "../src/i18n/speakers.ts";
import { hasCjkLeakage, speechUnits, summaryLength } from "../src/i18n/units.ts";

test("stored languages accept only exact supported values", () => {
  expect(parseLang("zh")).toBe("zh");
  expect(parseLang("en")).toBe("en");
  for (const input of [undefined, null, "auto", "ZH", "zh-Hans", "en ", "", 1, ["zh"]]) expect(parseLang(input)).toBeNull();
});

test("HTTP language preferences resolve by tag and weight", () => {
  expect(resolveLang("ZH-Hant-TW")).toBe("zh");
  expect(resolveLang("zh-Hans-CN,en;q=0.9")).toBe("zh");
  expect(resolveLang("en-GB;q=0.5, zh-CN;q=0.9")).toBe("zh");
  expect(resolveLang("en-GB, zh;q=1")).toBe("en");
  expect(resolveLang("zh;q=0, fr")).toBe("en");
  expect(resolveLang("fr", "zh")).toBe("en");
  expect(resolveLang("*", "zh")).toBe("zh");
  expect(resolveLang(null, "zh")).toBe("zh");
  expect(resolveLang()).toBe("en");
  expect(resolveLang("zh_TW.UTF-8, en")).toBe("en");
  expect(resolveLang("en;q=0.7, zh;q=1.01")).toBe("en");
});

test("speaker display only translates canonical labels", () => {
  for (const [original, translated] of Object.entries({
    我: "Me", 对方: "Speaker", "对方 12": "Speaker 12", 其他人: "Others", [quiet.speaker]: quiet.english,
    "对方 许同学": "对方 许同学", "周同学": "周同学", Alex: "Alex", "[我]": "[我]",
  })) {
    expect(speakerDisplayName(original, "en")).toBe(translated);
    expect(speakerDisplayName(original, "zh")).toBe(original);
  }
});

test("formats date, duration and count with the UI conventions", () => {
  const date = new Date("2025-11-26T12:45:00Z");
  expect(formatDate("en", date, "heading", "UTC")).toBe("Wednesday, November 26");
  expect(formatDate("en", date, "short", "UTC")).toBe("Nov 26");
  expect(formatDate("zh", date, "heading", "UTC")).toBe("11 月 26 日 星期三");
  expect(formatDate("zh", date, "short", "UTC")).toBe("11 月 26 日");

  for (const [seconds, zh, en] of [
    [0, "不到 1 分钟", "Less than a minute"],
    [59, "不到 1 分钟", "Less than a minute"],
    [60, "1 分钟", "1 min"],
    [3600, "1 小时", "1 hr"],
    [5680, "1 小时 34 分", "1 hr 34 min"],
  ] as const) {
    expect(formatDuration("zh", seconds)).toBe(zh);
    expect(formatDuration("en", seconds)).toBe(en);
  }
  const record = { zh: "条", en: ["record", "records"] } as const;
  expect(formatCount("en", 1, record)).toBe("1 record");
  expect(formatCount("en", 1234, record)).toBe("1,234 records");
  expect(formatCount("zh", 1234, record)).toBe("1,234 条");
});

for (const { text, units } of speechFixtures) {
  test(`speech units for ${JSON.stringify(text)}`, () => expect(speechUnits(text)).toBe(units));
}

test("Chinese summary length groups Latin runs and English ignores punctuation", () => {
  expect(summaryLength("a:b+c / agent/foo")).toBe(3);
  expect(summaryLength("Tacit v1.2: 今天🙂！", "zh")).toBe(7);
  expect(summaryLength("Tacit v1.2: 今天🙂！", "en")).toBe(4);
  expect(summaryLength("?! 。 …", "en")).toBe(0);
  expect(summaryLength("Café、かな、한글", "en")).toBe(5);
});

test("leakage uses ideographs as a proportion of non-whitespace code points", () => {
  expect(hasCjkLeakage("abc def g 中 文 字")).toBe(false);
  expect(hasCjkLeakage("abcdef 𠮷中文")).toBe(true);
  expect(hasCjkLeakage("中文 a!", 0.5)).toBe(false);
  expect(hasCjkLeakage("中文 a!", 0.49)).toBe(true);
  expect(hasCjkLeakage("かな・한글")).toBe(false);
  expect(hasCjkLeakage(" \n")).toBe(false);
});
