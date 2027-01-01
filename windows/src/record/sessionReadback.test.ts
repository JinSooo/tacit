import { test, expect } from "bun:test";
import dialogues from "../../../schema/fixtures/session-dialogue.json";
import sample from "../../../schema/fixtures/session-source.json";
import type { HistoryRecord } from "../backendTypes";
import { sessionReadback } from "./sessionReadback";
for (const scene of dialogues)
  test(scene.name, () => {
    const { lead, turns } = sessionReadback({
      ...sample.record,
      body: scene.body,
      context: undefined,
    } as HistoryRecord);
    expect(turns.map(({ role, text }) => [role, text])).toEqual(scene.turns);
    expect(lead).toBe(scene.lead ?? "");
  });
