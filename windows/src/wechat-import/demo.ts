import type { ImportAction, ImportView } from "./types";

const first = new Date(2026, 11, 1, 10, 0).getTime();
let demo: ImportView | null = {
  ticket: 1, state: "form", count: 4, first, last: first + 180_000,
  speakers: ["小松", "小桥", "小河"], suggested: "周末步道", choice: 0, canSave: true,
};
export function demoImport(action?: ImportAction) {
  if (action?.type === "choose" && demo?.state === "form") demo = { ...demo, choice: action.choice };
  if (action?.type === "save") demo = { ticket: 1, state: "saved", saved: 3, skipped: 1, previous: 0 };
  if (action?.type === "close") demo = null;
  return demo;
}
