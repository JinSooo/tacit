import { expect, test } from "bun:test";
import drafts from "../../../schema/fixtures/day-drafts.json";
import folding from "../../../schema/fixtures/timeline-quiet-focus.json";
import times from "../../../schema/fixtures/segment-times.json";
import { deviceDirectory } from "../deviceLabels";
import { formatTime, regionalLocale } from "../i18n";
import labels from "../../../schema/fixtures/device-display-names.json";
import { clockOn, foldQuiet, listedText, matchesActivityDevice, readingTimes, segmentTimes } from "./rows";

for (const sample of folding.cases) test("shared folding: " + sample.name, () => {
  const rows = foldQuiet(sample.segments, item => item).map(row => {
    if (row.type === "folded") return { type: "folded", ids: row.values.map(item => item.id), count: row.values.length };
    return { type: row.type, id: row.value.id, ...(row.type === "segment" && row.dim ? { dim: true } : {}) };
  });
  expect(rows).toEqual(sample.rows.map(({ type, ids, count, id, dim }: Record<string, unknown>) =>
    type === "folded" ? { type, ids, count } : { type, id, ...(dim ? { dim } : {}) }) as typeof rows);
});

test("shared segment times", () => {
  const previous = process.env.TZ;
  process.env.TZ = times.zone;
  try {
    for (const { name, start, end, active_seconds, expected, recent } of times.cases) {
      if (recent) expect(readingTimes(Date.parse(start), Date.parse(end), "zh", true), name).toEqual([recent]);
      expect(segmentTimes({ t_start: start, t_end: end, active_seconds }, times.day, "zh"), name).toEqual(expected);
    }
    const [folded] = folding.cases[0].rows as { start: string; end: string }[];
    expect([clockOn("2026-11-03", Date.parse("2026-11-03T09:06:00+08:00"), "zh"), clockOn("2026-11-03", Date.parse("2026-11-03T09:33:00+08:00"), "zh")])
      .toEqual([folded.start, folded.end]);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("a list reuses each clock only for the current render and follows a time zone change", async () => {
  const previous = process.env.TZ;
  const original = Intl.DateTimeFormat;
  let created = 0;
  const instant = "2026-03-08T07:30:00Z";
  try {
    process.env.TZ = "America/New_York";
    await Promise.resolve();
    Intl.DateTimeFormat = new Proxy(original, { construct(target, args) {
      created++;
      return Reflect.construct(target, args);
    } });
    expect(formatTime("invalid", "zh")).toBe("");
    expect(formatTime("2026-03-08T06:30:00Z", "zh")).toBe("01:30");
    expect(formatTime(instant, "zh")).toBe("03:30");
    const english = new original(regionalLocale("en"), { hour: "2-digit", minute: "2-digit" });
    expect(formatTime(instant, "en")).toBe(english.format(new Date(instant)));
    expect(formatTime(instant, "zh")).toBe("03:30");
    expect(created).toBe(2);
    await Promise.resolve();
    process.env.TZ = "Asia/Taipei";
    expect(formatTime(instant, "zh")).toBe("15:30");
  } finally {
    Intl.DateTimeFormat = original;
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

for (const { name, title, excerpt, expected } of drafts.listed) test("shared draft line: " + name, () => {
  expect(listedText({ title, excerpt }, true, "zh")).toEqual(expected);
});

test("the compact day retains activities whose old projection has no device information", () => {
  const items = [
    { id: "old" },
    { id: "mac", devices: ["mac-abcd2345"] },
    { id: "shared", devices: ["mac", "android-abcd2345"] },
    { id: "phone", devices: ["android-abcd2345"] },
    { id: "unattributed", devices: [] },
  ];
  expect(items.filter(item => matchesActivityDevice(item, "mac-abcd2345")).map(item => item.id)).toEqual(["old", "mac"]);
});

test("one paired computer does not inherit legacy or retired Mac records", () => {
  const study = { id: "mac-abcd2345", platform: "mac", name: "书房" };
  const studio = { id: "mac-bbbb2222", platform: "mac", name: "工作室" };
  const one = deviceDirectory(["mac", study.id, "android-old"], [study], "zh");
  expect(one.devices.map(one.name)).toEqual(["手机", "Mac", "书房"]);
  const retired = deviceDirectory([studio.id, study.id], [study], "zh");
  expect(retired.devices.map(retired.name)).toEqual(["书房", "Mac"]);
  const two = deviceDirectory(["mac", study.id, studio.id, "unknown-123"], [study, studio], "zh");
  expect(two.devices.map(two.name)).toEqual(["Mac", "书房", "工作室", "其他设备"]);
  expect(matchesActivityDevice({ devices: ["mac"] }, study.id)).toBe(false);
});

test("timeline uses the settings label even if only one of two namesakes has records", () => {
  const devices = labels.map(d => ({ ...d, platform: d.id.split("-")[0] }));
  for (const { id, label } of labels) {
    const day = deviceDirectory([id, "android-other"], devices, "zh");
    expect(day.name(id)).toBe(label);
  }
});
