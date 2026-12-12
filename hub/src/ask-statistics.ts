import { toLocalIso } from "../../packages/record/index.ts";
import type { AskEvidence, AskInput, AskQuery, AskResult } from "./ask.ts";
import contract from "./ask-contract.json";
import { applyAskScope } from "./ask-scope.ts";
import type { HubDB } from "./db.ts";
import { eligibleDistillRoot } from "./distill/segment-exclusion.ts";
import { localDayStart } from "./local-date.ts";
import { QuoteMarks } from "./quote-marks.ts";
import { newestCorrection, publicRecord, recordRoot } from "./record-catalog.ts";
import { recordSearchExcerpt } from "./record-search.ts";
import { AUDIO_SOURCES, SKELETON_SOURCES, WECHAT_SOURCES } from "./record-sources.ts";

const rules = contract.statistics;
const kinds = ["count", "duration", "first", "last"] as const;
type Kind = typeof kinds[number];
const sources = { audio: AUDIO_SOURCES, wechat: WECHAT_SOURCES, note: new Set(["manual.note"]) };
const datePattern = Object.values(rules.dates).join("|");
const dateAtEdge = new RegExp(`^(?:on )?(${datePattern})(?:的)?| (?:on )?(${datePattern})$`, "iu");
const keywordPattern = new RegExp(`${rules.phrase}|${rules.term}`, "iu");
const exact = (pattern: string, value: string) => new RegExp(`^(?:${pattern})$`, "iu").test(value);

// Recognize a complete, unambiguous question. Never calculate totals from paraphrases,
// loose keywords, a sample supplied to a model, or the subject of an earlier turn.
export function statisticQuery(question: string, now: number, zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  let text = question.replace(/\s+/gu, " ").trim().replace(/[？?。!！.]+$/u, "").trim();
  const date = dateAtEdge.exec(text);
  let from: string | null = null, to: string | null = null;
  if (date) {
    const phrase = (date[1] ?? date[2])!;
    const key = Object.entries(rules.dates).find(([, pattern]) => exact(pattern, phrase))?.[0];
    const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
    const monday = 1 - today.dayOfWeek;
    const days: Record<string, [number, number]> = {
      today: [0, 0], yesterday: [-1, -1], before: [-2, -2], seven: [-6, 0],
      thisWeek: [monday, 0], lastWeek: [monday - 7, monday - 1],
    };
    if (key && days[key]) {
      const [start, end] = days[key];
      from = today.add({ days: start }).toString();
      to = today.add({ days: end }).toString();
    } else if (localDayStart(phrase) !== null) from = to = phrase;
    else return;
    text = text.replace(dateAtEdge, "").trim();
  }
  const term = keywordPattern.exec(text);
  const keywords = (term?.[1] ?? term?.[2] ?? "").trim();
  if (term && !keywords) return;
  text = text.replace(keywordPattern, "").trim();
  if (exact(rules.recordedFor, text)) return { kind: "duration" as const, from, to, keywords, source: "audio" as const };
  const source = (Object.keys(sources) as (keyof typeof sources)[]).find(key => new RegExp(rules[key], "iu").test(text));
  if (source) text = text.replace(new RegExp(rules[source], "iu"), value =>
    value.toLowerCase().startsWith("recording") ? value.toLowerCase().replace("recording", "record") : "记录");
  const kind = kinds.find(key => exact(rules[key], text));
  if (kind) return { kind, from, to, keywords, source };
}

type Hit = {
  id: string; source: string; t_start: string; t_start_ms: number; t_end: string | null;
  mark?: { id: string; text: string; version_id: string };
  participant?: string;
};

class Incomplete extends Error {}

// Iterate metadata only. Corrections retain the original activity time and source.
// When searching text, only the current version may match. Explicit marks retain their pinned version.
function* roots(hub: HubDB, queries: AskQuery[], kind: Kind, marked: boolean, check: () => void): Iterable<Hit> {
  const { keywords, from, to, source } = queries[0]!;
  const allowed = source ? queries.map(q => q.source!) : [];
  // Counts and first/last use start time. Duration includes spans crossing the left edge.
  const overlap = from && kind === "duration";
  const lower = overlap ? "(r.t_start_ms>=? OR (r.t_end IS NOT NULL AND julianday(r.t_end)>julianday(?)))" : "r.t_start_ms>=?";
  const bounds = [from && lower, to && "r.t_start_ms<=?", source && "r.source IN (SELECT value FROM json_each(?))"].filter(Boolean);
  const args = [...(from ? [Date.parse(from)] : []), ...(overlap ? [from] : []),
    ...(to ? [Date.parse(to)] : []), ...(source ? [JSON.stringify(allowed)] : [])];
  const sql = (version = "") => `SELECT ${version} r.id, r.source, r.t_start, r.t_start_ms, r.t_end FROM records r
    WHERE r.source<>'manual.correction' AND r.sensitivity<>'private'
    ${bounds.map(part => "AND " + part).join(" ")}
    AND ${eligibleDistillRoot}
    AND (NOT EXISTS(SELECT 1 FROM records c WHERE c.corrects=r.id) OR ${publicRecord})`;
  if (!keywords && !marked) {
    yield* hub.db.prepare<unknown[], Hit>(sql() + " ORDER BY r.t_start_ms, r.id").iterate(...args);
    return;
  }

  const hits = new Map<string, Hit>();
  if (marked) {
    const marks = new QuoteMarks(hub);
    const fields: Record<string, string> = { q: keywords };
    // Mark search filters start times only. Let the same root query check intersections.
    if (from && !overlap) fields.from = from;
    if (to) fields.to = to;
    if (source && allowed.length === 1) fields.source = source;
    const root = hub.db.prepare<unknown[], Hit>(sql() + " AND r.id=?");
    for (;;) {
      check();
      const page = marks.list(fields);
      for (const mark of page.marks) {
        if (hits.has(mark.record_id) || SKELETON_SOURCES.has(mark.source)) continue;
        const row = root.get(...args, mark.record_id);
        if (row) hits.set(row.id, { ...row, mark });
      }
      if (!page.next_cursor) break;
      fields.cursor = page.next_cursor;
    }
  } else {
    // Reuse strict search including public aliases. A correction may have been written
    // outside the selected day, so apply the scope to its root, not to the edited version.
    const params = new URLSearchParams({ q: keywords, limit: "500" });
    const current = hub.db.prepare<unknown[], Hit & { version: string }>(`
      WITH matched AS MATERIALIZED (
        SELECT DISTINCT ${recordRoot("r")} AS id FROM json_each(?) i CROSS JOIN records r ON r.id=i.value
      )
      ${sql(`COALESCE(${newestCorrection("r.id")}, r.id) AS version,`)}
      AND r.id IN (SELECT id FROM matched)`);
    for (;;) {
      check();
      const page = hub.list(params, { publicAliasesOnly: true });
      const versions = new Map(page.records.map(item =>
        [item.participant_match?.revision_id ?? item.id!, item.participant_match?.text]));
      for (const hit of current.all(JSON.stringify([...versions.keys()]), ...args)) {
        if (versions.has(hit.version)) hits.set(hit.id, { ...hit, participant: versions.get(hit.version) });
      }
      if (!page.next_cursor) break;
      params.set("cursor", page.next_cursor);
    }
  }
  yield* [...hits.values()].sort((a, b) => a.t_start_ms - b.t_start_ms || a.id.localeCompare(b.id));
}

function cite(hub: HubDB, hit: Hit, n: number, query: AskQuery): AskEvidence {
  const version = hit.mark ? null : hub.effective(hit.id);
  if (!hit.mark && (!version || version.sensitivity === "private")) throw new Incomplete();
  const versionId = hit.mark?.version_id ?? version!.id;
  // A span can contribute time before we can safely attribute any of its text to the window.
  const crossing = query.from && hit.t_start_ms < Date.parse(query.from);
  const title = crossing ? "" : version?.title ?? "";
  const quote = crossing ? "" : hit.mark?.text ?? hit.participant ?? (SKELETON_SOURCES.has(hit.source) ? "" :
    recordSearchExcerpt(hub, query.keywords.split(/\s+/u).filter(Boolean))(title, version?.body ?? ""));
  return {
    n, id: "v:" + versionId, record_id: hit.id, version_id: versionId, t_start: hit.t_start, source: hit.source,
    title: [...title].slice(0, 120).join(""), quote: [...(quote ?? "")].slice(0, contract.rules.quoteChars).join(""),
    ...(hit.mark && { mark_id: hit.mark.id }),
  };
}

function summarize(hub: HubDB, input: AskInput, queries: AskQuery[], kind: Kind): AskResult {
  const deadline = performance.now() + 1500;
  const check = () => { if (performance.now() >= deadline) throw new Incomplete(); };
  const texts = rules[input.language];
  let first: Hit | undefined, last: Hit | undefined, missing = 0, n = 0, duration = 0;
  const end = queries[0]?.to ? Date.parse(queries[0].to) + 1 : Infinity;
  let until = queries[0]?.from ? Date.parse(queries[0].from) : -Infinity;
  for (const hit of roots(hub, queries, kind, !!input.scope?.marked_only, check)) {
    first ??= hit;
    last = hit;
    if (++n % 256 === 0) check();
    if (kind === "duration") {
      const stop = hit.t_end ? Math.min(Date.parse(hit.t_end), end) : NaN;
      if (!(stop > hit.t_start_ms)) missing++;
      else {
        duration += Math.max(0, stop - Math.max(until, hit.t_start_ms));
        until = Math.max(until, stop);
      }
    }
  }
  check();
  if (!first || !last) return { status: "not_found", queries };
  const sample = kind === "first" || first.id === last.id ? [first] : kind === "last" ? [last] : [first, last];
  const evidence = sample.map((hit, index) => cite(hub, hit, index + 1, queries[0]!));
  const key = kind === "duration" && missing ? "unknown" : kind;
  const template = input.language === "en" && n === 1 ? ({
    count: rules.en.single, duration: rules.en.durationOne, unknown: rules.en.unknownOne, first: texts.first, last: texts.last,
  })[key] : texts[key];
  const when = sample[0]!.t_start_ms;
  const stamp = input.scope?.time_zone
    ? Temporal.Instant.fromEpochMilliseconds(when).toZonedDateTimeISO(input.scope.time_zone).toPlainDateTime().toString()
    : toLocalIso(when);
  const time = stamp.slice(0, 19).replace("T", " ");
  const text = template.replace("{n}", String(n)).replace("{missing}", String(missing))
    .replace("{seconds}", String(duration / 1000)).replace("{time}", time);
  return { status: "answered", queries, evidence, sentences: [{ text, cites: evidence.map(item => item.n) }] };
}

export function recordStatistics(hub: HubDB, input: AskInput, now: number): AskResult | undefined {
  const request = statisticQuery(input.question, now, input.scope?.time_zone);
  // A source, even "recordings", cannot disambiguate an omitted date or topic in a follow-up.
  // Let the normal planner see the conversation instead of silently widening to unrelated records.
  if (!request || (input.history.length && (!request.from || !request.keywords))) return;
  const { kind, source, ...fields } = request;
  const queries = (source ? [...sources[source]] : [null]).flatMap(value =>
    applyAskScope({ ...fields, source: value }, input.scope ?? {}) ?? []);
  if (!queries.length) return { status: "not_found", queries };
  try {
    return hub.db.transaction(() => summarize(hub, input, queries, kind))();
  } catch (error) {
    if (error instanceof Incomplete) return { status: "error", error: "timeout", queries };
    throw error;
  }
}
