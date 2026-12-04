import { expect, test } from "bun:test";
import cases from "../../schema/fixtures/session-dialogue.json";
import { sessionDialogue } from "../src/distill/quotes.ts";

// 后台只取有发言人的段落来核对原话，`lead` 由显示端保留。
for (const sample of cases) test("共享 AI 会话分段：" + sample.name, () => {
  expect(sessionDialogue(sample.body).map(t => [t.role!, t.text])).toEqual(sample.turns);
});
