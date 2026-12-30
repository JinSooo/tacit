export const AUDIO_MATCH_THRESHOLDS = {
  maxOffsetMs: 120_000,
  maxMedianResidualMs: 8_000,
  windowMs: 20_000,
  minChineseChars: 12,
  minEnglishWords: 6,
  minSimilarity: 0.72,
  minAnchors: 3,
  minWindows: 2,
  minAnchorSpanMs: 30_000,
  minTimeCoverage: 0.80,
  minTextCoverage: 0.65,
  legacyMaxStartDifferenceMs: 30_000,
  legacyMinAnchors: 4,
  legacyMinTextCoverage: 0.85,
  ambiguityMargin: 0.10,
} as const;

const rules = AUDIO_MATCH_THRESHOLDS;
export type AudioMatchSource = "mac.audio" | "android.audio";
export type AudioMatchDecision = "fold_shorter" | "keep_both" | "undecided";
export type AudioInterval = { startMs: number; endMs: number };

export interface AudioMatchTurn {
  atMs: number | null;
  speaker: string;
  text: string;
  lineIndex: number;
}

export interface AudioMatchRoot extends AudioInterval {
  rootId: string;
  versionId: string;
  turns: readonly AudioMatchTurn[];
  private?: boolean;
  excluded?: boolean;
  unsupported?: boolean;
}

export interface AudioMatchScene {
  id: string;
  device: string;
  source: AudioMatchSource;
  roots: readonly AudioMatchRoot[];
}

export interface AudioMatchLineRef {
  rootId: string;
  versionId: string;
  lineIndex: number;
  partIndex?: number;
}

interface MatchSide extends AudioInterval {
  id: string;
  device: string;
  source: AudioMatchSource;
  roots: { rootId: string; versionId: string }[];
}

export interface AudioMatchCandidate {
  mac: MatchSide;
  android: MatchSide;
  /** Add this offset to Android timestamps to compare them on the Mac clock. */
  offsetMs: number | null;
  medianResidualMs: number | null;
  timeCoverage: number;
  textCoverage: { mac: number; android: number };
  similarity: number;
  anchorCount: number;
  aligned: { mac: AudioMatchLineRef[]; android: AudioMatchLineRef[]; similarity: number }[];
  decision: AudioMatchDecision;
  reason: string;
  /** Proven overlap on the Mac clock and complete roots proposed for folding. */
  overlap: AudioInterval[];
  fold: { source: AudioMatchSource; rootIds: string[]; coveringRootIds: string[] } | null;
}

type Features = Map<string, number>;
type Words = { tokens: string[]; protectedTokens: string[]; chinese: number; english: number };
type Unit = Words & AudioMatchLineRef & { at: number; root: AudioMatchRoot; speaker: string; features: Features };
type Scene = { side: MatchSide; roots: AudioMatchRoot[]; intervals: AudioInterval[]; units: Unit[]; features: Features; legacy: boolean };
type Chunk = { start: number; end: number; at: number; words: Words; features: Features; baseline: Features };
type Anchor = { mac: Chunk; android: Chunk; weight: number; similarity: number; shared: Features };

const han = /^\p{Script=Han}$/u;
const hesitation = /^(?:uh+|um+|hmm+|mm+|er+)$/u;
const chineseHesitation = /^[嗯啊哦噢呃唔欸诶]$/u;
const protectedWords = /[+-]?\d+(?:[.,]\d+)*|[零〇一二两三四五六七八九十百千万亿]+(?=[点時时分秒年月日号個个件枚次公斤厘毫米元台張张條条位份周週成度頁页层層组組盒把扇批步輪轮番])|(?:不|没|沒|无|無|别|別|拒绝|拒絕|禁止|取消|未|非)|\b(?:no|not|never|without|cannot|neither|nor|[a-z]+n't)\b/gu;

function wordsOf(text: string): Words {
  const clean = text.normalize("NFKC").toLowerCase().replace(/\[已脱敏:[^\]\r\n]*\]/gu, " ").replaceAll("’", "'");
  const tokens = (clean.match(/[+-]?\d+(?:[.,]\d+)*|\p{Script=Han}|[\p{Script=Latin}]+(?:'[\p{Script=Latin}]+)*/gu) ?? [])
    .filter(token => !hesitation.test(token) && !chineseHesitation.test(token));
  return {
    tokens,
    protectedTokens: clean.match(protectedWords) ?? [],
    chinese: tokens.filter(token => han.test(token)).length,
    english: tokens.filter(token => /^[\p{Script=Latin}]/u.test(token)).length,
  };
}

function gramCounts(tokens: string[]): Features {
  const counts: Features = new Map();
  for (let i = 0; i < tokens.length; i++) {
    for (const size of [2, 3]) {
      if (i + size > tokens.length) continue;
      const gram = tokens.slice(i, i + size).join(" ");
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

function addCounts(target: Features, source: Features) {
  for (const [key, count] of source) target.set(key, (target.get(key) ?? 0) + count);
}

function featureWeight(key: string, mac: Features, android: Features) {
  const tokens = key.split(" ");
  const latin = tokens.filter(token => /^[\p{Script=Latin}]/u.test(token)).length;
  // Six English words and twelve Han characters carry comparable weight. Repetition counts across the scene.
  return (1 + latin / tokens.length) / (1 + Math.log2(Math.max(1, mac.get(key) ?? 0, android.get(key) ?? 0)));
}

type Weight = (key: string) => number;
function total(features: Features, weight: Weight) {
  let sum = 0;
  for (const [key, count] of features) sum += weight(key) * count;
  return sum;
}

function sharedFeatures(left: Features, right: Features): Features {
  const shared: Features = new Map();
  for (const [key, count] of left) {
    const common = Math.min(count, right.get(key) ?? 0);
    if (common) shared.set(key, common);
  }
  return shared;
}

function union(intervals: readonly AudioInterval[]): AudioInterval[] {
  const out: AudioInterval[] = [];
  for (const item of intervals.slice().sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const last = out.at(-1);
    if (last && item.startMs <= last.endMs) last.endMs = Math.max(last.endMs, item.endMs);
    else out.push({ startMs: item.startMs, endMs: item.endMs });
  }
  return out;
}

function intersection(mac: AudioInterval[], android: AudioInterval[], offset: number, pad = 0): AudioInterval[] {
  const result: AudioInterval[] = [];
  let m = 0, a = 0;
  while (m < mac.length && a < android.length) {
    const left = mac[m]!, right = android[a]!;
    const start = Math.max(left.startMs, right.startMs + offset - pad);
    const end = Math.min(left.endMs, right.endMs + offset + pad);
    if (start <= end) result.push({ startMs: start, endMs: end });
    if (left.endMs <= right.endMs + offset + pad) m++;
    else a++;
  }
  return result;
}

const duration = (intervals: AudioInterval[]) => intervals.reduce((sum, interval) => sum + interval.endMs - interval.startMs, 0);

/** Older Android paragraphs can contain several ordered anchors on one original line. */
export function audioMatchTextParts(turn: Pick<AudioMatchTurn, "atMs" | "text">): string[] {
  return turn.atMs === null ? turn.text.split(/(?<=[。！？!?；;]|\.)(?:\s+|(?=\p{Script=Han}))/u) : [turn.text];
}

function prepareTranscript(input: readonly AudioMatchRoot[], allowLegacy: boolean) {
  const roots = input.slice().sort((a, b) => a.startMs - b.startMs || a.rootId.localeCompare(b.rootId));
  if (!roots.length || roots.some(root => !Number.isFinite(root.startMs) || !Number.isFinite(root.endMs) || root.endMs < root.startMs)) return null;
  const intervals = union(roots);
  const features: Features = new Map();
  const units = roots.flatMap(root => {
    if (root.private || root.excluded || root.unsupported) return [];
    return root.turns.slice().sort((a, b) => a.lineIndex - b.lineIndex).flatMap(turn => {
      const parts = audioMatchTextParts(turn);
      return parts.flatMap((text, partIndex) => {
        const words = wordsOf(text);
        if (!words.tokens.length) return [];
        const grams = gramCounts(words.tokens);
        addCounts(features, grams);
        return [{ ...words, at: turn.atMs ?? root.startMs, root, speaker: turn.speaker, features: grams,
          rootId: root.rootId, versionId: root.versionId, lineIndex: turn.lineIndex,
          ...(parts.length > 1 ? { partIndex } : {}) }];
      });
    });
  });
  // A dated line on either side keeps its absolute time. An old Android scene uses
  // root order throughout, so mixed old/new roots cannot impersonate precise timestamps.
  const legacy = allowLegacy && roots.some(root => root.turns.some(turn => turn.atMs === null));
  if (!legacy) units.sort((a, b) => a.at - b.at);
  return { roots, intervals, units, features, legacy };
}

function prepare(scene: AudioMatchScene): Scene | null {
  const transcript = prepareTranscript(scene.roots, scene.source === "android.audio");
  if (!transcript) return null;
  const { intervals, roots } = transcript;
  return { ...transcript, side: { id: scene.id, device: scene.device, source: scene.source,
    startMs: intervals[0]!.startMs, endMs: intervals.at(-1)!.endMs,
    roots: roots.map(({ rootId, versionId }) => ({ rootId, versionId })) } };
}

function chunks(units: Unit[], legacy: boolean): Chunk[] {
  const result: Chunk[] = [];
  for (const [start, first] of units.entries()) {
    const words: Words = { tokens: [], protectedTokens: [], chinese: 0, english: 0 };
    const baseline: Features = new Map();
    for (let end = start; end < units.length; end++) {
      const unit = units[end]!;
      if (end > start) {
        if (legacy || Math.floor(unit.at / rules.windowMs) > Math.floor(first.at / rules.windowMs) + 1) break;
      }
      words.tokens.push(...unit.tokens);
      words.protectedTokens.push(...unit.protectedTokens);
      words.chinese += unit.chinese;
      words.english += unit.english;
      addCounts(baseline, unit.features);
      if (words.chinese < rules.minChineseChars && words.english < rules.minEnglishWords) continue;
      result.push({ start, end, at: legacy ? first.root.startMs : first.at,
        words: { ...words, tokens: words.tokens.slice(), protectedTokens: words.protectedTokens.slice() },
        features: end === start ? first.features : gramCounts(words.tokens), baseline: new Map(baseline) });
    }
  }
  return result;
}

function unitIsCovered(unit: Unit, common: number, own: number, opposite: Chunk): boolean {
  if (own) return common / own >= rules.minSimilarity;
  return (" " + opposite.words.tokens.join(" ") + " ").includes(" " + unit.tokens.join(" ") + " ");
}

function findAnchors(mac: Scene, android: Scene, weight: Weight): Anchor[] {
  const here = chunks(mac.units, false);
  const there = chunks(android.units, android.legacy);
  const maxDelta = android.legacy ? rules.legacyMaxStartDifferenceMs : rules.maxOffsetMs + rules.windowMs;
  const anchors: Anchor[] = [];
  const macWeights = here.map(chunk => ({ features: total(chunk.features, weight), baseline: total(chunk.baseline, weight) }));
  const androidWeights = there.map(chunk => ({ features: total(chunk.features, weight), baseline: total(chunk.baseline, weight) }));
  for (const [index, m] of here.entries()) {
    if (android.legacy && mac.units[m.start]!.root !== mac.units[m.end]!.root) continue;
    const at = android.legacy ? mac.units[m.start]!.root.startMs : m.at;
    let first = 0, end = there.length;
    while (first < end) {
      const mid = Math.floor((first + end) / 2);
      if (there[mid]!.at < at - maxDelta) first = mid + 1;
      else end = mid;
    }
    const mWeight = macWeights[index]!;
    for (let i = first; i < there.length && there[i]!.at <= at + maxDelta; i++) {
      const a = there[i]!;
      if (m.words.protectedTokens.join(" ") !== a.words.protectedTokens.join(" ")) continue;
      const shared = sharedFeatures(m.features, a.features);
      const common = total(shared, weight);
      const aWeight = androidWeights[i]!;
      const similarity = common / Math.min(mWeight.features, aWeight.features);
      if (!Number.isFinite(similarity) || similarity < rules.minSimilarity) continue;
      // A window can bridge an ASR split, but unrelated leading or trailing
      // utterances cannot set the anchor's clock or extend its evidence.
      const edgeMatches = (unit: Unit, opposite: Chunk) =>
        unitIsCovered(unit, total(sharedFeatures(unit.features, shared), weight), total(unit.features, weight), opposite);
      if ((m.start !== m.end && (!edgeMatches(mac.units[m.start]!, a) || !edgeMatches(mac.units[m.end]!, a))) ||
          (a.start !== a.end && (!edgeMatches(android.units[a.start]!, m) || !edgeMatches(android.units[a.end]!, m)))) continue;
      // Cross-line grams help compare different line breaks. They add no extra reward
      // to the chain for gluing together lines which could have matched separately.
      const evidence = Math.min(common, mWeight.baseline, aWeight.baseline);
      anchors.push({ mac: m, android: a, similarity, shared, weight: evidence });
    }
  }
  return anchors;
}

type Chain = { index: number; weight: number; length: number; previous?: Chain };
function better(current: Chain | undefined, candidate: Chain | undefined): Chain | undefined {
  if (!candidate || !current) return candidate ?? current;
  const delta = candidate.weight - current.weight;
  if (Math.abs(delta) > 1e-9) return delta > 0 ? candidate : current;
  return candidate.length > current.length ? candidate : current;
}

/** Maximum-weight monotone chain of nonoverlapping chunks, with deterministic ties. */
function anchorChain(anchors: Anchor[], androidCount: number): Anchor[] {
  const tree: (Chain | undefined)[] = Array(androidCount + 1);
  const chainEnds: Chain[] = [];
  const byEnd = anchors.map((_, i) => i).sort((a, b) => anchors[a]!.mac.end - anchors[b]!.mac.end || a - b);
  let cursor = 0;
  let best: Chain | undefined;
  for (const [index, anchor] of anchors.entries()) {
    while (cursor < byEnd.length && anchors[byEnd[cursor]!]!.mac.end < anchor.mac.start) {
      const ended = byEnd[cursor++]!;
      for (let pos = anchors[ended]!.android.end + 1; pos < tree.length; pos += pos & -pos) {
        tree[pos] = better(tree[pos], chainEnds[ended]);
      }
    }
    let previous: Chain | undefined;
    for (let pos = anchor.android.start; pos > 0; pos -= pos & -pos) previous = better(previous, tree[pos]);
    const chain = { index, previous, weight: (previous?.weight ?? 0) + anchor.weight, length: (previous?.length ?? 0) + 1 };
    chainEnds.push(chain);
    best = better(best, chain);
  }
  const chain: Anchor[] = [];
  for (; best; best = best.previous) chain.push(anchors[best.index]!);
  // Repeated text has one vote, even when captured at several different times.
  const left = new Set<string>(), right = new Set<string>(), common = new Set<string>();
  return chain.reverse().filter(anchor => {
    const m = anchor.mac.words.tokens.join(" "), a = anchor.android.words.tokens.join(" ");
    const shared = [...anchor.shared.keys()].sort().join("\n");
    if (left.has(m) || right.has(a) || common.has(shared)) return false;
    left.add(m); right.add(a); common.add(shared);
    return true;
  });
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

type Side = "mac" | "android";
function matchedLines(scene: Scene, anchors: Anchor[], side: Side): AudioMatchLineRef[][] {
  return anchors.map(anchor => scene.units.slice(anchor[side].start, anchor[side].end + 1)
    .map(({ rootId, versionId, lineIndex, partIndex }) =>
      ({ rootId, versionId, lineIndex, ...(partIndex === undefined ? {} : { partIndex }) })));
}

function hasDialogue(scene: Scene, anchors: Anchor[], side: Side): boolean {
  const participants = anchors.flatMap(anchor => scene.units.slice(anchor[side].start, anchor[side].end + 1))
    .map(unit => unit.speaker.trim().normalize("NFKC"))
    .filter(speaker => speaker && !/^(?:未知说话人|说话人未确认|其他人|unknown|speaker)$/iu.test(speaker));
  // Require an identifiable participant taking turns. Simultaneous playback alone cannot supply that evidence.
  const roles = participants.map(speaker => speaker === "我" || /^me$/i.test(speaker));
  return roles.some((role, i) => i >= 2 && role !== roles[i - 1] && role === roles[i - 2]);
}

function anchoredRoots(scene: Scene, anchors: Anchor[], side: Side): AudioMatchRoot[] {
  const matched = new Set(anchors.flatMap(anchor => scene.units.slice(anchor[side].start, anchor[side].end + 1).map(unit => unit.root)));
  const hits = scene.roots.map(root => matched.has(root));
  const first = hits.indexOf(true);
  // Unproven roots at the ends remain separate even if their clock ranges
  // overlap the other recording. Do not skip an unproven root in the middle.
  return first < 0 ? [] : scene.roots.slice(first, hits.lastIndexOf(true) + 1);
}

function measureText(scene: Scene, roots: AudioMatchRoot[], anchors: Anchor[], side: Side, weight: Weight) {
  const selected = new Set(roots);
  let available = 0, covered = 0, cursor = 0;
  let last: Anchor | undefined, remaining: Features = new Map();
  const coveredUnits = new Set<number>();
  for (const [index, unit] of scene.units.entries()) {
    if (!selected.has(unit.root)) continue;
    const own = total(unit.features, weight);
    available += own;
    while (cursor < anchors.length && anchors[cursor]![side].end < index) cursor++;
    const anchor = anchors[cursor];
    if (!anchor || anchor[side].start > index) continue;
    if (last !== anchor) { last = anchor; remaining = new Map(anchor.shared); }
    const shared = sharedFeatures(unit.features, remaining);
    const common = total(shared, weight);
    for (const [key, count] of shared) remaining.set(key, remaining.get(key)! - count);
    const other = side === "mac" ? anchor.android : anchor.mac;
    if (unitIsCovered(unit, common, own, other)) coveredUnits.add(index);
    covered += common;
  }
  return { coverage: available ? covered / available : 0, available, coveredUnits };
}

function edgeSpeech(scene: Scene, roots: AudioMatchRoot[], covered: Set<number>, overlap: AudioInterval[], legacy: boolean) {
  const selected = new Set(roots);
  const indices = [...covered];
  const first = indices[0] ?? Infinity, last = indices.at(-1) ?? -1;
  return scene.units.some((unit, index) => {
    if (!selected.has(unit.root)) return false;
    if (!legacy && !overlap.some(interval => unit.at >= interval.startMs && unit.at <= interval.endMs)) return true;
    return !covered.has(index) && (index < first || index > last);
  });
}

function compareScenes(mac: Scene, android: Scene): AudioMatchCandidate {
  const result: AudioMatchCandidate = { mac: mac.side, android: android.side, offsetMs: null, medianResidualMs: null,
    timeCoverage: 0, textCoverage: { mac: 0, android: 0 }, similarity: 0, anchorCount: 0,
    aligned: [], decision: "keep_both", reason: "insufficient_anchors", overlap: [], fold: null };
  const allRoots = [...mac.roots, ...android.roots];
  if (allRoots.some(root => root.private || root.excluded || root.unsupported)) {
    return { ...result, reason: allRoots.some(root => root.private) ? "private" : allRoots.some(root => root.excluded) ? "excluded" : "unsupported_transcript" };
  }
  if (!mac.units.length || !android.units.length) return { ...result, reason: "no_usable_text" };
  const legacy = android.legacy;
  const weights = new Map<string, number>();
  const weight: Weight = key => {
    const cached = weights.get(key);
    if (cached !== undefined) return cached;
    const value = featureWeight(key, mac.features, android.features);
    weights.set(key, value);
    return value;
  };
  const candidates = findAnchors(mac, android, weight);
  const offsetOf = (anchor: Anchor) => (legacy ? mac.units[anchor.mac.start]!.root.startMs : anchor.mac.at) - anchor.android.at;
  let anchors = anchorChain(candidates, android.units.length);
  const minimum = legacy ? rules.legacyMinAnchors : rules.minAnchors;
  if (anchors.length >= minimum) {
    const estimate = median(anchors.map(offsetOf));
    if (anchors.some(anchor => Math.abs(offsetOf(anchor) - estimate) > rules.windowMs)) {
      anchors = anchorChain(candidates.filter(anchor => Math.abs(offsetOf(anchor) - estimate) <= rules.windowMs), android.units.length);
    }
  }
  const macLines = matchedLines(mac, anchors, "mac"), androidLines = matchedLines(android, anchors, "android");
  result.anchorCount = anchors.length;
  result.aligned = anchors.map((anchor, i) => ({ mac: macLines[i]!, android: androidLines[i]!, similarity: anchor.similarity }));
  result.similarity = anchors.length ? anchors.reduce((sum, anchor) => sum + anchor.similarity, 0) / anchors.length : 0;
  if (anchors.length < minimum) return result;
  const offsets = anchors.map(offsetOf);
  const offset = median(offsets);
  result.offsetMs = offset;
  result.medianResidualMs = median(offsets.map(value => Math.abs(value - offset)));
  if (Math.abs(offset) > rules.maxOffsetMs || result.medianResidualMs > rules.maxMedianResidualMs) {
    return { ...result, reason: "unstable_clock_offset" };
  }
  if (!legacy && (new Set(anchors.map(anchor => Math.floor(anchor.mac.at / rules.windowMs))).size < rules.minWindows ||
    anchors.at(-1)!.mac.at - anchors[0]!.mac.at < rules.minAnchorSpanMs)) {
    return { ...result, reason: "anchors_too_close" };
  }
  const macRoots = anchoredRoots(mac, anchors, "mac"), androidRoots = anchoredRoots(android, anchors, "android");
  const macRanges = union(macRoots), androidRanges = union(androidRoots);
  result.overlap = intersection(macRanges, androidRanges, offset).filter(interval => interval.endMs > interval.startMs);
  const androidOverlap = result.overlap.map(({ startMs, endMs }) => ({ startMs: startMs - offset, endMs: endMs - offset }));
  const macDuration = duration(macRanges), androidDuration = duration(androidRanges);
  result.timeCoverage = duration(result.overlap) / (Math.min(macDuration, androidDuration) || Infinity);
  const macText = measureText(mac, macRoots, anchors, "mac", weight), androidText = measureText(android, androidRoots, anchors, "android", weight);
  result.textCoverage = { mac: macText.coverage, android: androidText.coverage };
  if (result.timeCoverage < rules.minTimeCoverage) return { ...result, reason: "insufficient_time_coverage" };
  if (!hasDialogue(mac, anchors, "mac") && !hasDialogue(android, anchors, "android")) return { ...result, reason: "no_dialogue_evidence" };

  const shorter = macDuration < androidDuration ||
    (macDuration === androidDuration && macText.available < androidText.available) ? "mac" : "android";
  const first = shorter === "mac" ? mac : android;
  const roots = shorter === "mac" ? macRoots : androidRoots, covering = shorter === "mac" ? androidRoots : macRoots;
  const overlap = shorter === "mac" ? result.overlap : androidOverlap;
  const text = shorter === "mac" ? macText : androidText;
  if (text.coverage < (legacy ? rules.legacyMinTextCoverage : rules.minTextCoverage)) return { ...result, reason: "insufficient_text_coverage" };
  // An undated edge cannot be located within a partially covered root.
  if (edgeSpeech(first, roots, text.coveredUnits, overlap, legacy && shorter === "android") ||
      (legacy && duration(overlap) < duration(union(roots)))) return { ...result, reason: "uncovered_edge" };

  return { ...result, decision: "fold_shorter", reason: legacy ? "legacy_ordered_coverage" : "aligned_coverage",
    fold: { source: first.side.source, rootIds: roots.map(root => root.rootId), coveringRootIds: covering.map(root => root.rootId) } };
}

/** Report possible relationships. Each proven root can participate in at most one fold. */
export function matchAudioScenes(scenes: readonly AudioMatchScene[]): AudioMatchCandidate[] {
  const prepared = scenes.flatMap(scene => prepare(scene) ?? [])
    .sort((a, b) => a.side.startMs - b.side.startMs || a.side.id.localeCompare(b.side.id));
  const mac = prepared.filter(scene => scene.side.source === "mac.audio");
  const android = prepared.filter(scene => scene.side.source === "android.audio");
  const candidates: AudioMatchCandidate[] = [];
  let start = 0;
  for (const m of mac) {
    while (start < android.length && android[start]!.side.endMs + rules.maxOffsetMs < m.side.startMs) start++;
    for (let i = start; i < android.length && android[i]!.side.startMs - rules.maxOffsetMs <= m.side.endMs; i++) {
      const a = android[i]!;
      if (m.side.device !== a.side.device && intersection(m.intervals, a.intervals, 0, rules.maxOffsetMs).length) {
        candidates.push(compareScenes(m, a));
      }
    }
  }
  const score = (candidate: AudioMatchCandidate) => Math.min(candidate.timeCoverage,
    candidate.textCoverage[candidate.fold!.source === "mac.audio" ? "mac" : "android"]);
  const competing = new Map<string, AudioMatchCandidate[]>();
  const rootsOf = (candidate: AudioMatchCandidate) => [...candidate.fold!.rootIds, ...candidate.fold!.coveringRootIds];
  for (const candidate of candidates) {
    if (!candidate.fold) continue;
    for (const root of rootsOf(candidate)) {
      const others = competing.get(root) ?? [];
      others.push(candidate);
      competing.set(root, others);
    }
  }
  return candidates.map(candidate => {
    if (!candidate.fold) return candidate;
    for (const root of rootsOf(candidate)) {
      const others = competing.get(root)!;
      const best = Math.max(...others.map(score));
      if (best - score(candidate) >= rules.ambiguityMargin) {
        return { ...candidate, decision: "keep_both", reason: "stronger_candidate", fold: null };
      }
    }
    if (rootsOf(candidate).some(root => competing.get(root)!.some(other =>
      other !== candidate && Math.abs(score(other) - score(candidate)) < rules.ambiguityMargin))) {
      return { ...candidate, decision: "undecided", reason: "competing_coverage", fold: null };
    }
    return candidate;
  });
}

const timelineMatch = {
  // Most of the shorter recording must coincide in real time.
  minTimeOverlap: 0.5,
  // Allow ASR variation because the timeline keeps both originals. Three
  // distinct ordered matches on the same clock are required.
  minSimilarity: 0.6,
  minAnchors: 3,
  // The matches must spread across the overlap. A shared opening alone can
  // occur when the phone is carried away during the conversation. Text
  // coverage is not required: the device nearer the speaker often hears far
  // more, so each side covering half rejected every real pair in a 15-day
  // sample, while unrelated recordings put on one clock produced no matches.
  minAnchorSpread: 0.4,
} as const;

type TimelineScene = Pick<AudioMatchScene, "device" | "roots"> & { source: string };

/** Compare timeline fragments without applying the criteria for folding a saved recording. */
export function shareTimelineConversation(left: TimelineScene, right: TimelineScene): boolean {
  if (left.device === right.device) return false;
  const intervals = [union(left.roots), union(right.roots)] as const;
  const overlap = intersection(...intervals, 0).filter(({ startMs, endMs }) => startMs < endMs);
  const shorter = Math.min(...intervals.map(duration));
  if (duration(overlap) <= shorter * timelineMatch.minTimeOverlap) return false;

  const watch = left.source === "watch.audio" || right.source === "watch.audio";
  const withinOverlap = (roots: readonly AudioMatchRoot[]) => roots.map(root => ({
    ...root,
    turns: root.turns.filter(({ atMs }) => overlap.some(({ startMs, endMs }) => {
      if (atMs !== null && startMs <= atMs && atMs <= endMs) return true;
      if (startMs >= root.endMs || endMs <= root.startMs) return false;
      if (atMs === null) return true;
      // The watch sends the span of each sentence. A matching sentence can
      // already be in progress at the start of that span. Multi-line records
      // only give whole-second clocks, so allow one tick at the leading edge.
      return watch && (root.turns.length === 1 && atMs === root.startMs || atMs < startMs && startMs - atMs <= 1000);
    })),
  }));
  const untimed = (scene: typeof left) => scene.roots.some(root => root.turns.some(turn => turn.atMs === null));
  // The ordered legacy path expects the only side with untimed paragraphs on the right.
  if (untimed(left) && untimed(right)) return false;
  const [timed, other] = untimed(left) ? [right, left] : [left, right];
  const m = prepareTranscript(withinOverlap(timed.roots), false);
  const a = prepareTranscript(withinOverlap(other.roots), true);
  if (!m?.units.length || !a?.units.length) return false;

  const weights = new Map<string, number>();
  const weight: Weight = key => {
    let value = weights.get(key);
    if (value === undefined) weights.set(key, value = featureWeight(key, m.features, a.features));
    return value;
  };
  // Drafts are rebuilt on read. Compare individual utterances within one
  // clock window, avoiding the folding check's search over multi-line chunks.
  const here = chunks(m.units, true);
  const there = chunks(a.units, true).map(chunk => ({
    ...chunk, at: a.legacy ? chunk.at : a.units[chunk.start]!.at, grams: total(chunk.features, weight),
  }));
  const tolerance = a.legacy ? rules.legacyMaxStartDifferenceMs : rules.windowMs;
  const candidates: Anchor[] = [];
  for (const chunk of here) {
    const at = a.legacy ? chunk.at : m.units[chunk.start]!.at;
    const grams = total(chunk.features, weight);
    const protectedTokens = chunk.words.protectedTokens.join(" ");
    let first = 0, end = there.length;
    while (first < end) {
      const middle = Math.floor((first + end) / 2);
      if (there[middle]!.at < at - tolerance) first = middle + 1;
      else end = middle;
    }
    for (let i = first; i < there.length && there[i]!.at <= at + tolerance; i++) {
      const opposite = there[i]!;
      if (protectedTokens !== opposite.words.protectedTokens.join(" ")) continue;
      const shared = sharedFeatures(chunk.features, opposite.features);
      const common = total(shared, weight);
      const similarity = common / Math.min(grams, opposite.grams);
      if (similarity >= timelineMatch.minSimilarity) {
        candidates.push({ mac: chunk, android: opposite, weight: common, similarity, shared });
      }
    }
  }
  const anchors = anchorChain(candidates, a.units.length);
  if (anchors.length < timelineMatch.minAnchors) return false;
  const times = anchors.map(anchor => m.units[anchor.mac.start]!.at);
  const extent = Math.max(...overlap.map(({ endMs }) => endMs)) - Math.min(...overlap.map(({ startMs }) => startMs));
  return Math.max(...times) - Math.min(...times) >= extent * timelineMatch.minAnchorSpread;
}
