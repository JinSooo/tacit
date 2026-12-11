import { expect, test } from "bun:test";
import { conversationStep, type LLM } from "../src/distill/run.ts";
import { updateGeneral } from "../src/general-settings.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { fixture, setup, ingestMacCapture } from "./helpers.ts";

const base = Date.parse("2026-11-11T09:00:00+09:00");
const stamp = (ms: number) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 19) + "+09:00";

// Baseline request counts and system + user characters measured at f50e0f5d^1.
for (const [minutes, chars, run, baselineCalls, baselineChars] of [
  [30, 16, 3, 1, 10001],
  [60, 16, 3, 1, 19361],
  [60, 16, 8, 1, 17261],
  [90, 16, 3, 3, 30277],
  [150, 24, 4, 4, 66814],
  [240, 20, 3, 5, 93871],
] as const) {
  test(`numbered summary input budget: ${minutes} min, ${chars} chars, same speaker for ${run}`, async () => {
    const ctx = setup();
    try {
      updateGeneral(ctx.db, { language: "zh" });
      const records = [];
      let count = 0;
      for (let s = 0; s < minutes * 60; s += 30) {
        const lines = [];
        for (let u = 0; u < 30; u += 4) {
          const who = Math.floor(count / run) % 2 ? "对方 1" : "我";
          const text = (`第${count++}句` + "核对样品清单和入库顺序再确认到货时间".repeat(3)).slice(0, chars - 1) + "。";
          lines.push(`[${stamp(base + (s + u) * 1000).slice(11, 19)}] ${who}：${text}`);
        }
        records.push(fixture({ source: "mac.audio", source_ref: `c-${s}`, kind: "span",
          t_start: stamp(base + s * 1000), t_end: stamp(base + (s + 30) * 1000),
          title: "对话", body: lines.join("\n"), capture: { method: "asr" }, context: { app: null } }));
      }
      ingestMacCapture(ctx.db, records);
      let calls = 0, input = 0;
      const seen = new Set<string>();
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        calls++;
        input += req.prompt.length + req.system.length;
        for (const match of req.prompt.matchAll(/第(\d+)句/g)) seen.add(match[1]!);
        return { ok: true, data: { title: "盘点", summary: "核对了清单。", points: [] } as T, ms: 1 };
      } };
      await conversationStep({ db: ctx.db, llm }, base + (minutes + 20) * 60_000);
      const metrics = { calls, input, seen: seen.size };

      expect(metrics, JSON.stringify(metrics)).toEqual({
        calls: baselineCalls, input: expect.any(Number), seen: count,
      });
      expect(input, JSON.stringify(metrics)).toBeLessThanOrEqual(Math.floor(baselineChars * 1.15));
    } finally {
      ctx.cleanup();
    }
  });
}
