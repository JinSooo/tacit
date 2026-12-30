import { afterAll, beforeAll, expect, test } from "bun:test";
import sample from "../../../schema/fixtures/session-source.json";
import { installDom, removeDom, render } from "../testing";
import { SessionBody } from "./SessionBody";
import { sessionReadback } from "./sessionReadback";

beforeAll(installDom);
afterAll(removeDom);

const record = { ...sample.record, title: "纸鸢样机" };

test("an embedded reply label stays in the prompt and UTF-16 offsets still lead to the original words", async () => {
  const { turns } = sessionReadback(record);
  expect(turns.map(turn => turn.role)).toEqual(sample.speakers);
  expect(turns.map(turn => Date.parse(turn.at!))).toEqual(sample.times);
  expect(turns[0].text).toContain("[AI] 这是我粘贴的回复");
  const start = record.body.indexOf("粘贴");
  const view = await render(<SessionBody record={record} lang="zh" hit={{ start, end: start + 2 }} />);
  try {
    expect(view.container.querySelectorAll("dt")).toHaveLength(3);
    expect(view.container.querySelector("dd mark")?.textContent).toBe("粘贴");
    expect([...view.container.querySelectorAll("time")].map(el => Date.parse(el.dateTime))).toEqual(sample.times);
  } finally { await view.unmount(); }
});

test("broken session clocks fall back to the unmodified transcript, without invented speakers or timestamps", () => {
  for (const clock of [...sample.invalid, 0, null]) {
    expect(sessionReadback({ ...record, context: { extra: { session_turn_ms: clock } } })).toEqual({ lead: record.body, turns: [] });
  }
  expect(sessionReadback({ ...record, corrects: "synthetic" }).turns).toEqual([]);
});

test("offline edits keep literal speaker markers even when the projection has no corrects field", async () => {
  const edit = sample.projectedEdit;
  expect(sessionReadback(edit)).toEqual({ lead: edit.body, turns: [] });
  const restored = { ...edit, version_id: edit.id };
  expect(sessionReadback(restored).turns.map(item => item.role)).toEqual(["我", "AI"]);
  const view = await render(<SessionBody record={edit} lang="zh" />);
  try {
    expect(view.container.querySelector(".record-session")).toBeNull();
    expect(view.container.querySelector(".raw-body")?.textContent).toBe(edit.body);
  } finally { await view.unmount(); }
});
