import { test, open, expect } from "nsh/test";

const size = { platform: "windows" as const, width: 1040, height: 750 };
const phrase = "结尾留两秒，听见远处的汽笛。";
const item = "id:excerpt-01J00000000000000000000012";

async function quote(key: string) {
  const a = await open("./Passages.tsx", size);
  await a.wait(150);
  await a.keyboard.press(key);
  await a.waitFor("id:record-more");
  await a.press("id:record-more");
  await a.chooseMenuItem("选一句原话");
  await a.waitFor("id:toggle-mark");
  return a;
}

test("a mark warns before expiration and a confirmed excerpt remains searchable without the surrounding screen", async () => {
  const a = await quote("alt+s");
  expect(a.texts().join("")).toContain("屏幕正文和重点将在");
  await a.press("id:save-selection");
  await a.waitFor(phrase);
  await a.press("id:confirm-excerpt");
  await a.waitFor("已另存");
  await a.keyboard.press("escape");
  await a.waitFor("另存的摘录");
  await a.keyboard.press("alt+e");
  await a.waitFor("id:excerpts-only");
  await a.type("id:search-query", "汽笛");
  await a.waitFor(item);
  await a.press("id:excerpts-only");
  await a.waitFor(item);
  expect(a.texts().join("")).not.toContain("未勾选的临时备注");
  await a.press(item);
  await a.waitFor("id:remove-passage");
  expect(a.layout("id:copy-record")).toBeNull();
  expect(a.texts().join("")).toContain(phrase);
  expect(a.texts().join("")).not.toContain("未勾选的临时备注");
  await a.press("id:copy-passage");
  await a.waitUntil(() => !!a.clipboard());
  expect(a.clipboard()).toContain(phrase);
  expect(a.clipboard()).toContain("Version ID: screen");
  expect(a.clipboard()).not.toContain("未勾选的临时备注");
  await a.press("id:remove-passage");
  await a.press("id:confirm");
  await a.waitFor("id:remove-passage", { state: "gone" });
  await a.waitFor(item, { state: "gone" });
});

test("a confirmed note resolves its quotation and playback is withdrawn independently of the author's text", async () => {
  const a = await quote("alt+v");
  await a.press("id:note-from-selection");
  await a.waitFor("id:detach-quote");
  await a.type("id:note-title", "片尾的停顿");
  await a.type("id:note-text", "试映后决定延迟两秒淡出。");
  await a.keyboard.press("alt+h");
  await a.keyboard.press("alt+r");
  await a.waitFor("id:detach-quote");
  expect(a.value("id:note-text")).toBe("试映后决定延迟两秒淡出。");
  await a.press("id:save-note");
  await a.waitFor("引用的原话");
  await a.waitFor("id:play-quotation");
  await a.keyboard.press("alt+i");
  await a.press("id:play-quotation");
  await a.waitFor("id:retry-quotation");
  await a.press("id:retry-quotation");
  await a.waitFor("id:play-quotation");
  await a.press("id:play-quotation");
  await a.keyboard.press("alt+a");
  await a.waitFor("id:play-quotation", { state: "gone" });
  expect(a.texts().join("")).toContain(phrase);
  await a.keyboard.press("alt+w");
  await a.waitFor("id:locate-quotation", { state: "gone" });
  expect(a.texts().join("")).not.toContain(phrase);
  expect(a.texts().join("")).toContain("试映后决定延迟两秒淡出。");
});

test("a changed screen cannot be saved by confirming the previous preview", async () => {
  const a = await quote("alt+s");
  await a.press("id:save-selection");
  await a.waitFor(phrase);
  await a.keyboard.press("alt+w");
  await a.press("id:confirm-excerpt");
  await a.waitFor("原文已过期或发生变化，请重新选择。");
  expect(a.texts()).not.toContain("已另存");
});

test("canceling the only visible confirmation returns to the same selection", async () => {
  const a = await quote("alt+s");
  await a.press("id:save-selection");
  await a.waitFor("id:confirm-excerpt");
  expect(a.layout("id:quote-text")).toBeNull();
  await a.keyboard.press("escape");
  await a.waitFor("id:save-selection");
  await a.press("id:save-selection");
  await a.waitFor(phrase);
});

test("an old quotation near the end of a long transcript opens the quoted version, not its later correction", async () => {
  const a = await open("./Passages.tsx", { ...size, height: 620, width: 850 });
  await a.wait(150);
  await a.keyboard.press("alt+p");
  await a.waitFor("id:current-conversation");
  expect(a.texts().join("")).toContain("引用的是早期版本");
  expect(a.texts().join("")).toContain(phrase);
  await a.press("id:current-conversation");
  await a.waitFor("保留三秒。");
});

test("a long excerpt shows its matching sentence in a narrow search result", async () => {
  const a = await open("./Passages.tsx", { ...size, height: 610, width: 850 });
  await a.wait(150);
  await a.keyboard.press("alt+t");
  await a.waitFor("id:excerpts-only");
  await a.type("id:search-query", "汽笛");
  await a.waitFor(item);
  expect(a.texts().join("")).toContain("汽笛");
  expect(a.texts().join("")).not.toContain("第一行未命中");
});

test("a remote withdrawal rebuilds loaded excerpt pages even when the status still says there are excerpts", async () => {
  const a = await open("./Passages.tsx", { ...size, clock: {} });
  await a.wait(150);
  await a.keyboard.press("alt+g");
  await a.waitFor("id:excerpts-only");
  await a.press("id:excerpts-only");
  await a.waitFor(item);
  await a.press("id:search-more");
  const other = "id:excerpt-01J00000000000000000000014";
  await a.waitFor(other);
  expect(a.texts().join("")).toContain(phrase);
  await a.type("id:search-query", "");
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("alt+d");
  await a.clock!.runFor(31_000);
  await a.waitFor(item, { state: "gone", timeout: 2000 });
  expect(a.texts().join("")).not.toContain(phrase);
  expect(a.texts().join("")).toContain("还有一朵纸花。");
  await a.waitFor("id:search-more", { state: "gone" });
  await a.submit("search-query");
  await a.waitFor(other);
  await a.keyboard.press("alt+u");
  await a.clock!.runFor(31_000);
  await a.waitFor(other, { state: "gone" });
  expect(a.texts().join("")).not.toContain("还有一朵纸花。");
});

test("Enter does not submit an excerpt-only match to Ask and a lock withdraws its text", async () => {
  const a = await open("./Passages.tsx", size);
  await a.wait(150);
  await a.keyboard.press("alt+t");
  await a.waitFor("id:excerpts-only");
  await a.type("id:search-query", "汽笛");
  await a.waitFor(item);
  await a.submit("search-query");
  expect(a.layout("id:ask-answer")).toBeNull();
  expect(a.texts().join("")).toContain("汽笛");
  await a.keyboard.press("alt+l");
  await a.waitFor(item, { state: "gone" });
  expect(a.texts().join("")).not.toContain(phrase);
  await a.keyboard.press("alt+r");
  expect(a.texts().join("")).not.toContain(phrase);
});

for (const [record, unlock] of [["alt+s", false], ["alt+v", true]] as const) {
  test("a correction menu belongs to the session that opened it " + record, async () => {
    const a = await open("./Passages.tsx", size);
    await a.wait(150);
    await a.keyboard.press(record);
    await a.waitFor("id:record-more");
    await a.press("id:record-more");
    await a.waitUntil(() => !!a.menu()?.some(option => option.label === "修正…"));
    await a.keyboard.press("alt+l");
    await a.waitFor("id:record-more", { state: "gone" });
    expect(a.texts()).toHaveLength(0);
    if (unlock) await a.keyboard.press("alt+r");
    // Some hosts dismiss the native menu on lock. Others can still deliver it.
    if (a.menu()?.some(option => option.label === "修正…")) await a.chooseMenuItem("修正…");
    await a.wait(100);
    expect(a.value("id:correction-text")).toBeNull();
    if (!unlock) expect(a.texts()).toHaveLength(0);
  });
}

const nextExcerpt = "id:excerpt-01J00000000000000000000014";

for (const refresh of ["poll", "focus", "unavailable"] as const) {
  test("ordinary results never inherit a withdrawn excerpt's selection on " + refresh, async () => {
    const a = await open("./Passages.tsx", { ...size, width: 850, height: 610, clock: {} });
    await a.wait(180);
    await a.keyboard.press("alt+g");
    await a.waitFor("id:excerpts-only");
    await a.type("id:search-query", refresh === "unavailable" ? "留" : "。");
    await a.waitFor(item);
    await a.keyboard.press("ArrowDown");
    expect(a.accessibility(item)?.selected).toBe(true);
    await a.keyboard.press(refresh === "unavailable" ? "alt+u" : "alt+d");
    if (refresh === "poll") await a.clock!.runFor(31_000);
    else await a.keyboard.press("alt+r");
    await a.waitFor(item, { state: "gone" });
    if (refresh !== "unavailable") {
      await a.waitFor(nextExcerpt);
      expect(a.accessibility(nextExcerpt)?.selected).toBe(false);
    }
    await a.keyboard.press("Enter");
    await a.wait(120);
    expect(a.shows("id:search-query")).toBe(true);
    expect(a.shows("id:ask-answer")).toBe(false);
  });
}

test("reopening the reader reloads both pages and the same selection until the session locks", async () => {
  const a = await open("./Passages.tsx", size);
  await a.wait(180);
  await a.keyboard.press("alt+g");
  await a.waitFor("id:excerpts-only");
  await a.press("id:excerpts-only");
  await a.waitFor(item);
  await a.press("id:search-more");
  await a.waitFor(nextExcerpt);
  await a.type("id:search-query", "");
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("ArrowDown");
  expect(a.accessibility(nextExcerpt)?.selected).toBe(true);
  await a.keyboard.press("alt+h");
  await a.waitFor(nextExcerpt, { state: "gone" });
  await a.keyboard.press("alt+r");
  await a.waitFor(item);
  await a.waitFor(nextExcerpt, { timeout: 2000 });
  expect(a.accessibility(nextExcerpt)?.selected).toBe(true);
  // Removing the row above must not drop the still-authorized selection.
  await a.keyboard.press("alt+d");
  await a.keyboard.press("alt+r");
  await a.waitFor(item, { state: "gone" });
  expect(a.accessibility(nextExcerpt)?.selected).toBe(true);
  await a.keyboard.press("alt+l");
  await a.waitFor("id:search-query", { state: "gone" });
  await a.keyboard.press("alt+r");
  await a.waitFor("id:search-query");
  expect(a.shows(nextExcerpt)).toBe(false);
});
