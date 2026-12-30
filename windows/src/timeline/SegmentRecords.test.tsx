import { useState } from "react";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import dialogues from "../../../schema/fixtures/session-dialogue.json";
import { splitSession } from "../../../packages/record/session-dialogue";
import { api } from "../api";
import type { ConversationDetail, HistoryRecord, TimelineItem } from "../backendTypes";
import { click, installDom, removeDom, render, settle } from "../testing";
import { SegmentRecords } from "./SegmentRecords";
import { FoldRow, SegmentRow, privateMark } from "./SegmentRow";

beforeAll(installDom);
afterAll(removeDom);
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });
const spies: { mockRestore: () => void }[] = [];

const day = "2026-11-28";
const record = (id: string, source: string, time: string, title: string, body: string, over: Partial<HistoryRecord> = {}): HistoryRecord =>
  ({ id, source, title, body, t_start: `${day}T${time}:00`, t_end: null, ...over });
const segment = (records: HistoryRecord[], title: string): TimelineItem => ({
  id: "segment", title, t_start: records[0].t_start, t_end: records.at(-1)!.t_end ?? records.at(-1)!.t_start, active_seconds: 600,
  sources: [...new Set(records.map(item => item.source))], record_ids: records.map(item => item.id),
});
async function open(records: HistoryRecord[], title = "Plan a seed swap", scenes: ConversationDetail[] = [], draft = false, over: Partial<TimelineItem> = {}, project?: string) {
  spies.push(spyOn(api, "record").mockImplementation(async id => records.find(item => item.id === id) ?? null));
  const conversation = spyOn(api, "conversation").mockImplementation(async id => scenes.find(scene => scene.record_ids.includes(id)) ?? null);
  spies.push(conversation);
  const opened: string[] = [];
  const item = { ...segment(records, title), ...over };
  const view = await render(<ol><SegmentRow item={item} day={day} lang="en" open project={project} toggle={() => {}}>
    <SegmentRecords item={item} day={day} date={day} draft={draft} lang="en" changed={() => {}} openRecord={id => opened.push(id)} />
  </SegmentRow></ol>);
  await settle(10);
  return { ...view, opened, conversation, titles: () => [...view.container.querySelectorAll(".nested-record-title")].map(row => row.textContent) };
}
const scene = (ids: string[], title: string, turns: [string, string, string][]): ConversationDetail => ({
  id: "scene-" + ids[0], record_ids: ids, start: `${day}T10:00:00`, end: `${day}T10:10:00`, app: null, state: "ready", title, summary: null, points: [], records: [],
  turns: turns.map(([time, speaker, text]) => ({ at: `${day}T${time}:00`, speaker, text })),
});

test("records read from the earliest, background records stay folded and a draft leaves out private ones", async () => {
  const view = await open([
    record("new", "manual.note", "10:00", "Check in with Jess", "Jess will bring labels."),
    record("old", "manual.note", "09:00", "Reserve a shelf", "Library confirmed the shelf."),
    record("hidden", "manual.note", "09:30", "Private note", "An unrelated reminder.", { sensitivity: "private" }),
    record("screen", "windows.screen", "10:05", "Open calendar", "Library calendar"),
  ], undefined, [], true);
  try {
    expect(view.titles()).toEqual(["Reserve a shelf", "Check in with Jess"]);
    expect(view.container.textContent).not.toContain("Private note");
    await click(view.container.querySelector(".background-records button"));
    expect(view.titles()).toEqual(["Reserve a shelf", "Check in with Jess", "Open calendar"]);
    await click(view.container.querySelector(".record-row"));
    expect(view.opened).toEqual(["old"]);
  } finally { await view.unmount(); }
});

test("a segment that is one recording shows its words without repeating the line above", async () => {
  const audio = record("talk", "windows.audio", "10:00", "Conversation", "stored", { t_end: `${day}T10:10:00` });
  const view = await open([audio], "Seed exchange plan", [scene(["talk"], "Seed exchange plan", [["10:01", "我", "Who brings the labels?"], ["10:02", "对方", "I will."], ["11:00", "对方", "Said in a later segment."]])]);
  try {
    expect(view.container.querySelector(".record-row")).toBeNull();
    expect(view.container.querySelector(".activity-recording")?.textContent).toBe("Recording · 10 min");
    expect(view.container.querySelector(".activity-meta .source-icons")?.getAttribute("aria-hidden")).toBe("true");
    expect([...view.container.querySelectorAll(".spoken-turns > div")].map(row => row.textContent)).toEqual(["MeWho brings the labels?", "SpeakerI will."]);
    await click(view.container.querySelector('button[aria-label="Read the whole conversation"]'));
    expect(view.opened).toEqual(["talk"]);
  } finally { await view.unmount(); }
});

test("a watch recording can wrap below the project without a leading separator or a second spoken source", async () => {
  for (const [end, expected] of [["10:00:44", "Apple Watch recording"], ["21:36:00", "Apple Watch recording · 11 hr 36 min"]]) {
    const title = "Organize the field notes";
    const audio = record("talk", "watch.audio", "10:00", title, "stored", { t_end: `${day}T${end}` });
    const talk = { ...scene(["talk"], title, [["10:00", "我", "The notebook is on the desk."]]), end: audio.t_end! };
    const view = await open([audio], title, [talk], false, {}, "Migratory Bird Atlas");
    try {
      const meta = view.container.querySelector(".activity-meta")!;
      expect(meta.querySelector(".activity-project")?.textContent).toBe("Migratory Bird Atlas");
      expect(meta.querySelector(".activity-recording")?.textContent).toBe(expected);
      expect(meta.querySelectorAll(".source-icons")).toHaveLength(1);
      expect(meta.querySelector(".source-icons")?.getAttribute("aria-hidden")).toBe("true");
      expect(view.container.querySelector(".record-row")).toBeNull();
    } finally { await view.unmount(); }
  }
});

test("two conversations in one segment each keep their own line, and a private one is not read", async () => {
  const view = await open([
    record("first", "windows.audio", "10:00", "Conversation", "stored", { t_end: `${day}T10:10:00` }),
    record("second", "windows.audio", "12:00", "Conversation", "stored", { t_end: `${day}T12:10:00` }),
    record("secret", "windows.audio", "13:00", "Private conversation", "stored", { sensitivity: "private" }),
  ], undefined, [scene(["first"], "Labels", [["10:01", "我", "Labels are ready."]]), scene(["second"], "Shelves", [["12:01", "我", "Shelves are ready."]])]);
  try {
    expect(view.titles()).toEqual(["Conversation: Labels", "Conversation: Shelves", "Conversation"]);
    expect(view.conversation.mock.calls.map(([id]) => id)).toEqual(["first", "second"]);
  } finally { await view.unmount(); }
});

test("chat messages read like the chat window, with the time once per minute and the name only in a group", async () => {
  const message = (id: string, time: string, body: string, extra: Record<string, unknown>) =>
    record(id, "windows.wechat", time, "Garden group · Ada", body, { context: { chat: "Garden group", extra } });
  const view = await open([
    message("a", "09:00", "Gate code?", { sender: "Ada", group: 1 }), message("b", "09:00", "In the shed.", { from_me: 1, group: 1 }), message("c", "09:04", "Thanks!", { sender: "Ada", group: 1 }),
  ]);
  try {
    expect(view.container.querySelector(".chat-lines h4")?.textContent).toBe("Garden group");
    const lines = [...view.container.querySelectorAll(".chat-line")];
    expect(lines.map(line => line.querySelector(".chat-text")?.textContent)).toEqual(["AdaGate code?", "MeIn the shed.", "AdaThanks!"]);
    expect(lines.map(line => !!line.querySelector(".nested-record-time")?.textContent)).toEqual([true, false, true]);
    await click(lines[1]);
    expect(view.opened).toEqual(["b"]);
  } finally { await view.unmount(); }
});

test("an AI session lists its first turns and offers the rest", async () => {
  const body = Array.from({ length: 5 }, (_, i) => `[我] Question ${i}\n\n[AI] Answer ${i}`).join("\n\n");
  const view = await open([record("session", "codex.session", "10:00", "Question 0", body)]);
  try {
    expect(view.titles()).toEqual(["Codex"]);
    expect(view.container.querySelectorAll(".spoken-turns > div")).toHaveLength(6);
    await click(view.container.querySelector(".spoken .link"));
    expect(view.opened).toEqual(["session"]);
  } finally { await view.unmount(); }
});

for (const sample of dialogues) test("shared session turns: " + sample.name, () => {
  const { lead, turns } = splitSession(sample.body);
  expect(turns.map(turn => [turn.role, turn.text])).toEqual(sample.turns);
  expect(lead).toBe("lead" in sample ? sample.lead! : "");
});

test("a redacted recording keeps its original row and duration even when its time matches the segment", async () => {
  const audio = record("talk", "windows.audio", "10:00", "Conversation", "stored", {
    t_end: `${day}T10:10:00`, sensitivity: "redacted", capture: { method: "ocr" },
  });
  const view = await open([audio], "Seed exchange plan", [scene(["talk"], "Seed exchange plan", [["10:01", "我", "Who brings the seeds?"]])]);
  try {
    expect(view.container.querySelector(".activity-recording")).toBeNull();
    const row = view.container.querySelector(".record-row")!;
    expect(row.querySelector(".nested-record-time")?.textContent).toBe("");
    expect(row.querySelector(".nested-record-duration")?.textContent).toBe("10 min");
    expect(row.textContent).toContain("Secrets hidden");
    expect(row.textContent).toContain("Screen text");
  } finally { await view.unmount(); }
});

test("a recording with different endpoints lists its own start and end", async () => {
  const audio = record("talk", "windows.audio", "10:00", "Conversation", "stored", { t_end: `${day}T10:10:00` });
  const view = await open([audio], "Seed exchange", [scene(["talk"], "Seed exchange", [["10:01", "我", "I will label the envelopes."]])],
    false, { t_end: `${day}T10:20:00` });
  try {
    expect(view.container.querySelector(".activity-recording")).toBeNull();
    const time = view.container.querySelector(".nested-record-time");
    expect(time?.textContent).toMatch(/10:00.*10:10/);
    expect(time?.querySelector("br")).not.toBeNull();
  } finally { await view.unmount(); }
});

test("compact segments reveal the start on expansion and keep focus on the last reply when closed", async () => {
  const item = {
    ...segment([record("chat", "codex.session", "10:00", "Seeds", "Check the labels.", { t_end: day + "T10:10:00" })], "Seeds"),
    evidence: [{ at: day + "T10:13:00", source: "codex.session" }],
  };
  function Row() {
    const [open, setOpen] = useState(false);
    return <ol><SegmentRow compact item={item} day={day} lang="zh" open={open} toggle={() => setOpen(!open)} /></ol>;
  }
  const view = await render(<Row />);
  try {
    const button = view.container.querySelector("button")!;
    button.focus();
    for (const open of [false, true, false]) {
      if (button.getAttribute("aria-expanded") !== String(open)) await click(button);
      expect(button.getAttribute("aria-expanded")).toBe(String(open));
      expect([...button.querySelectorAll(".activity-time > span")].map(el => el.textContent))
        .toEqual(open ? ["10:00", "10:13"] : ["10:13"]);
      expect(document.activeElement).toBe(button);
    }
  } finally { await view.unmount(); }
});

test("activity rows describe the action their disclosure will take and private messages explain their visibility", async () => {
  const item = segment([record("note", "manual.note", "10:00", "Seeds", "Check the labels.")], "Seeds");
  function Rows() {
    const [open, setOpen] = useState(false);
    const toggle = () => setOpen(!open);
    return <><ol>
      <SegmentRow item={item} day={day} lang="zh" open={open} toggle={toggle} />
      <FoldRow day={day} count={2} lang="zh" open={open} toggle={toggle} />
    </ol>{privateMark("zh")}</>;
  }
  const view = await render(<Rows />);
  const hints = () => [...view.container.querySelectorAll(".activity-button")].map(row => row.getAttribute("aria-description"));
  try {
    expect(view.container.querySelector(".activity-fold .activity-time")?.textContent).toBe("");
    expect(hints()).toEqual(["展开原始记录", "展开 2 段零碎内容"]);
    expect(view.container.querySelector(".private-mark")?.getAttribute("title")).toBe("不用于问答和整理，AI 工具也无法读取");
    await click(view.container.querySelector(".activity-button"));
    expect(hints()).toEqual(["收起原始记录", "收起 2 段零碎内容"]);
  } finally { await view.unmount(); }
});
