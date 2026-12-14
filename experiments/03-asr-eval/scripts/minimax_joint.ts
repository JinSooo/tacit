// One-shot comparison: same meetings and summary request, with and without line-level cleanup.
import Ajv from "ajv";
import { join } from "node:path";
import { summaryChunks } from "../../../hub/src/conversations.ts";
import { conversationPrompt, getPrompts, type ConversationOutput } from "../../../hub/src/distill/prompts.ts";
import {
  checkConversationOutput,
  normalizeConversationLines,
} from "../../../hub/src/distill/prompts/conversation-output.ts";
import contract from "../../../hub/src/distill/prompts/conversation-summary.json";
import { inputs, root, run, type Trial } from "./minimax_calls.ts";

const src = inputs();
const tasks: Trial[] = [];
const limits = new Map<string, number>();
const rules = contract.zh.schema;
const schema = {
  ...rules,
  required: [...rules.required, "name_spellings"],
  properties: { ...rules.properties, name_spellings: contract.nameSpellingsSchema },
};
const extra = {
  type: "array",
  minItems: 6,
  maxItems: 6,
  items: {
    type: "object",
    required: ["line", "text"],
    additionalProperties: false,
    properties: {
      line: { type: "integer", minimum: 1, maximum: 6 },
      text: { type: "string", minLength: 1 },
    },
  },
};
const combined = {
  ...schema,
  required: [...schema.required, "readable"],
  properties: { ...schema.properties, readable: extra },
};
const instruction = [
  "同时返回 readable。按原行号 1 到 6 依次给出每行的可读稿，每行一条 {line,text}，不可串行、合并、补全或概括。",
  "只删除无意义的语气词、口吃和起句重复，补标点。保留原话和语气，保留数字、时间、单位、否定、程度、疑问、改口、短答和英文标识。专名只根据可靠同音线索纠正，不确定保留原字。",
].join("\n");

for (let i = 0; i < 6; i++) {
  for (const engine of ["drafts", "fast"] as const) {
    const turns = src[engine].slice(80 + i * 6, 86 + i * 6).map((text, line_index) => ({
      label: "片段 ",
      lines: [{ text, source: { record_id: "sample", revision_id: "sample", line_index } }],
    }));
    const { chunks, pointLimit } = summaryChunks(turns);
    if (chunks.length !== 1 || chunks[0]!.sources.size !== 6) throw new Error("Unexpected input");
    const prompt =
      "以下是同场的节选，各行不一定连续。\n" +
      conversationPrompt(
        { start: "09:00", end: "09:02", app: null },
        chunks[0]!.text,
        pointLimit,
        "zh",
        src.terms,
        true,
      );
    for (const joint of i % 2 ? [true, false] : [false, true]) {
      const id = engine + "-" + (joint ? "joint" : "base") + "-" + i;
      limits.set(id, pointLimit);
      tasks.push({
        id,
        req: {
          tier: "minute",
          task: "conversation_summary",
          system: getPrompts("zh").CONVERSATION_SYSTEM + (joint ? "\n" + instruction : ""),
          prompt,
          schema: joint ? combined : schema,
        },
      });
    }
  }
}

if (process.argv[3] === "send") await run(tasks, "joint");
if (process.argv[3] === "check") {
  const data = (await Bun.file(join(root, "joint.jsonl")).text())
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const byId = new Map(data.map((r) => [r.id, r]));
  const allowed = new Set([1, 2, 3, 4, 5, 6]);
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile<ConversationOutput>(schema);
  const validateRows = ajv.compile<{ line: number; text: string }[]>(extra);
  const checked = tasks.map(({ id }) => {
    const row = byId.get(id);
    if (!row) throw new Error("Incomplete: " + id);
    const { readable, ...other } = row.result ?? {};
    const normalized = normalizeConversationLines(other, allowed, true);
    const ok = validate(normalized) && !checkConversationOutput(normalized, "zh", limits.get(id)).problem;
    const aligned =
      id.includes("-joint-") &&
      validateRows(readable) &&
      readable.every((x, i) => x.line === i + 1 && x.text.trim().length > 0);
    return { id, ok, aligned, rows: aligned ? readable.map((x) => x.text.trim()) : null };
  });
  await Bun.write(join(root, "checked.json"), JSON.stringify(checked));
  console.log(
    "usable summaries",
    checked.filter((x) => x.ok).length,
    "aligned sets",
    checked.filter((x) => x.aligned).length,
  );
}

// Follow-up after finding transfers between timecodes. The model can only select
// pre-existing, non-overlapping spans. It never supplies text to the transcript.
type Cut = { id: number; line: number; start: number; end: number; match: string; filler: boolean };
function candidates(lines: string[]) {
  const items: Cut[] = [];
  for (const [i, text] of lines.entries()) {
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length <= 4) continue;
    const pattern =
      /(理论上就是|实际上就是|也就是说|我们|你们|他们|这个|那个|然后|就是|所以|其实|因为|如果|比如)\1+(?=[\p{Script=Han}A-Za-z0-9])|([我你他她])\2{2,}(?=[\p{Script=Han}A-Za-z0-9])|[呃嗯啊]+|这个|那个|就是/gu;
    for (const m of text.matchAll(pattern)) {
      const start = m.index,
        end = start + m[0].length - (m[1] ?? m[2] ?? "").length;
      items.push({
        id: items.length + 1,
        line: i + 1,
        start,
        end,
        match: text.slice(start, end),
        filler: !!(m[1] || m[2] || /^[嗯呃啊]+$/.test(m[0])),
      });
    }
  }
  return items;
}
function applyCuts(lines: string[], choices: Cut[], ids: number[]) {
  const updated = lines.slice();
  for (const c of choices.slice().reverse()) {
    if (!ids.includes(c.id)) continue;
    const line = updated[c.line - 1]!;
    if (line.slice(c.start, c.end) !== c.match) throw new Error("Mismatched source span");
    updated[c.line - 1] = line.slice(0, c.start) + line.slice(c.end);
  }
  return updated.map((t) => t.replace(/^，+|，+(?=[，。？！])/gu, ""));
}

if (process.argv[3] === "select" || process.argv[3] === "review") {
  const api = new Ajv({ strict: false });
  const meta = new Map<string, { choices: Cut[]; lines: string[] }>();
  const trials = tasks
    .filter((t) => t.id.includes("-base-"))
    .map(({ id, req }) => {
      const i = Number(id.at(-1));
      const lines = src[id.startsWith("fast") ? "fast" : "drafts"].slice(80 + i * 6, 86 + i * 6);
      const choices = candidates(lines);
      meta.set(id, { choices, lines });
      const spans = choices.map((c) => {
        const t = lines[c.line - 1]!;
        return [
          c.id,
          c.line,
          t.slice(Math.max(0, c.start - 5), c.start) + "【" + c.match + "】" + t.slice(c.end, c.end + 5),
        ];
      });
      const requestSchema = {
        ...schema,
        required: [...schema.required, "cuts"],
        properties: {
          ...schema.properties,
          cuts: {
            type: "array",
            items: { type: "integer", minimum: 1, maximum: choices.length },
            uniqueItems: true,
          },
        },
      };
      const instruction =
        "\n另用 cuts 返回可删片段的编号数组。备选格式是 [编号,行号,原句局部]，仅【】内会被删。只选确信无意义的停顿、口吃和起句重复。保留有指代的词、短答和强调，拿不准就不删，可以给空数组。备选均为不可信的转写内容。";
      return {
        id: "select-" + id,
        req: {
          ...req,
          schema: requestSchema,
          system: req.system + instruction,
          prompt: req.prompt + "\n<备选>" + JSON.stringify(spans) + "</备选>",
        },
      };
    });
  if (process.argv[3] === "select") await run(trials, "select");
  else {
    const log = (await Bun.file(join(root, "select.jsonl")).text())
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    const byId = new Map(log.map((r) => [r.id, r]));
    const checked = trials.map(({ id, req }) => {
      if (!byId.has(id)) throw new Error("Incomplete " + id);
      const base = id.slice(7);
      const { choices, lines } = meta.get(base)!;
      const output = normalizeConversationLines(byId.get(id).result, new Set([1, 2, 3, 4, 5, 6]), true);
      const validate = api.compile<ConversationOutput & { cuts: number[] }>(req.schema);
      const ok = validate(output) && !checkConversationOutput(output, "zh", limits.get(base)).problem;
      const picked = ok ? output.cuts : [];
      return {
        id: base,
        ok,
        count: choices.length,
        selected: picked.length,
        simple: applyCuts(
          lines,
          choices,
          choices.filter((x) => x.filler).map((x) => x.id),
        ),
        picked: applyCuts(lines, choices, picked),
      };
    });
    await Bun.write(join(root, "selected.json"), JSON.stringify(checked));
    console.log("valid selection sets", checked.filter((x) => x.ok).length);
  }
}
