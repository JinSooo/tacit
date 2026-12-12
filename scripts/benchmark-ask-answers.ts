// Full-answer path shared by the two synthetic benchmarks. The model only ever receives
// the production request. The key, topic labels and comparison are local to this file.
import { strict as assert } from "node:assert";
import { appendFileSync, writeFileSync } from "node:fs";
import Ajv from "ajv";
import { ask, PLAN_SCHEMA, ANSWER_SCHEMA, type AskQuery } from "../hub/src/ask.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import type { setup } from "../hub/test/helpers.ts";
import { codex, type Usage } from "./benchmark-synthetic-model.ts";

type Sentence = { text: string; cites: number[] };
type Turn = {
  seen: string[]; decision: "answer" | "need_more"; queries: AskQuery[]; sentences: Sentence[];
};
type Reply = { status: "answered" | "not_found"; reply?: Sentence[]; refs?: string[] };
export type Recording = Reply & { id: number; question: string; topic: string; seq: Turn[] };
type Trial = {
  id: number; question: string; scope: object; now: number; target: string;
  plan: { queries: AskQuery[]; date_range: { from: string; to: string } | null };
  inspect: (prompt: string) => string[];
  label: (quote: string) => string | undefined;
  before?: Recording;
};

const valid = new Ajv({ strict: false }).compile(ANSWER_SCHEMA);
const render = (result: Reply) => result.reply?.map(s => s.text + " [" + s.cites.join(",") + "]").join("<br>") ?? result.status;

export async function runAnswers(ctx: ReturnType<typeof setup>, trials: Trial[], mode: "--replay-answers" | "--codex-answers", file?: string) {
  const live = mode === "--codex-answers";
  if (live) {
    assert(file);
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  } else console.log("| 题号 | 改前返回 | 改后返回 |\n| ---: | --- | --- |");
  let found = 0, cited = 0, answered = 0, sent = 0, requests = 0;
  for (const trial of trials) {
    const { id, question, scope, plan, before } = trial;
    const seq: Turn[] = [], usage: Usage[] = [];
    const result = await ask(ctx.db, { question, scope, language: "zh" }, {
      dataDir: ctx.dir, now: () => trial.now, model: { async complete<T>(req: LLMRequest) {
        if (req.schema === PLAN_SCHEMA) return { ok: true as const, data: plan as T, ms: 0 };
        assert(req.schema === ANSWER_SCHEMA && seq.length < 2);
        const seen = trial.inspect(req.prompt);
        let output: unknown;
        if (live) {
          const response = await codex(req);
          usage.push(response.usage);
          output = response.data;
        } else {
          const saved = before?.seq[seq.length];
          assert(saved, "Unrecorded answer request for " + id);
          // A spare lookup may append evidence. Never replay a citation against a different passage.
          assert.deepEqual(seq.length ? seen.slice(0, saved.seen.length) : seen, saved.seen, "Candidate order changed for " + id);
          for (const s of saved.sentences) for (const n of s.cites) assert(n > 0 && n <= saved.seen.length);
          output = { status: saved.decision, queries: saved.queries, sentences: saved.sentences };
        }
        assert(valid(output), "Malformed model answer " + id);
        const data = output as { status: Turn["decision"]; queries: AskQuery[]; sentences: Sentence[] };
        seq.push({ seen, decision: data.status, queries: data.queries, sentences: data.sentences });
        return { ok: true as const, data: data as T, ms: 0 };
      } },
    });
    assert(result.status !== "error" && seq.length > 0, "Unscored question " + id);
    const last = seq.at(-1)!.seen;
    const refs = result.status === "answered" ? result.evidence.map(item => {
      const label = trial.label(item.quote);
      assert(label && label === last[item.n - 1] && item.source === "manual.note", "Citation mismatch " + id);
      return label;
    }) : [];
    const reply = result.status === "answered" ? result.sentences : undefined;
    const after = { status: result.status, reply, refs };
    const targetFound = last.includes("t" + id), targetCited = refs.includes("t" + id);
    const excerpts = seq.reduce((n, turn) => n + turn.seen.length, 0);
    sent += excerpts;
    requests += seq.length;
    found += Number(targetFound);
    cited += Number(targetCited);
    answered += Number(!!reply);
    if (live) {
      appendFileSync(file!, JSON.stringify({ id, question, plan, queries: result.queries, seq, ...after, target: trial.target,
        targetFound, targetCited, excerpts, usage }) + "\n");
    } else {
      assert(before && before.seq.length === seq.length);
      console.log("| " + id + " | " + render(before) + " | " + render(after) + " |");
      if (before.refs?.includes("t" + id)) assert(targetCited, "Lost a supported answer " + id);
      if (id === 8 || id === 38) assert.deepEqual(refs, [id === 8 ? "d8" : "t38"]);
      if (id === 86) assert(targetCited && render(after).includes("清淡") && !refs.includes("t87"));
      if (id === 79) assert(targetCited && render(after).includes("两米六"));
      if (before.status === "not_found") assert.equal(after.status, "not_found");
      if (refs.length === 1 && refs[0] === "d" + id) assert(render(after).includes("未找到定论"));
      if (JSON.stringify(before.seq.map(r => r.seen)) !== JSON.stringify(seq.map(r => r.seen))) {
        console.error(JSON.stringify({ id, previous: before.seq.map(r => r.seen), current: seq.map(r => r.seen) }));
      }
    }
  }
  console.log(JSON.stringify({ mode, questions: trials.length, requests, excerpts: sent, found, answered, cited }));
}
