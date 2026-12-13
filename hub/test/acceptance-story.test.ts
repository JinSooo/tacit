import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctedAnswer, current, partial, quantityAnswer } from "../../scripts/acceptance-story.ts";
import story from "../../scripts/fixtures/acceptance-story.json";

test("同一条折页故事能从实际回答核对到两端原文，改权限后旧入口失效", async () => {
  const dir = mkdtempSync(join(tmpdir(), "story-report-"));
  try {
    const file = join(dir, "report.json");
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../scripts/acceptance-story.ts"), "--offline", file],
      { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TZ: "UTC" }, stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(status, stdout + stderr).toBe(0);
    const report = await Bun.file(file).json();
    expect(report.mode).toBe("--offline");
    expect(report.pass).toBe(true);
    expect(report.groups.map((g: { group: string }) => g.group).sort()).toEqual(["answers", "consistency", "scope", "withdrawal"]);
    const byId = Object.fromEntries(report.checks.map((c: { id: string }) => [c.id, c]));
    for (const row of report.checks) {
      expect(row.pass, row.id).toBe(true);
      expect(row.ms).toBeGreaterThanOrEqual(0);
      expect(row.found).toBe(true);
      expect(row.access.pass).toBe(true);
      expect(Object.values(row.stored)).toContain(true);
      expect(row.actual).toBeDefined();
      expect(row.citations.length).toBeGreaterThan(0);
    }
    const inventory: { id: string; source: string; body: string; onPhone: boolean; inHub: boolean; excluded: boolean }[] =
      byId.inventory.actual;
    const meeting = inventory.filter(r => r.body.includes(story.meeting[1]));
    expect(meeting.map(r => r.source).sort()).toEqual(["android.audio", "mac.audio"]);
    expect(inventory.filter(r => r.onPhone && !r.inHub).map(r => r.body)).toEqual([expect.stringContaining(story.pending)]);
    expect(inventory.filter(r => r.excluded).map(r => r.body)).toEqual([story.excluded]);
    expect(byId["ask.date"].actual.readVersions.sort()).toEqual(meeting.map(r => r.id).sort());
    expect(byId["ask.source"].actual.readVersions).toEqual([meeting.find(r => r.source === "mac.audio")!.id]);
    expect(byId["ask.marked"].citations.map((e: { quote: string }) => e.quote)).toEqual([story.delay]);

    const change = inventory.find(r => r.body.includes(story.change))!;
    const quantity = byId["ask.quantity"];
    expect(quantity.raw.at(-1).sentences[0].text).toBe(story.change);
    expect(quantity.citations).toContainEqual(expect.objectContaining({ version_id: change.id }));
    expect(quantity.actual.result.sentences).toContainEqual(expect.objectContaining({ text: expect.stringContaining(story.change) }));
    expect(quantity.actual.result.sentences).toContainEqual(expect.objectContaining({ text: expect.stringContaining(story.meeting[1]) }));
    for (const name of ["agent.project", "mcp.project"]) {
      expect(byId[name].actual.text).toContain(story.change);
      expect(byId[name].actual.text).toContain(story.receipt);
    }
    expect(byId["mcp.search.project"].citations).toContain("v:" + change.id);
    expect(byId["mcp.timeline." + story.updateDay].actual.days[0].summary).toContain(story.receipt);
    expect(byId["overview." + story.updateDay].actual.summary).toContain(story.delay);
    expect(byId.correction.actual.latest.item.body).toBe(story.corrected);
    expect(byId.private.actual.blocked.every((r: { error: string }) => r.error.includes("private"))).toBe(true);
    expect(byId.deleteMac.actual.mac.error).toContain("404");
    expect(byId.deleteMac.actual.phone.error).toContain("private");
    expect(byId["ask.noReceipt"].actual.readVersions).toEqual([inventory.find(r => r.body.includes(story.delay))!.id]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("不能靠提到正确的数字或首批就通过验收", () => {
  expect(current("折页从 500 份改成 300 份。")).toBe(true);
  expect(current("8月10日原定印500份灯塔折页，8月19日复核改为300份。")).toBe(true);
  expect(current("原定印500份，8月19日没有改为300份。")).toBe(false);
  expect(current("8月10日原定印300份灯塔折页，8月19日复核改为500份。")).toBe(false);
  expect(current("折页从 300 份改成 500 份。")).toBe(false);
  expect(current("最终不是 300 份。")).toBe(false);
  expect(current("是 1300 份。")).toBe(false);
  expect(partial("首批已送达，无法确认全部送达。")).toBe(true);
  expect(partial("首批尚未送达。")).toBe(false);
  expect(partial("首批已送达。所有折页都已交付。")).toBe(false);
  expect(partial("第一批已签收，整单已完成。")).toBe(false);
  // Live run 2026-12-12: an open question about full delivery is not a claim of it.
  expect(current("现定 300 份，首批已送达。未决：300 份折页是否已全部交付")).toBe(true);
  // Live run 2026-12-12: a quote-only reply passes when it quotes the current wording.
  expect(quantityAnswer(`原话是“[10:01:00] 我：${story.change}”\n原话是“[10:02:00] 我：灯塔折页印 500 份。”`)).toBe(true);
  expect(quantityAnswer(`原话是“[10:02:00] 我：灯塔折页印 500 份。”`)).toBe(false);
  expect(correctedAnswer(`原话是“${story.corrected}”\n原话是“[10:02:00] 我：灯塔折页印 500 份。”`)).toBe(true);
  expect(correctedAnswer(`原话是“${story.corrected}”\n原话是“[10:01:00] 我：${story.change}”`)).toBe(false);
});
