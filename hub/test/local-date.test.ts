import { expect, test } from "bun:test";
import { localDateString, localDayStart, localDayStartAt, localMonthBounds } from "../src/local-date.ts";

test("本地日期和月份严格校验闰日，月份结束不含下月第一天", () => {
  const start = new Date(2024, 1, 1).getTime(), end = new Date(2024, 2, 1).getTime();
  const leapDay = new Date(2024, 1, 29).getTime();
  expect(localMonthBounds("2024-02")).toEqual({ start, end, firstDate: "2024-02-01", lastDate: "2024-02-29" });
  expect(localDayStart("2024-02-29")).toBe(leapDay);
  expect(localDateString(end - 1)).toBe("2024-02-29");
  expect(localDayStartAt(leapDay, 1)).toBe(end);
  expect(localDayStartAt(end, -1)).toBe(leapDay);
  for (const date of ["2023-02-29", "2024-02-30", "2024-2-29", "0000-01-01"]) expect(localDayStart(date)).toBeNull();
  for (const month of ["2024-00", "2024-13", "2024-2", "0000-01"]) expect(localMonthBounds(month)).toBeNull();
});

test.each([
  ["America/New_York", "2024-03-10", "2024-03-10T05:00:00Z", "2024-03-11T04:00:00Z"],
  ["America/New_York", "2024-11-03", "2024-11-03T04:00:00Z", "2024-11-04T05:00:00Z"],
  ["America/Sao_Paulo", "2018-11-04", "2018-11-04T03:00:00Z", "2018-11-05T02:00:00Z"],
])("在 %s 的 %s 以本地日界切分夏令时", (zone, date, startIso, nextIso) => {
  const start = Date.parse(startIso), next = Date.parse(nextIso);
  const module = new URL("../src/local-date.ts", import.meta.url).href;
  const script = `
    import { localDateString, localDayStart, localDayStartAt } from ${JSON.stringify(module)};
    console.log(JSON.stringify([
      localDayStart(${JSON.stringify(date)}), localDateString(${next} - 1), localDayStartAt(${next} - 1),
      localDayStartAt(${start}, 1), localDayStartAt(${next}, -1)
    ]));
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, TZ: zone } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([start, date, start, next, start]);
});
