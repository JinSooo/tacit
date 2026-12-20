import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/diagnostic-share.json";
import { fitShare, issueAddress, makeShare, urlLimit, type Recovery, type ReportCategory } from "./share";

test("matches the shared Windows report, including its encoded address and local time", () => {
  const sample = fixture.windows_sample;
  const share = makeShare(sample.category as ReportCategory, {
    version: sample.app_version, system: { platform: "Windows", build: sample.system.build }, buttons: sample.buttons, incomplete: sample.incomplete,
  }, new Date(sample.from), new Date(sample.to), sample.recovery as Recovery, "zh", sample.time_zone);
  expect(share).toMatchObject({ title: sample.title, body: sample.body, url: sample.url });
});

test("the shared issue encoding and cutoff preserve complete steps and essential fields", () => {
  expect(issueAddress).toBe(fixture.base_url);
  expect(urlLimit).toBe(fixture.url_limit);
  const encoding = fixture.encoding;
  expect(fitShare(encoding.title, encoding.essential, encoding.details, encoding.heading, encoding.steps)).toMatchObject({
    body: encoding.body, url: encoding.url,
  });
  const repeat = ({ text, count }: { text: string; count: number }) => text.repeat(count);
  for (const row of fixture.length_cases) {
    const share = fitShare(row.title, [repeat(row.essential)], row.detail.count ? [repeat(row.detail)] : [],
      encoding.heading, row.steps.map(repeat));
    expect(share.url?.length ?? null, row.name).toBe(row.url_bytes);
    const lines = share.body.split("\n");
    const heading = lines.indexOf(encoding.heading);
    expect(heading === -1 ? 0 : lines.length - heading - 1, row.name).toBe(row.shown_steps);
    if (row.detail.count) expect(lines.includes(repeat(row.detail)), row.name).toBe(row.keeps_detail);
  }
});

test("metadata with private-looking inputs can only contribute validated fields", () => {
  const values = Object.values(fixture.sample.disallowed);
  const share = makeShare("timeline_load", {
    ...fixture.sample.disallowed, version: "1.2.3\n" + values.join(" "),
    system: { platform: "Windows", build: "C:\\Example\\Library" as unknown as number },
    buttons: [...values, "retry", "report.github"],
    incomplete: true,
  }, new Date("2026-01-02T23:55:00Z"), new Date("2026-01-03T00:03:00Z"), "unresolved", "en", "UTC");
  expect(share.text).toContain("Tacit Unknown, Windows");
  expect(share.text).toContain("2026-01-02 23:55 to 2026-01-03 00:03");
  expect(share.text).toContain("- retry");
  expect(share.text).not.toContain("report.github");
  for (const value of values) expect(share.text + decodeURIComponent(share.url ?? "")).not.toContain(value);
});
