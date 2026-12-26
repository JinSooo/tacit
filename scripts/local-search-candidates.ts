// A bounded, offline experiment. No clients, persistent index, model, answer or public API here.
import { isDeepStrictEqual } from "node:util";
import { AgentReads } from "../hub/src/agent.ts";
import contract from "../hub/src/ask-contract.json";
import { applyAskScope, parseAskScope, type AskScope } from "../hub/src/ask-scope.ts";
import type { AskQuery } from "../hub/src/ask.ts";
import type { HubDB } from "../hub/src/db.ts";
import { eligibleDistillRoot } from "../hub/src/distill/segment-exclusion.ts";
import { notApprovalReviewSql } from "../hub/src/distill/session-purpose.ts";
import { newestCorrection, publicRecord } from "../hub/src/record-catalog.ts";
import { AUDIO_SOURCES, isAgentSessionRecord, isWeChatSource, sourceList, WECHAT_SOURCES } from "../hub/src/record-sources.ts";
import { AGENT_SESSION_SOURCES } from "../packages/record/agent-tools.ts";
import { timedTranscriptRows } from "../packages/record/conversation-transcript.ts";
import { splitSession } from "../packages/record/session-dialogue.ts";
import type { RecordContext } from "../packages/record/index.ts";

export const limits = { excerpts: 4, anchors: 12, gapMs: 45_000, plans: 4 } as const;
export const arms = ["first", "filtered", "adjacent", "compound", "overlap"] as const;
export type Arm = typeof arms[number];
export type Passage = {
  record_id: string; version_id: string; source: string; device: string; t_start: string;
  lines: { line_index: number; quote: string }[];
};
export type Candidate = {
  mode: "original" | "follow-up" | "split" | "compound" | "overlap"; passages: Passage[];
};
type Input = { question: string; scope: AskScope; queries: AskQuery[]; initial: Pick<Passage, "record_id" | "version_id">[] };
type Row = Omit<Passage, "lines"> & {
  body: string; t_end: string | null; context: string | null; source_ref: string | null;
};
type Selection = { terms: string[]; anchor: string; from: string; to: string; source: string | null };

const rule = (key: keyof typeof contract.rules.guards) => new RegExp(contract.rules.guards[key], "iu");
const proposal = rule("proposal"), decision = rule("decision"), change = rule("change");
const protectedPart = rule("protectedCompound"), generic = rule("generic");
const question = /[?？]|(?:哪里|哪儿|哪[天个种位款]|几[点天时]|什么|多少|怎么|为何|为什么|是否|能否|请问|谁来)|(?:吗|么|呢|没有|了没)[呀啊嘛。！]*$/u;
const request = /帮(?:忙|我)|麻烦|请(?:再|查|核|确认|告知)|想知道|再问|能不能|有没有|是不是|可不可以|(?:查|看|核实|确认)一下/u;
const unsettled = /等(?:待)?审批|[仍还]在(?:讨论|商量|研究)|待拍板/u;
function weak(text: string) {
  return question.test(text) || request.test(text) || ((proposal.test(text) || unsettled.test(text)) && !decision.test(text));
}
const fold = (s: string) => s.normalize("NFKC").toLowerCase();
const continuation = /^(?:[这那][个件批份笔款次边里场套单项辆家台条]|它们?|他们的|刚才(?:说的|那|这))/u;
const other = /另(?:外|一|个|有)|别的|换(?:一)?个|至于|再说|顺便|其他/u;
const reference = /刚才|原先|前面|上面|上一句|之前|原来/u;
const ordinal = /(?:[a-z]+-?)?\d+[a-z\d-]*/giu;
const ids = (s: string): string[] => s.match(ordinal) ?? [];
const numbered = /(?:订单|工单|批次|单号|货号|编号)[号为是:\s]*((?:[a-z]+-?)?\d+[a-z\d-]*)?/iu;
const supported = sourceList([...AUDIO_SOURCES, ...WECHAT_SOURCES, ...AGENT_SESSION_SOURCES, "manual.note"]);

// Never splice strings across a boundary, including the fragments of an identifier.
function contains(text: string, term: string) {
  return /\d/u.test(term) && /^[a-z\d-]+$/iu.test(term) ? ids(text).includes(term) : text.includes(term);
}
function matchTerm(term: string, texts: string[]): number {
  const found = (part: string) => texts.some(text => contains(text, part));
  if (found(term)) return 0;
  if (!/^\p{Script=Han}{4,8}$/u.test(term) || protectedPart.test(term) || generic.test(term)) return Infinity;
  // Split only a secondary term. Both halves have to survive. The looser arm tests the cost of dropping one.
  for (let i = 2; i <= term.length - 2; i++) if (found(term.slice(0, i)) && found(term.slice(i))) return 1;
  for (let i = 0; i < term.length - 1; i++) if (found(term.slice(i, i + 2))) return 2;
  return Infinity;
}

function selections(input: Input) {
  const out: Selection[] = [];
  for (const raw of input.queries.slice(0, limits.plans)) {
    const q = applyAskScope(raw, input.scope);
    if (!q?.from || !q.to || q.keywords.length > 120) continue;
    const [anchor, ...terms] = fold(q.keywords).trim().split(/\s+/u);
    if (!terms.length || terms.length > 4 || anchor.length < 2 || !fold(input.question).includes(anchor) ||
        generic.test(anchor) || !/^[\p{L}\p{N}-]+$/u.test(anchor)) continue;
    out.push({ anchor, terms, from: q.from, to: q.to, source: q.source });
  }
  return out;
}

const passage = ({ record_id, version_id, source, device, t_start, body }: Row): Passage => ({
  record_id, version_id, source, device, t_start,
  lines: body.split("\n").map((quote, line_index) => ({ line_index, quote })),
});

// Keep this resolution separate from search. Even a strict hit can point at a historical version.
// Each read is by root time and source. A superseded body is never returned as an extra quote.
export function reader(hub: HubDB, scope: AskScope) {
  const checked = parseAskScope(scope);
  if (!checked?.from || !checked.to || checked.marked_only ||
      Date.parse(checked.to) - Date.parse(checked.from) > 86_400_000) throw Error("Expected a bounded, unmarked day");
  const stmt = hub.db.prepare<[string, number, number, string | null, string | null, number], Row>(`
    SELECT r.id AS record_id,v.id AS version_id,r.source,r.device,r.t_start,r.t_end,r.context,r.source_ref,v.body
    FROM records r JOIN records v ON v.id=coalesce(${newestCorrection("r.id")},r.id)
    WHERE r.id=? AND r.source IN (${supported}) AND r.t_start_ms BETWEEN ? AND ?
      AND (? IS NULL OR r.source=?) AND length(v.body) BETWEEN 1 AND ?
      AND ${publicRecord} AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}`);
  const from = Date.parse(checked.from), to = Date.parse(checked.to);
  return (id: string) => {
    const row = stmt.get(id, from, to, checked.source ?? null, checked.source ?? null, contract.rules.quoteChars);
    if (row && AUDIO_SOURCES.has(row.source) && timedTranscriptRows(row.body, row.t_start, row.source)
      .some(t => t.at_ms < from || t.at_ms > to)) return null;
    return row;
  };
}

export function stillCurrent(hub: HubDB, scope: AskScope, candidate: Candidate) {
  const get = reader(hub, scope);
  return candidate.passages.length > 0 && hub.db.transaction(() => candidate.passages.every(original => {
    const row = get(original.record_id);
    return row && isDeepStrictEqual(passage(row), original);
  }))();
}

function utterance(row: Row) {
  if (row.body.includes("\n")) return;
  const ctx: RecordContext = JSON.parse(row.context ?? "null") ?? {};
  const base = [row.device, row.source, ctx.app ?? null];
  if (AUDIO_SOURCES.has(row.source)) {
    const [turn] = timedTranscriptRows(row.body, row.t_start, row.source);
    if (!turn?.clock || !/^(?:我|对方\s*\d+)$/u.test(turn.label) || !row.t_end ||
        turn.at_ms < Date.parse(row.t_start) || turn.at_ms > Date.parse(row.t_end)) return;
    return { key: JSON.stringify([...base, turn.label]), text: fold(turn.text), ms: turn.at_ms };
  }
  if (isWeChatSource(row.source)) {
    const sender = ctx.extra?.sender;
    if (!ctx.chat || typeof sender !== "string" || !sender.trim()) return;
    return { key: JSON.stringify([...base, ctx.chat, sender, ctx.extra?.from_me]), text: fold(row.body), ms: Date.parse(row.t_start) };
  }
  if (isAgentSessionRecord(row.source)) {
    const session = row.source_ref?.match(/^([^#]+)#\d{4}-\d\d-\d\dT[\d:.]+Z(?:#\d+)?$/u)?.[1];
    const { lead, turns } = splitSession(row.body);
    if (!session || lead || turns.length !== 1 || turns[0].role !== "我") return;
    return { key: JSON.stringify([...base, session, ctx.repo, ctx.cwd, ctx.extra?.provider]), text: fold(turns[0].text), ms: Date.parse(row.t_start) };
  }
}

function adjacent(a: Row, b: Row, selection: Selection): Candidate | undefined {
  const left = utterance(a), right = utterance(b);
  if (!left || !right || left.key !== right.key || right.ms <= left.ms || right.ms - left.ms > limits.gapMs ||
      !continuation.test(right.text) || weak(right.text) || weak(left.text)) return;
  const { anchor, terms } = selection;
  if (left.ms < Date.parse(selection.from) || right.ms > Date.parse(selection.to)) return;
  if (!contains(left.text, anchor) || contains(right.text, anchor)) return;
  // Never infer the order, batch or other numeric subject from a neighbouring turn.
  const first = numbered.exec(left.text), second = numbered.exec(right.text);
  if ((first || second) && (!first?.[1] || first[1] !== second?.[1])) return;
  if ([...ids(left.text), ...ids([anchor, ...terms].join(" "))].some(id => !ids(right.text).includes(id))) return;
  const parts = left.text.split(anchor);
  const before = Math.max(...terms.map(t => matchTerm(t, parts)));
  const both = Math.max(...terms.map(t => matchTerm(t, [...parts, right.text])));
  const rest = terms.reduce((s, t) => s.replaceAll(t, ""), right.text.replace(continuation, ""));
  if (both > 1 || other.test(right.text) || !rest.replace(/[的\p{P}\s]/gu, "")) return;
  // A second decision on a different field does not revise the first. Require an explicit back-reference.
  if (before <= both && (!change.test(right.text) || !reference.test(right.text))) return;
  return { mode: before <= both ? "follow-up" : both === 0 ? "split" : "compound", passages: [passage(a), passage(b)] };
}

function include(initial: Candidate[], additions: Candidate[]) {
  // A pair consumes two places, atomically. Do not evict an unrelated first-round hit to fit it.
  for (const group of additions) {
    const ids = new Set(group.passages.map(p => p.record_id));
    const rest = initial.filter(c => !ids.has(c.passages[0].record_id));
    if (rest.length + group.passages.length <= limits.excerpts) return [group, ...rest];
  }
  return initial;
}

export function localCandidates(hub: HubDB, input: Input) {
  return hub.db.transaction(() => {
    const get = reader(hub, input.scope), reads = new AgentReads(hub);
    const seen = new Map<string, Row | null>();
    function read(id: string) {
      if (!seen.has(id)) seen.set(id, get(id) ?? null);
      return seen.get(id);
    }
    const initial = input.initial.slice(0, limits.excerpts).flatMap(ref => {
      const row = read(ref.record_id);
      return row?.version_id === ref.version_id ? [row] : [];
    });
    const original = (row: Row): Candidate => ({ mode: "original", passages: [passage(row)] });
    const first = initial.map(original);
    const filtered = initial.filter(row => !row.body.split("\n").every(weak)).map(original);
    const exact: Candidate[] = [], compound: Candidate[] = [], overlap: Candidate[] = [];
    const anchors = new Map<string, Row[]>();
    // Select the immediate next root before applying privacy/eligibility checks. An ineligible turn
    // blocks the pair, even when a later public turn would match the requested terms.
    const next = hub.db.prepare<[string, string, number, number, string], { id: string; ms: number }>(`
      SELECT id,t_start_ms AS ms FROM records WHERE device=? AND source=? AND t_start_ms BETWEEN ? AND ?
      AND id<>? ORDER BY t_start_ms,id LIMIT 2`);
    for (const spec of selections(input)) {
      const { anchor, terms, from, to, source } = spec;
      if (source === "manual.note" && (filtered.length || !terms.some(t => /^\p{Script=Han}{4,8}$/u.test(t)))) continue;
      const key = JSON.stringify([anchor, from, to, source]);
      if (!anchors.has(key)) {
        const args = new URLSearchParams({ q: anchor, from, to, limit: String(limits.anchors) });
        if (source) args.set("source", source);
        const hits = reads.askRead("search", args).value.records as { id: string }[];
        const roots = new Set(hits.map(h => hub.rootId(h.id.slice(2))));
        anchors.set(key, [...roots].flatMap(id => {
          const row = id && read(id);
          return row && (!source || row.source === source) && Date.parse(row.t_start) >= Date.parse(from) &&
            Date.parse(row.t_start) <= Date.parse(to) ? [row] : [];
        }));
      }
      for (const a of anchors.get(key)!) {
        if (a.source === "manual.note" && !filtered.length && !weak(a.body) && !a.body.includes("\n")) {
          const text = fold(a.body), offset = text.indexOf(anchor);
          if (offset < 0) continue;
          const parts = [text.slice(0, offset), text.slice(offset + anchor.length)];
          const cost = Math.max(...terms.map(t => matchTerm(t, parts)));
          if (cost === 1) compound.push({ mode: "compound", passages: [passage(a)] });
          if (cost === 2) overlap.push({ mode: "overlap", passages: [passage(a)] });
        }
        if (!utterance(a)) continue;
        const start = Date.parse(a.t_start);
        const [one, two] = next.all(a.device, a.source, start, Math.min(Date.parse(to), start + limits.gapMs), a.record_id);
        // Do not lift two turns out of a longer exchange. The third could already retract the second.
        if (!one || one.ms === start || two) continue;
        const b = read(one.id);
        if (!b) continue;
        const candidate = adjacent(a, b, spec);
        if (candidate) (candidate.mode === "compound" ? compound : exact).push(candidate);
      }
    }
    const paired = include(filtered, exact);
    const pieces = paired === filtered ? include(filtered, compound) : paired;
    const relaxed = pieces.length ? pieces : include(filtered, overlap);
    const results: Record<Arm, Candidate[]> = { first, filtered, adjacent: paired, compound: pieces, overlap: relaxed };
    return { results, lookups: anchors.size, inspected: [...seen.values()].filter((row): row is Row => !!row).map(passage) };
  })();
}
