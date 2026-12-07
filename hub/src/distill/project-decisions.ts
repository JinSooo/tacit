import { createHash } from "node:crypto";
import { decisionCitation, decisionEvidenceReader, decisionExcerpts, isDecision, quoteBounds } from "./decision-evidence.ts";
import { redactString } from "../redact.ts";
import { excerpt } from "./prompts.ts";
import { projectDecisionReviewsSchema } from "./schema.ts";
import type { DistillStore, Fact } from "./store.ts";

interface Citation { record_id: string; quote: string }
export interface DecisionReplacement {
  old_fact_id: string;
  new_fact_id: string;
  old: Citation;
  newer: Citation;
  scope: { object: string; version: string | null };
}

function normalizeVersion(token: string) {
  const version = token.toLowerCase().replace(/^v/, "");
  const [number] = version.split(/[-_+]/, 1);
  return number!.replace(/(?:\.0)+$/, "") + version.slice(number!.length);
}

const nonVersionUnit = /^\s*(?:元|块|角|万|千|百|亿|%|％|‰|倍|个|次|人|天|日|号|月|年|周|小时|分钟|分|秒|点|美元|美金|人民币|港元|港币|欧元|英镑|日元|(?:km|kg|k|w|m|gb|mb|kb|tb|ms|min|hz|khz|mhz|ghz|px|cm|mm|g|ml|usd|cny|rmb|eur|gbp|jpy|hkd)\b)/i;
// 四位年份的点分日期（2026.12.07）不是版本。
const dottedDate = /^(?:19|20)\d\d\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])$/;
const lower = (text: string) => text.toLowerCase();

function* versionMentions(text: string, object?: string) {
  for (const match of text.matchAll(/(?<![a-z0-9.])v?(\d+(?:\.\d+)*)(?:[-_+][a-z0-9]+(?:[._+-][a-z0-9]+)*)?(?![a-z0-9]|[._+-][a-z0-9])/gi)) {
    const [token, number] = match;
    const start = match.index, end = start + token.length;
    const before = text.slice(0, start).trimEnd();
    // 裸数字只有在版本标记后，或本身带小数点且紧跟在指定对象名后，才算版本。
    if (/^v/i.test(token) || /(?:版本|\bversion)\s*[:：]?$/i.test(before)
      || (object !== undefined && number!.includes(".") && lower(before).endsWith(lower(object)) && !dottedDate.test(token)
        && !/[¥￥$€£]/.test(text.charAt(start - 1)) && !nonVersionUnit.test(text.slice(end)))) {
      yield { version: normalizeVersion(token), start, end, prefixed: /^v/i.test(token) };
    }
  }
}

function namedVersions(text: string) {
  return new Set([...versionMentions(text)].map(mention => mention.version));
}

function matchesScope(turn: string, quote: string, { object, version }: DecisionReplacement["scope"]) {
  const mentions = [...versionMentions(turn, object)];
  const namesObject = lower(quote).includes(lower(object));
  if (version === null) return namesObject && !mentions.length;
  const token = version.trim().replace(/^(?:版本|version)\s*[:：]?\s*/i, "");
  const label = normalizeVersion(token);
  if (!label) return false;
  // 按整段原话识别版本，避免把 v1-alpha 的截断引文当作 v1。
  for (let start = turn.indexOf(quote); start >= 0; start = turn.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    const quoted = mentions.filter(mention => mention.start < end && mention.end > start);
    if (quoted.some(mention => mention.version !== label) || !quoted.some(mention => {
      if (mention.start < start || mention.end > end) return false;
      const before = turn.slice(0, mention.start);
      const identifier = mention.prefixed ? /([\p{L}\p{N}_.-]+)[-_]$/u.exec(before)?.[1] : undefined;
      // 标识等于对象名，或以分隔符加对象名结尾（service-api-v2、订单api-v2）；myapi-v2 不算 api 的版本。
      const id = identifier === undefined ? undefined : lower(identifier), obj = lower(object);
      if (id !== undefined && (id === obj || (id.endsWith(obj) && /[^a-z0-9]$/.test(id.slice(0, -obj.length))))
        && mention.start - object.length - 1 >= start) return true;
      return namesObject && !/[a-z0-9](?:[._+-])?$/i.test(before);
    })) return false;
  }
  return true;
}

/** Literal clues for indirect references, drawn from both facts and both sides of the exchange. */
function sharedPhrases(quote: string, proposal: string, oldFact: string, newFact: string) {
  const phrases = new Set<string>();
  for (const [word] of quote.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (let i = 0; i + 1 < word.length; i++) {
      let phrase = "";
      for (let end = i + 2; end <= Math.min(word.length, i + 24); end++) {
        const candidate = word.slice(i, end);
        if (!oldFact.includes(candidate) || !newFact.includes(candidate) || !proposal.includes(candidate)) break;
        phrase = candidate;
      }
      if (phrase) phrases.add(phrase);
    }
  }
  return [...phrases].filter(p => ![...phrases].some(s => s !== p && s.includes(p))).sort((a,b) => b.length-a.length);
}

const checkpointPrefix = "5:";
const recentPerOrder = 12;
const recentRecords = 16;
const extraFacts = 4;
const recordsPerFact = 2;
const comparedPairsLimit = 200;

type ComparedPair = [string, string];
type FactRank = [writtenAt: number, idHash: string];
type SupplementCursor = [keyIndex: number, eventAt: number, id: string];

interface DecisionCheckpoint {
  recent: string;
  pairs: ComparedPair[];
  compared: string;
  pending?: [anchorHash: string, from: SupplementCursor][];
  incomplete?: ComparedPair[];
  more?: boolean;
  retryIncomplete?: boolean;
}

interface LegacyDecisionCheckpoint extends DecisionCheckpoint {
  seen?: Record<string, string>;
  oldest?: FactRank | null;
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const factFingerprint = (fact: Fact) => fingerprint([
  fact.id, fact.thread_id, fact.kind, fact.text, fact.origin, fact.evidence, fact.valid_at, fact.created_at,
]);
const compactFingerprint = (hash: string) => Buffer.from(hash.slice(0, 32), "hex").toString("base64url");
const factIdHash = (id: string) => compactFingerprint(fingerprint(id));

function newestFirst(a: FactRank, b: FactRank) {
  return b[0] - a[0] || (a[1] === b[1] ? 0 : a[1] < b[1] ? 1 : -1);
}

function comparedPair(first: string, second: string): ComparedPair {
  return first < second ? [first, second] : [second, first];
}

const pairKey = (pair: ComparedPair) => pair.join(":");

const genericNames = new Set(["全部", "默认", "所有", "其他", "确定", "取消", "确认", "开启", "关闭", "自动", "手动", "保存", "删除", "完成",
  "all", "default", "none", "other", "yes", "no", "ok", "true", "false", "or", "and", "to",
  "cancel", "confirm", "on", "off", "null", "auto", "manual", "save", "delete", "done", "open", "close", "test", "main"]);

function matchKeys(fact: Fact) {
  const versions = namedVersions(fact.text);
  const keys = [`thread:${fact.thread_id}`, ...[...versions].map(version => `version:${version}`)];
  // Consume the whole quote even when the name will be discarded.
  // A right single quote inside a word is part of the name, even when the quote is left open.
  for (const [quote] of fact.text.matchAll(/「[^」\n]*」|『[^』\n]*』|“[^”\n]*”|‘(?:[^’\n]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}]))*(?:(?<![\p{L}\p{N}])’|’(?![\p{L}\p{N}]))|《[^》\n]*》|"[^"\n]*"|`[^`\n]*`/gu)) {
    const label = quote.slice(1, -1).trim();
    const length = [...label].length;
    const key = label.toLowerCase();
    if (length >= 2 && length <= 64 && !genericNames.has(key)) keys.push(`name:${key}`);
  }
  return { keys, versions };
}

function canPair(newer: Fact, old: Fact, a: ReturnType<typeof matchKeys>, b: ReturnType<typeof matchKeys>) {
  if (newer.id === old.id || old.origin !== "llm" || !a.keys.some(key => b.keys.includes(key))) return false;
  return newer.thread_id === old.thread_id || !a.versions.size || !b.versions.size
    || [...a.versions].some(version => b.versions.has(version));
}

type DecisionEntry = ReturnType<typeof matchKeys> & { fact: Fact };

function indexDecisions(entries: Iterable<DecisionEntry>, recent?: Map<string, Fact>) {
  const byKey = new Map<string, DecisionEntry[]>();
  for (const entry of entries) {
    const { fact, keys } = entry;
    if (fact.origin !== "llm" && !recent?.has(fact.id)) continue;
    for (const key of new Set(keys)) {
      const matches = byKey.get(key);
      if (matches) matches.push(entry);
      else byKey.set(key, [entry]);
    }
  }
  return byKey;
}

function* relatedDecisions(anchor: DecisionEntry, byKey: Map<string, DecisionEntry[]>, from?: SupplementCursor) {
  const visited = new Set<string>();
  for (const [index, key] of anchor.keys.entries()) {
    for (const match of byKey.get(key) ?? []) {
      const { fact } = match;
      if (visited.has(fact.id)) continue;
      visited.add(fact.id);
      // The SQL list sorts by event time, then by descending id. Resume at the first deferred match.
      const at = Date.parse(fact.valid_at);
      if (from && (index < from[0] || index === from[0] && (at > from[1]
        || at === from[1] && Buffer.compare(Buffer.from(fact.id), Buffer.from(from[2])) > 0))) continue;
      if (!canPair(anchor.fact, fact, anchor, match) && !canPair(fact, anchor.fact, match, anchor)) continue;
      yield { fact, cursor: [index, at, fact.id] satisfies SupplementCursor };
    }
  }
}

function currentCheckpoint(value: unknown): LegacyDecisionCheckpoint | null {
  if (typeof value !== "string") return null;
  if (value.startsWith(checkpointPrefix) || value.startsWith("4:")) return JSON.parse(value.slice(2)) as LegacyDecisionCheckpoint;
  if (!value.startsWith("3:")) return null;
  const legacy = JSON.parse(value.slice(2)) as LegacyDecisionCheckpoint;
  const hashes = new Map(Object.entries(legacy.seen ?? {}).map(([id, hash]) => [id, compactFingerprint(hash)]));
  const pairs = legacy.pairs.flatMap(([newer, old]) => {
    const a = hashes.get(newer), b = hashes.get(old);
    return a && b ? [comparedPair(a, b)] : [];
  });
  const seen = Object.fromEntries([...hashes].map(([id, hash]) => [factIdHash(id), hash]));
  return { ...legacy, seen, pairs, oldest: null };
}

function hasCurrentCheckpoint(value: unknown) {
  return typeof value === "string" && value.startsWith(checkpointPrefix);
}

export function decisionReviewStatus(store: DistillStore, projectId: string) {
  const stored = store.getState<unknown>("project_decisions:" + projectId);
  if (!hasCurrentCheckpoint(stored)) return "legacy";
  const checkpoint = currentCheckpoint(stored);
  return checkpoint?.more || checkpoint?.pending?.length || checkpoint?.retryIncomplete ? "pending" : "complete";
}

/** A merge before the first review must scan incoming decisions outside the recent window too. */
export function startMergedDecisionReview(store: DistillStore, projectId: string) {
  const key = `project_decisions:${projectId}`;
  if (currentCheckpoint(store.getState(key))) return;
  const checkpoint: DecisionCheckpoint = { recent: "", pairs: [], compared: "", more: true };
  store.setState(key, checkpointPrefix + JSON.stringify(checkpoint));
}

function decisionCoverage(store: DistillStore, projectId: string, hashes: Map<string, string>, previous: LegacyDecisionCheckpoint | null) {
  const db = store.hub.db;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_decision_reviews'").get()) {
    db.exec(projectDecisionReviewsSchema);
  }
  const existing = db.prepare<[string], { fact_id: string; reviewed_hash: string }>(
    "SELECT fact_id, reviewed_hash FROM project_decision_reviews WHERE project_id=?",
  ).all(projectId);
  const reviewed = new Map(existing.map(row => [row.fact_id, row.reviewed_hash]));
  const imported = new Map<string, string>();
  if (previous?.seen) for (const [id, hash] of hashes) {
    if (previous.seen[factIdHash(id)] === hash && reviewed.get(id) !== hash) imported.set(id, hash);
  }
  return { reviewed, imported };
}

function saveDecisionCoverage(store: DistillStore, projectId: string, reviewed: Map<string, string>, live: Map<string, string>) {
  const db = store.hub.db;
  db.prepare(`DELETE FROM project_decision_reviews WHERE project_id=? AND NOT EXISTS (
    SELECT 1 FROM facts f JOIN threads t ON t.id=f.thread_id AND t.project_id=f.project_id
    WHERE f.id=project_decision_reviews.fact_id AND f.project_id=project_decision_reviews.project_id
      AND f.invalid_at IS NULL AND f.superseded_by IS NULL AND f.kind IN ('decision','rejected'))`).run(projectId);
  const write = db.prepare(`INSERT INTO project_decision_reviews(project_id,fact_id,reviewed_hash,reviewed_at) VALUES(?,?,?,?)
    ON CONFLICT(project_id,fact_id) DO UPDATE SET reviewed_hash=excluded.reviewed_hash, reviewed_at=excluded.reviewed_at
    WHERE reviewed_hash<>excluded.reviewed_hash`);
  const at = new Date().toISOString();
  for (const [id, hash] of reviewed) if (live.get(id) === hash) write.run(projectId, id, hash, at);
}

function decisionSnapshot(store: DistillStore, projectId: string) {
  const recent = store.decisionCandidates(projectId, "created_at", recentPerOrder);
  const byEvent = store.decisionCandidates(projectId, "valid_at", recentPerOrder);
  // 至少给迟到条目和按原始时间较新的决定各留一半位置。
  const candidates = new Map<string, Fact>();
  for (let i = 0; i < recentPerOrder; i++) {
    for (const f of [recent[i], byEvent[i]]) if (f) candidates.set(f.id, f);
  }
  const decisions = store.projectDecisionFacts(projectId);
  const hashes = new Map(decisions.map(fact => [fact.id, compactFingerprint(factFingerprint(fact))]));
  const recentSignature = fingerprint([...candidates.values()].map(factFingerprint));
  return { candidates, decisions, hashes, recentSignature };
}

/** Run the production import on a database copy without consuming any comparison work. */
export function migrateDecisionReviewCoverage(store: DistillStore) {
  const db = store.hub.db;
  return db.transaction(() => {
    db.exec(projectDecisionReviewsSchema);
    let importedRows = 0, anchorsBefore = 0, anchorsAfter = 0;
    for (const { id: projectId } of store.projects()) {
      const stored = store.getState(`project_decisions:${projectId}`);
      const previous = currentCheckpoint(stored);
      const { candidates, decisions, hashes } = decisionSnapshot(store, projectId);
      const { reviewed, imported } = decisionCoverage(store, projectId, hashes, previous);
      const pending = new Set(previous?.pending?.map(([hash]) => hash));
      const uncovered = (id: string, hash: string) => pending.has(hash) || (imported.get(id) ?? reviewed.get(id)) !== hash;
      if (!previous && !reviewed.size) {
        const recent = [...candidates.keys()].filter(id => hashes.has(id)).length;
        anchorsBefore += recent;
        anchorsAfter += recent;
      } else {
        if (previous?.seen) {
          const tracked = decisions.map(({ id, created_at }) => ({ id, rank: [Date.parse(created_at), factIdHash(id)] satisfies FactRank }))
            .sort((a, b) => newestFirst(a.rank, b.rank)).slice(0, 300);
          const before = new Set([...hashes].filter(([, hash]) => pending.has(hash)).map(([id]) => id));
          for (const { id, rank } of tracked) {
            const prior = previous.seen[rank[1]];
            if (prior ? prior !== hashes.get(id) : !previous.oldest || newestFirst(rank, previous.oldest) <= 0) before.add(id);
          }
          anchorsBefore += before.size;
        } else {
          anchorsBefore += [...hashes].filter(([id, hash]) => uncovered(id, hash)).length;
        }
        anchorsAfter += [...hashes].filter(([id, hash]) => uncovered(id, hash)).length;
      }
      if (imported.size) saveDecisionCoverage(store, projectId, imported, hashes);
      importedRows += imported.size;
    }
    const { n: reviewRows } = db.prepare<[], { n: number }>("SELECT count(*) AS n FROM project_decision_reviews").get()!;
    return { reviewRows, importedRows, anchorsBefore, anchorsAfter };
  }).immediate();
}

function comparisonOptions(store: DistillStore, candidates?: Map<string, Fact>) {
  const read = decisionEvidenceReader(store);
  const options = new Map<string, { fact: Fact; refs: string[] }>();
  const added = new Set<string>();
  const complete = new Set<string>();
  const refsByRecord = new Map<string, string>();
  const records = new Map<string, { id: string; user_turns: ReturnType<typeof decisionExcerpts> }>();
  function add(fact: Fact, evidence: ReturnType<typeof read>, limit: number) {
    const refs: string[] = [];
    const expected = evidence.slice(0, recordsPerFact);
    for (const entry of expected) {
      const turns = decisionExcerpts(entry.turns);
      const viewKey = JSON.stringify([entry.id, turns.map(t => t.confirmed_proposal)]);
      let ref = refsByRecord.get(viewKey);
      if (!ref) {
        if (records.size >= limit) continue;
        ref = `q${records.size + 1}`;
        refsByRecord.set(viewKey, ref);
        records.set(ref, { id: entry.id, user_turns: turns });
      }
      refs.push(ref);
    }
    if (!refs.length) return;
    options.set(`d${options.size + 1}`, { fact, refs });
    added.add(fact.id);
    if (refs.length === expected.length) complete.add(fact.id);
  }
  if (candidates && candidates.size > 1 && [...candidates.values()].some(isDecision)) {
    for (const fact of candidates.values()) add(fact, read(fact), recentRecords);
  }
  return { options, records, added, complete, add, read, fingerprint: () => fingerprint([
    [...options.values()].map(({ fact, refs }) => [factFingerprint(fact), refs]), [...records.values()],
  ]) };
}

function livePairs(pairs: ComparedPair[], hashes: Map<string, string>) {
  const active = new Set(hashes.values());
  return pairs.filter(pair => pair.every(hash => active.has(hash)));
}

export function projectDecisions(store: DistillStore, projectId: string) {
  const key = `project_decisions:${projectId}`;
  const stored = store.getState<unknown>(key);
  const previous = currentCheckpoint(stored);
  const snapshot = decisionSnapshot(store, projectId);
  const { candidates, decisions, hashes, recentSignature } = snapshot;
  const { reviewed, imported } = decisionCoverage(store, projectId, hashes, previous);
  const covered = (id: string, hash: string) => (imported.get(id) ?? reviewed.get(id)) === hash;
  const unreviewed = new Set([...hashes].filter(([id, hash]) => !covered(id, hash)).map(([id]) => id));
  const incremental = !!previous || reviewed.size > 0;
  const recentChanged = recentSignature !== previous?.recent;
  const keptPairs = livePairs(previous?.pairs ?? [], hashes);
  const changed = !previous || !hasCurrentCheckpoint(stored) || recentChanged || !!previous.pending?.length
    || !!previous.more || !!previous.retryIncomplete || keptPairs.length !== previous.pairs.length || unreviewed.size > 0;
  const comparedPairs = new Map(keptPairs.map(pair => [pairKey(pair), pair]));
  const incomplete = new Map(livePairs(previous?.incomplete ?? [], hashes).map(pair => [pairKey(pair), pair]));
  const byHash = new Map([...hashes].map(([id, hash]) => [hash, id]));
  const pending = new Map((previous?.pending ?? []).filter(([hash]) => byHash.has(hash)));
  const finished = new Map(imported);
  const evidence = comparisonOptions(store, changed ? candidates : undefined);
  const { options, records, added, complete, add, read } = evidence;
  let compared = previous?.compared ?? "", supplemented = false, retryIncomplete = false;
  const entries = new Map<string, DecisionEntry>();
  if (changed) {
    compared = evidence.fingerprint();
    const maxFacts = added.size + extraFacts;
    for (const fact of decisions) entries.set(fact.id, { fact, ...matchKeys(fact) });
    const byKey = indexDecisions(entries.values(), incremental ? candidates : undefined);
    const anchors = new Map<string, SupplementCursor | undefined>();
    const incompleteAnchors = new Set<string>();
    if (incremental) {
      for (const [hash, from] of pending) anchors.set(byHash.get(hash)!, from);
      // Partial pairs can become eligible when the recent window frees evidence slots.
      if (compared !== previous?.compared || previous?.retryIncomplete) for (const pair of incomplete.values()) {
        const ids = pair.map(hash => byHash.get(hash)!);
        if (ids.every(id => !added.has(id) || complete.has(id))) {
          for (const id of ids) {
            incompleteAnchors.add(id);
            if (!anchors.has(id)) anchors.set(id, undefined);
          }
        }
      }
      for (const id of unreviewed) if (!anchors.has(id)) anchors.set(id, undefined);
    } else {
      for (const id of candidates.keys()) anchors.set(id, undefined);
    }
    for (const [id, from] of anchors) {
      const anchor = entries.get(id);
      if (!anchor) continue;
      const hash = hashes.get(id)!;
      pending.delete(hash);
      for (const { fact, cursor } of relatedDecisions(anchor, byKey, from)) {
        const pair = pairKey(comparedPair(hash, hashes.get(fact.id)!));
        if (comparedPairs.has(pair)) continue;
        const missing = [anchor.fact, fact].filter(fact => !added.has(fact.id));
        if (!missing.length) continue;
        const excerpts = missing.map(read);
        if (excerpts.some(entries => !entries.length)) continue;
        if (added.size + missing.length > maxFacts) {
          if (incremental && !pending.has(hash)) pending.set(hash, cursor);
          if (added.size === maxFacts) break;
          continue;
        }
        for (const [i, fact] of missing.entries()) add(fact, excerpts[i]!, recentRecords + extraFacts * recordsPerFact);
        supplemented = true;
      }
      if (!pending.has(hash) && unreviewed.has(id)) finished.set(id, hash);
      incompleteAnchors.delete(id);
      if (added.size === maxFacts) {
        retryIncomplete = incompleteAnchors.size > 0;
        break;
      }
    }
    // First review starts from the recent window. Existing older facts are its baseline.
    if (!incremental) for (const [id, hash] of hashes) finished.set(id, hash);
  }
  const targets = [...options].filter(([, { fact }]) => fact.origin === "llm").map(([ref]) => ref);
  const sources = [...options].filter(([, { fact }]) => isDecision(fact)).map(([ref]) => ref);
  const compareRecent = previous ? recentChanged && compared !== previous.compared
    : stored !== "2:" + JSON.stringify([...candidates.keys()].sort());
  const canCompare = changed && (compareRecent || supplemented)
    && sources.some(source => targets.some(target => target !== source));
  if (canCompare) {
    for (const source of sources) for (const target of targets) {
      const newer = entries.get(options.get(source)!.fact.id), old = entries.get(options.get(target)!.fact.id);
      if (!newer || !old || !canPair(newer.fact, old.fact, newer, old)) continue;
      const pair = comparedPair(hashes.get(newer.fact.id)!, hashes.get(old.fact.id)!);
      const id = pairKey(pair);
      if (complete.has(newer.fact.id) && complete.has(old.fact.id)) {
        incomplete.delete(id);
        if (!comparedPairs.has(id)) comparedPairs.set(id, pair);
      } else if (!comparedPairs.has(id)) incomplete.set(id, pair);
    }
  }
  const pairs = [...comparedPairs.values()];
  const shared = [];
  for (const target of targets) {
    const old = options.get(target)!;
    const confirmations = old.refs.flatMap(ref => records.get(ref)!.user_turns).filter(t => t.confirmed_proposal);
    if (!confirmations.length) continue;
    for (const source of sources) {
      const newer = options.get(source)!;
      if (source === target || old.fact.thread_id !== newer.fact.thread_id) continue;
      const phrases = new Set<string>();
      for (const ref of newer.refs) for (const turn of records.get(ref)!.user_turns) for (const approval of confirmations) {
        if (turn.from <= approval.until) continue;
        for (const phrase of sharedPhrases(turn.text, approval.confirmed_proposal!, old.fact.text, newer.fact.text)) phrases.add(phrase);
      }
      if (phrases.size) shared.push({ old: target, newer: source, phrases: [...phrases].slice(0, 3) });
    }
  }
  const citation = { type: "object", additionalProperties: false, required: ["record_id", "quote"], properties: {
    record_id: { type: "string", ...(records.size ? { enum: [...records.keys()] } : {}) },
    quote: { type: "string", minLength: 1, maxLength: 160 },
  } };
  return {
    changed, canCompare,
    schema: { type: "array", maxItems: canCompare ? 8 : 0, items: {
      type: "object", additionalProperties: false, required: ["old_fact_id", "new_fact_id", "old", "newer", "scope"],
      properties: {
        old_fact_id: { type: "string", ...(targets.length ? { enum: targets } : {}) },
        new_fact_id: { type: "string", ...(sources.length ? { enum: sources } : {}) },
        old: citation, newer: citation, scope: { type: "object", additionalProperties: false, required: ["object", "version"],
          properties: { object: { type: "string", minLength: 2 }, version: { type: ["string", "null"], minLength: 1 } } },
      },
    } },
    refs: canCompare ? Object.fromEntries([...options].map(([ref, { fact }]) => [ref, fact.id] as const)
      .concat([...records].map(([ref, record]) => [ref, record.id]))) : {},
    input: canCompare ? {
      decision_facts: [...options].map(([id, { fact, refs }]) => ({
        id, kind: fact.kind, text: excerpt(redactString(fact.text).text, 280), origin: fact.origin,
        thread_id: fact.thread_id, evidence: refs,
      })),
      decision_evidence: [...records].map(([id, record]) => ({ id, user_turns: record.user_turns })),
      ...(shared.length ? { shared_scope_phrases: shared } : {}),
    } : {},
    save(afterReplacement = false) {
      if (!changed) return;
      const live = afterReplacement ? decisionSnapshot(store, projectId) : snapshot;
      const canAdvance = afterReplacement && canCompare && [...live.candidates.keys()].every(id => complete.has(id));
      const active = new Set(live.hashes.values());
      const continuation = [...pending].filter(([hash]) => active.has(hash));
      const waitingForEvidence = livePairs([...incomplete.values()], live.hashes).slice(-comparedPairsLimit);
      const checkpoint: DecisionCheckpoint = {
        recent: canAdvance ? live.recentSignature : recentSignature,
        pairs: (afterReplacement ? livePairs(pairs, live.hashes) : pairs).slice(-comparedPairsLimit),
        compared: canAdvance ? comparisonOptions(store, live.candidates).fingerprint() : compared,
        ...(continuation.length ? { pending: continuation } : {}),
        ...(waitingForEvidence.length ? { incomplete: waitingForEvidence } : {}),
        ...([...live.hashes].some(([id, hash]) => finished.get(id) !== hash && !covered(id, hash)) ? { more: true } : {}),
        ...(waitingForEvidence.length && retryIncomplete ? { retryIncomplete: true } : {}),
      };
      store.hub.db.transaction(() => {
        saveDecisionCoverage(store, projectId, finished, live.hashes);
        store.setState(key, checkpointPrefix + JSON.stringify(checkpoint));
      }).immediate();
    },
    apply(replacements: DecisionReplacement[]) {
      const liveEvidence = decisionEvidenceReader(store);
      const resolve = (id: string, cite: Citation, scope: DecisionReplacement["scope"]) => {
        const option = options.get(id);
        const record = records.get(cite.record_id);
        const mentionsScope = (turn: { text: string; confirmed_proposal?: string }) => {
          if (!turn.text.includes(cite.quote)) return false;
          if (turn.confirmed_proposal && cite.quote === turn.text)
            return matchesScope(turn.confirmed_proposal, turn.confirmed_proposal, scope);
          return cite.quote.trim().length >= 5 && matchesScope(turn.text, cite.quote, scope);
        };
        if (!option?.refs.includes(cite.record_id) || !record?.user_turns.some(mentionsScope)) return null;
        const fact = store.fact(option.fact.id);
        const thread = fact?.thread_id ? store.thread(fact.thread_id) : null;
        if (!fact || fact.invalid_at || fact.project_id !== projectId || thread?.project_id !== projectId
          || thread.id !== option.fact.thread_id || fact.text !== option.fact.text || fact.kind !== option.fact.kind) return null;
        const entry = liveEvidence(fact).find(r => r.id === record.id);
        const matching = entry?.turns.filter(t => t.text.includes(cite.quote)) ?? [];
        if (!matching.length || !matching.every(mentionsScope)) return null;
        const bounds = quoteBounds(matching, cite.quote);
        if (!bounds) return null;
        return { fact, bounds, cite: decisionCitation(store, record.id, cite.quote) };
      };
      const affected = new Set<string>();
      for (const link of replacements) {
        if (!canCompare || !targets.includes(link.old_fact_id) || !sources.includes(link.new_fact_id)) continue;
        const { object } = link.scope;
        if (object.trim().length < 2) continue;
        const old = resolve(link.old_fact_id, link.old, link.scope), newer = resolve(link.new_fact_id, link.newer, link.scope);
        if (!old || !newer || old.fact.origin !== "llm" || !isDecision(newer.fact) || old.fact.id === newer.fact.id
          || newer.bounds.start <= old.bounds.end) continue;
        store.invalidateFact(old.fact.id, newer.fact.id, "llm", new Date(newer.bounds.end).toISOString());
        store.setDecisionCitations(old.fact.id, newer.fact.id, { previous: old.cite, current: newer.cite });
        for (const row of store.supersessionDependents([old.fact.id])) if (row.thread_id && row.project_id === projectId) affected.add(row.thread_id);
      }
      for (const id of affected) {
        const thread = store.thread(id)!;
        const mark = store.getState<Record<string, unknown>>(`digest:${id}`);
        // 旧的检查点若没有 fact_ids，仍需让空输入轮看到本次替代。
        if (mark) store.setState(`digest:${id}`, { ...mark, fact_ids: [],
          brief_frames: mark.brief_frames ?? (thread.brief ? mark.frames ?? [] : []) });
        store.upsertThread({ ...thread, brief: null, needs_regen: 1 });
      }
      if (affected.size) store.setState("now", null);
      return affected.size;
    },
  };
}
