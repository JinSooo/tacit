// Offline, synthetic retrieval experiment. This entry point accepts no database, model or input path.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type RecordV1, ulid } from "../packages/record/index.ts";
import { speakerParts, splitLine } from "../packages/record/conversation-line.ts";
import { AgentReads } from "../hub/src/agent.ts";
import { receiptTransaction } from "../hub/src/history-durability.ts";
import { publicRecord, recordTextHash } from "../hub/src/record-catalog.ts";
import { readRecordQuote } from "../hub/src/record-quote.ts";
import { expireScreenTextBatch, screenTextRetentionMs } from "../hub/src/screen-text-retention.ts";
import { fixture, setup } from "../hub/test/helpers.ts";

const dayMs = 86_400_000, radius = 60_000, pageSize = 8, budget = 4;
const iso = (ms: number) => new Date(ms).toISOString();
const clock = (ms: number) => iso(ms + 8 * 3600_000).slice(11, 19);
const digest = "f51e6b0f3666937b55ee51233caf09d00d0b8fd1b4916647345604d69cc0d545";
type Group = "development" | "holdout";
type Voice = "self" | "other";
type Device = "mac" | "mac2" | "win";
type Event = {
  kind: Voice | "unknown" | "ai" | "ocr" | "description" | "frame" | "window";
  s?: number; day?: number; device?: Device; text?: string; edit?: string; en?: boolean;
  window?: string; state?: "private" | "withdraw" | "delete";
};
type Scene = {
  id: string; at: string; day?: number; device?: Device; question: string; cue: string; term: string;
  who: Voice; events: Event[]; gold: number[]; old?: number[]; anchor?: number;
};
const devices = { mac: "mac-aaaaaaaa", mac2: "mac-bbbbbbbb", win: "win-aaaaaaaa" };
type Query = { device: string; from: number; to: number; cue: string; term: string; who: Voice };
type Label = { key: string; event: Event; root: RecordV1; version: RecordV1 };
type Hub = ReturnType<typeof setup>["db"];

function sample(event: Event, device: Device, ms: number): RecordV1 {
  const platform = device === "win" ? "windows" : "mac";
  const { kind, text = "", window = "图册" } = event;
  const base = { device: devices[device], t_start: iso(ms), sensitivity: event.state === "private" ? "private" : "normal" } as const;
  if (kind === "ai") return fixture({ ...base, source: "codex.session", title: "合成会话", source_ref: ulid(),
    body: "[AI] " + text, capture: { method: "file" } });
  if (kind === "self" || kind === "other" || kind === "unknown") {
    const tag = kind === "self" ? "我：" : kind === "other" ? "对方 1：" : "";
    return fixture({ ...base, source: platform + ".audio", kind: "span", t_end: iso(ms + 3_000),
      title: "合成录音", body: `[${clock(ms)}] ${tag}${text}`, capture: { method: "asr" } });
  }
  const frame = kind === "description" || kind === "frame";
  const label = kind === "description" ? (event.en ? "Visual inference · " : "画面推测 · ") + text :
    frame ? "窗口截图 " + clock(ms) : window;
  return fixture({ ...base, source: platform + ".screen", ...(frame ? {} : { kind: "span", t_end: iso(ms + 5_000) }),
    title: "图板 · " + label, body: kind === "ocr" ? text : "", capture: { method: kind === "description" ? "api" : "ocr" },
    context: { app: "example.board", window, ...(frame && { extra: { visual_frame: 1 } }) } });
}

function seed(db: Hub, date: string, cases: Scene[], now: number) {
  const labels = new Map<string, Label>();
  const queries = cases.map(scene => {
    assert(scene.question.includes(scene.cue) && scene.question.includes(scene.term));
    const from = Date.parse(date + "T00:00:00+08:00") + (scene.day ?? 0) * dayMs;
    const at = Date.parse(date + "T" + scene.at + "+08:00") + (scene.day ?? 0) * dayMs;
    const device = scene.device ?? "mac";
    const rows = scene.events.map((event, index) => {
      const root = sample(event, event.device ?? device, at + (event.day ?? 0) * dayMs + (event.s ?? 0) * 1000);
      const put = (record: RecordV1) => {
        const result = db.ingest([record]);
        assert.equal(result.accepted, 1, JSON.stringify(result.rejected));
      };
      put(root);
      let version = root;
      if (event.edit || event.state === "withdraw") {
        version = fixture({ source: "manual.correction", corrects: root.id, device: root.device, title: root.title,
          capture: { method: "manual" }, t_start: iso(Date.parse(root.t_start) + 120_000),
          body: event.edit ? splitLine(root.body).prefix + event.edit : root.body,
          sensitivity: event.state === "withdraw" ? "private" : "normal" });
        put(version);
      }
      if (event.state === "delete") assert(db.delete(root.id) && !db.stored(root.id));
      const row = { event, root, version, key: scene.id + "." + index };
      labels.set(root.id, row);
      labels.set(version.id, row);
      return row;
    });
    const query: Query = { from, to: from + dayMs - 1, device: devices[device],
      cue: scene.cue, term: scene.term, who: scene.who };
    for (const index of scene.gold) {
      const row = rows[index]!;
      assert(row.event.kind === scene.who && !row.event.state && row.root.device === query.device);
      assert(Date.parse(row.root.t_start) >= from && Date.parse(row.root.t_start) <= query.to);
    }
    return { query, scene, rows };
  });
  // Move the synthetic clock forward and run the real body + FTS expiry, including for the negative controls.
  for (;;) {
    const n = expireScreenTextBatch(db, now);
    assert.notEqual(n, null);
    if (!n) break;
  }
  for (const { root, event, version } of new Set(labels.values())) {
    if (event.state === "delete") continue;
    const current = db.effective(root.id)!;
    assert.equal(current.id, version.id);
    assert.equal(current.sensitivity === "private", !!event.state);
    const expired = event.kind === "ocr" && Date.parse(root.t_end!) < now - screenTextRetentionMs;
    assert.equal(current.body, expired ? "" : version.body);
    assert.equal(!!current.body_expired, expired);
  }
  return { queries, labels };
}

type Hit = { id: string; t_start: string; t_end?: string; source: string; snippet?: string; superseded?: boolean; body_expired?: boolean };
type Page = { records: Hit[]; approximate_records?: Hit[]; next_cursor: string | null };
type Detail = { record_id: string; version_id: string; content_hash: string; device: string; source: string;
  title: string; t_start: string; body: string; body_expired?: boolean; sensitivity: string };
type Source = { record_id: string; version_id: string; content_hash: string; source: string; device: string; t_start: string };
type Speech = Source & { who: Voice; quote: string };
type Screen = Source & { via: "body" | "description"; line: string; pivot?: string; from: number; to: number };
const rootId = (hit: Hit) => {
  assert(/^v:[0-9A-HJKMNP-TV-Z]{26}$/.test(hit.id));
  return hit.id.slice(2);
};
const sourceOf = (hit: Hit, item: Detail): Source => ({
  record_id: item.record_id, version_id: item.version_id, content_hash: item.content_hash,
  source: hit.source, device: item.device, t_start: hit.t_start,
});

// Only the user-specified day, exact desktop, two literal search strings and requested speaker are available here.
export class ScreenLookup {
  readonly reads: AgentReads;
  readonly screen: string;
  readonly audio: string;
  readonly cost = { searches: 0, rows: 0, gets: 0, quotes: 0, bytes: 0 };
  readonly returned: Hit[] = [];
  constructor(readonly db: Hub, readonly scope: Query, readonly now: number) {
    this.reads = new AgentReads(db);
    const platform = scope.device.startsWith("win-") ? "windows" : "mac";
    assert(Object.values(devices).includes(scope.device));
    this.screen = platform + ".screen";
    this.audio = platform + ".audio";
  }

  private read(kind: "search" | "get", params: Record<string, string>) {
    // Use Hub's transactional audit path. The synthetic caller id is only for attribution.
    assert(this.db.db.inTransaction);
    const result = this.reads.read(kind, new URLSearchParams({ tool: "accuracy-eval", ...params }), "screen-eval");
    this.cost.bytes += Buffer.byteLength(JSON.stringify(result.body));
    return result;
  }

  search(q: string, source?: string, range: Pick<Query, "from" | "to"> = this.scope) {
    const { from, to, device } = this.scope;
    assert(range.from >= from && range.to <= to && range.from <= range.to);
    const result = this.read("search", { device, q,
      from: iso(range.from), to: iso(range.to), limit: String(pageSize), ...(source && { source }) });
    assert.equal(result.status, 200);
    const page = result.body as Page;
    const all = [...page.records, ...page.approximate_records ?? []];
    for (const row of all) {
      assert(Date.parse(row.t_start) >= range.from && Date.parse(row.t_start) <= range.to);
      if (source) assert.equal(row.source, source);
    }
    this.cost.searches++;
    this.cost.rows += all.length;
    this.returned.push(...all);
    return { all, strict: page.records, more: !!page.next_cursor };
  }

  private current(hit: Hit) {
    // A bare root requests the current version, even when the time search returned an older recording.
    const id = rootId(hit);
    const reply = this.read("get", { id, level: "detail" });
    this.cost.gets++;
    const { kind, item, next_cursor } = reply.body as { kind?: string; item?: Detail; next_cursor?: string };
    if (reply.status === 404 || kind === "private_record" || next_cursor || item?.body_expired) return;
    assert(reply.status === 200 && kind === "record" && item && item.record_id === id);
    assert(item.device === this.scope.device && item.sensitivity !== "private");
    assert.equal(item.content_hash, recordTextHash(item.title, item.body).toString("hex"));
    return item;
  }

  voice(hit: Hit, followEdit = false): Speech | undefined {
    if (hit.source !== this.audio || (!followEdit && hit.superseded)) return;
    const ms = Date.parse(hit.t_start);
    if (ms < this.scope.from || ms > this.scope.to || !hit.t_end ||
        Date.parse(hit.t_end) < ms || Date.parse(hit.t_end) - ms > radius) return;
    const item = this.current(hit);
    if (!item || (!followEdit && item.version_id !== rootId(hit)) || /[\n\r]/.test(item.body)) return;
    if (!item.body.startsWith("[" + clock(ms) + "]") || !splitLine(item.body).text.trim()) return;
    const speaker = speakerParts(item.body);
    if (!speaker || (speaker.label === "我" ? "self" : "other") !== this.scope.who) return;
    const { quote } = readRecordQuote(this.db, item.record_id, { version_id: item.version_id, start: 0, end: item.body.length });
    this.cost.quotes++;
    assert(quote.text === item.body && quote.t_start === hit.t_start && quote.source === this.audio);
    return { ...sourceOf(hit, item), who: this.scope.who, quote: quote.text };
  }

  anchor(hit: Hit): Screen | undefined {
    if (hit.source !== this.screen || hit.superseded || hit.body_expired) return;
    const { cue, term } = this.scope;
    const start = Date.parse(hit.t_start), end = Date.parse(hit.t_end ?? hit.t_start);
    if (end < start || end - start > radius || start < this.scope.from || end > this.scope.to) return;
    const item = this.current(hit);
    if (!item || item.version_id !== rootId(hit) || item.t_start !== hit.t_start) return;
    let line: string | undefined;
    if (item.body) {
      if (end < this.now - screenTextRetentionMs) return;
      // Only consider a complete line already in the matching excerpt, never other OCR lines.
      const matches = item.body.split("\n").filter(s => s.includes(cue) && hit.snippet?.split("\n").includes(s));
      if (matches.length === 1) line = matches[0];
    } else {
      // Ordinary window titles and screenshot placeholders are not descriptions. Verify metadata only.
      const text = / · (?:画面推测|Visual inference) · (.+)$/u.exec(item.title)?.[1];
      if (text?.includes(cue) && hit.snippet?.includes(text) &&
          this.db.db.prepare(`SELECT 1 FROM records r WHERE id=? AND ${publicRecord}
          AND json_extract(context,'$.extra.visual_frame')=1`).get(item.record_id)) line = text;
    }
    if (!line) return;
    const pivot = line.split(/[^\p{Script=Han}]+/u).find(word => word.length >= 3 && word.length <= 8 &&
      ![cue, term].some(q => word.includes(q) || q.includes(word)));
    return { ...sourceOf(hit, item), via: item.body ? "body" : "description", line, pivot,
      from: Math.max(this.scope.from, start - radius), to: Math.min(this.scope.to, end + radius) };
  }
}

const variants = ["strict", "first", "split", "word", "wordUnique", "wordInWindow", "near", "nearUnique", "nearWord"] as const;
type Variant = typeof variants[number];
type Cost = ScreenLookup["cost"] & { ms: number };
const stages = ["first", "split", "word", "near"] as const;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const round = (n: number) => Math.round(n * 100) / 100;
const only = (rows: Speech[], more: boolean) => rows.length === 1 && !more ? rows : [];

export function compare(lookup: ScreenLookup) {
  const { cue, term } = lookup.scope;
  const costs = {} as Record<typeof stages[number], Cost>;
  let started = performance.now();
  function finish(stage: typeof stages[number]) {
    costs[stage] = { ...lookup.cost, ms: performance.now() - started };
    for (const key of Object.keys(lookup.cost) as (keyof ScreenLookup["cost"])[]) lookup.cost[key] = 0;
    started = performance.now();
  }
  const direct = new Map<string, Speech>();
  function add(hits: Hit[]) {
    for (const hit of hits) {
      if (direct.size === budget || direct.has(rootId(hit))) continue;
      const row = lookup.voice(hit);
      if (row) direct.set(row.record_id, row);
    }
    return [...direct.values()];
  }
  const combined = lookup.search(cue + " " + term);
  const strict = add(combined.strict);
  const first = add(combined.all.slice(combined.strict.length));
  finish("first");

  const clue = lookup.search(cue);
  const split = add([...clue.all, ...lookup.search(term, lookup.audio).all]);
  finish("split");

  // All experimental arms abstain if the ordinary queries already supplied a candidate.
  const screens = clue.strict.filter(hit => hit.source === lookup.screen);
  const screen = !split.length && !clue.more && screens.length === 1 ? lookup.anchor(screens[0]!) : undefined;
  const pivot = screen?.pivot;
  const common = (row: Speech) => !!pivot && splitLine(row.quote).text.includes(pivot);
  const gate = { ...lookup.cost };
  const gateMs = performance.now() - started;
  const byWord = pivot ? lookup.search(pivot, lookup.audio) : undefined;
  const words = byWord ? byWord.strict.flatMap(hit => lookup.voice(hit, true) ?? []).filter(common) : [];
  const unique = only(words, !!byWord?.more);
  const inWindow = unique.filter(row => screen && Date.parse(row.t_start) >= screen.from && Date.parse(row.t_start) <= screen.to);
  finish("word");

  const byTime = screen && lookup.search("", lookup.audio, screen);
  const nearby = byTime ? byTime.strict.flatMap(hit => lookup.voice(hit, true) ?? []) : [];
  if (screen) {
    const distance = (row: Speech) => Math.abs(Date.parse(row.t_start) - Date.parse(screen.t_start));
    nearby.sort((a, b) => distance(a) - distance(b));
  }
  finish("near");
  // The two alternatives share just the verified screen anchor, charge it to both.
  for (const key of Object.keys(gate) as (keyof typeof gate)[]) costs.near[key] += gate[key];
  costs.near.ms += gateMs;
  const groups = { strict, first, split,
    word: [...split, ...words.slice(0, 2)],
    wordUnique: [...split, ...unique],
    wordInWindow: [...split, ...inWindow],
    near: [...split, ...nearby.slice(0, 2)],
    nearUnique: [...split, ...only(nearby, !!byTime?.more)],
    nearWord: [...split, ...only(nearby.filter(common), !!byTime?.more)],
  };
  return { groups, screen, costs, screens: screens.map(rootId) };
}

// Gold, aliases and per-row eligibility are outside retrieval. Check even the rows it rejected.
function evaluate(db: Hub, input: ReturnType<typeof seed>["queries"][number], labels: Map<string, Label>, now: number) {
  const { query, scene, rows } = input;
  const lookup = new ScreenLookup(db, query, now);
  const { groups, screen, costs, screens } = compare(lookup);
  const label = (id: string) => {
    const row = labels.get(id);
    assert(row && !row.event.state && row.root.device === query.device, scene.id + ": hidden or wrong device");
    const time = Date.parse(row.root.t_start);
    assert(time >= query.from && time <= query.to, scene.id + ": wrong date");
    return row;
  };
  for (const hit of lookup.returned) {
    const { event, root } = label(rootId(hit));
    if (event.kind === "ocr" && Date.parse(root.t_end!) < now - screenTextRetentionMs) {
      assert(hit.body_expired && !hit.snippet?.includes(root.body));
    }
  }
  if (screen) {
    const { event, root } = label(screen.record_id);
    assert(event.kind === (screen.via === "body" ? "ocr" : "description"));
    assert(root.id === screen.version_id && event.text!.split("\n").includes(screen.line));
    assert(event.kind !== "ocr" || Date.parse(root.t_end!) >= now - screenTextRetentionMs);
  }
  const evidence = new Map<string, Speech>();
  const names = (indexes: number[]) => indexes.map(index => rows[index]!.key);
  const gold = names(scene.gold), old = names(scene.old ?? []);
  const hits = {} as Record<Variant, string[]>;
  for (const key of variants) {
    hits[key] = groups[key].map(speech => {
      const { root, version, event, key } = label(speech.record_id);
      assert(root.id === speech.record_id && speech.version_id === version.id && speech.quote === version.body);
      assert(speech.t_start === root.t_start && speech.source === root.source && speech.device === root.device);
      assert(speech.who === query.who && event.kind === query.who);
      evidence.set(key, speech);
      return key;
    });
    assert(hits[key].length <= budget && new Set(hits[key]).size === hits[key].length);
  }
  const link = scene.anchor === undefined ? undefined : rows[scene.anchor]!.root.id;
  return { id: scene.id, question: scene.question, who: query.who, gold, old, hits, costs,
    screenMatches: screens.map(id => label(id).key), anchor: screen && { key: label(screen.record_id).key, ...screen },
    rightScreen: !!link && link === screen?.record_id, evidence: Object.fromEntries(evidence) };
}

type Trace = ReturnType<typeof evaluate>;
function metrics(traces: Trace[], key: Variant) {
  const positives = traces.filter(t => t.gold.length);
  const found = (t: Trace, arm: Variant) => t.gold.every(id => t.hits[arm].includes(id));
  const matched = positives.filter(t => found(t, key));
  const additions = (t: Trace) => t.hits[key].filter(id => !t.hits.split.includes(id));
  const linked = traces.flatMap(t => additions(t).map(id => ({ id, correct: t.gold.includes(id) && t.rightScreen })));
  const wrong = (t: Trace) => t.hits[key].filter(id => !t.gold.includes(id));
  return {
    found: matched.length, self: matched.filter(t => t.who === "self").length,
    other: matched.filter(t => t.who === "other").length,
    firstCorrect: matched.filter(t => t.gold.includes(t.hits[key][0]!)).length,
    clean: matched.filter(t => !wrong(t).length && (!additions(t).length || t.rightScreen)).length,
    falseQuestions: traces.filter(t => !t.gold.length && t.hits[key].length > 0).length,
    candidates: sum(traces.map(t => t.hits[key].length)),
    characters: sum(traces.flatMap(t => t.hits[key].map(id => Array.from(t.evidence[id]!.quote).length))),
    offTarget: sum(traces.map(t => wrong(t).length)),
    obsolete: sum(traces.map(t => t.hits[key].filter(id => t.old.includes(id)).length)),
    links: linked.length, badLinks: linked.filter(row => !row.correct).length,
    vsSplit: {
      gained: matched.filter(t => !found(t, "split")).map(t => t.id),
      lost: positives.filter(t => !found(t, key) && found(t, "split")).map(t => t.id),
      both: matched.filter(t => found(t, "split")).length,
      neither: positives.filter(t => !found(t, key) && !found(t, "split")).length,
    },
  };
}

export function benchmark(group: Group, runs = 1) {
  const data = readFileSync(new URL("./fixtures/screen-context.json", import.meta.url));
  assert.equal(createHash("sha256").update(data).digest("hex"), digest, "Frozen screen retrieval examples changed");
  assert(Number.isInteger(runs) && runs >= 1 && runs <= 10);
  const { date, cases } = (JSON.parse(data.toString()) as Record<Group, { date: string; cases: Scene[] }>)[group];
  assert.equal(new Set(cases.map(scene => scene.id)).size, cases.length);
  const start = Date.parse(date + "T00:00:00+08:00");
  const now = start + dayMs - 1;
  let simulated = start - 36 * dayMs;
  const ctx = setup(() => simulated);
  try {
    const { queries, labels } = receiptTransaction(ctx.db.db, () => seed(ctx.db, date, cases, now));
    simulated = now;
    const play = () => receiptTransaction(ctx.db.db, () => queries.map(input => evaluate(ctx.db, input, labels, now)));
    const traces = play();
    const rounds = [traces];
    const stable = (rows: Trace[]) => rows.map(({ costs, ...row }) => row);
    for (let run = 1; run < runs; run++) {
      const repeat = play();
      assert.deepEqual(stable(repeat), stable(traces));
      rounds.push(repeat);
    }
    const results = Object.fromEntries(variants.map(key => [key, metrics(traces, key)])) as Record<Variant, ReturnType<typeof metrics>>;
    const costs = Object.fromEntries(stages.map(stage => {
      const samples = rounds.flat().map(t => t.costs[stage].ms).sort((a, b) => a - b);
      const percentile = (p: number) => round(samples[Math.ceil(samples.length * p) - 1]!);
      const total = (key: keyof Cost) => sum(traces.map(t => t.costs[stage][key]));
      return [stage, { searches: total("searches"), rows: total("rows"), gets: total("gets"), quotes: total("quotes"),
        bytes: total("bytes"), medianMs: percentile(.5), p95Ms: percentile(.95) }];
    }));
    const positives = traces.filter(t => t.gold.length);
    return { group, date, digest, runs, recordsIngested: labels.size, questions: traces.length,
      self: positives.filter(t => t.who === "self").length, other: positives.filter(t => t.who === "other").length,
      negatives: traces.length - positives.length, results, costs, traces };
  } finally { ctx.cleanup(); }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true,
    options: { details: { type: "boolean" }, runs: { type: "string", default: "1" } } });
  const [group = "all"] = positionals;
  assert(positionals.length <= 1 && (group === "development" || group === "holdout" || group === "all"));
  const groups: Group[] = group === "all" ? ["development", "holdout"] : [group];
  console.log(JSON.stringify(groups.map(name => {
    const { traces, ...report } = benchmark(name, Number(values.runs));
    return values.details ? { ...report, traces } : report;
  }), null, 2));
}
