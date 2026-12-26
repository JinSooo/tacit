// bun scripts/benchmark-local-search.ts [all|development|challenge|holdout|trial|dense] [--details] [--runs=3]
// Offline only. Compare the first answer prompt from the real temporary Hub with local candidate lists.
import { strict as assert } from "node:assert";
import { setup } from "../hub/test/helpers.ts";
import { arms, limits, localCandidates, type Arm, type Candidate, type Passage } from "./local-search-candidates.ts";
import { denseDigest, sceneDigest, seed, sets, type SetName } from "./local-search-corpus.ts";

type Score = {
  ids: string[]; hit: boolean; pairs: number; badPairs: number; drafts: number; unrelated: number;
  added: number; addedOffTarget: number; removed: number; chars: number; addedChars: number;
};
type Sample = { id: string; kind: string; answerable: boolean; fullHit: boolean; scores: Record<Arm, Score> };
const total = (values: number[]) => values.reduce((a, b) => a + b, 0);
const count = <T>(items: T[], fn: (item: T) => boolean) => items.filter(fn).length;
const characters = (row: Passage) => total(row.lines.map(line => [...line.quote].length));
const timed = (values: number[]) => {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p: number) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3);
  return { samples: values.length, medianMS: at(.5), p95MS: at(.95), totalMS: +total(values).toFixed(2) };
};

function scores(rows: Sample[], arm: Arm) {
  const yes = rows.filter(r => r.answerable), no = rows.filter(r => !r.answerable);
  const gains = yes.filter(r => !r.scores.first.hit && r.scores[arm].hit).map(r => r.id);
  const losses = yes.filter(r => r.scores.first.hit && !r.scores[arm].hit).map(r => r.id);
  const sum = (fn: (s: Score) => number) => total(rows.map(r => fn(r.scores[arm])));
  const falsePositives = no.filter(r => r.scores[arm].ids.length);
  const byKind = Object.fromEntries([...new Set(rows.map(r => r.kind))].map(kind => {
    const relevant = yes.filter(r => r.kind === kind), absent = no.filter(r => r.kind === kind);
    return [kind, { hit: count(relevant, r => r.scores[arm].hit), answerable: relevant.length,
      nonempty: count(absent, r => !!r.scores[arm].ids.length), absent: absent.length }];
  }));
  return {
    hit: count(yes, r => r.scores[arm].hit), gains, losses,
    bothHit: count(yes, r => r.scores.first.hit && r.scores[arm].hit),
    bothMiss: count(yes, r => !r.scores.first.hit && !r.scores[arm].hit),
    missed: yes.filter(r => !r.scores[arm].hit).map(r => r.id),
    falsePositives: falsePositives.map(r => r.id),
    newFalsePositives: falsePositives.filter(r => !r.scores.first.ids.length).map(r => r.id),
    pairs: sum(s => s.pairs), badPairs: sum(s => s.badPairs),
    excerpts: sum(s => s.ids.length), chars: sum(s => s.chars), drafts: sum(s => s.drafts), unrelated: sum(s => s.unrelated),
    added: sum(s => s.added), addedChars: sum(s => s.addedChars), removed: sum(s => s.removed),
    addedOffTarget: rows.filter(r => r.scores[arm].addedOffTarget).map(r => r.id), byKind,
  };
}

export async function evaluate(set: SetName, runs = 1, details = false) {
  const ctx = setup();
  try {
    const corpus = seed(ctx, set);
    const traces = [], rows: Sample[] = [];
    const baseMS: number[] = [], extraMS: number[] = [];
    let lookups = 0, extraRead = 0, extraReadChars = 0, fullCount = 0;
    for (let round = 0; round < runs; round++) for (const [i, item] of corpus.examples.entries()) {
      const check = (id: string) => corpus.check(item, id);
      const label = (id: string) => check(id).label;
      const start = performance.now();
      const full = await corpus.first(item);
      baseMS.push(performance.now() - start);
      const initial = full.map(record_id => ({ record_id, version_id: check(record_id).version.id }));
      const then = performance.now();
      const probe = localCandidates(ctx.db, { question: item.question, queries: item.plan.queries, scope: item.scope, initial });
      extraMS.push(performance.now() - then);
      const baseline = full.slice(0, limits.excerpts);
      const extra = probe.inspected.filter(row => !full.includes(row.record_id));
      // Compare to the independently materialized corpus, not the retrieval predicates. Fail closed on
      // mismatches in ANY inspected original (including rejected anchors), not only on final candidates.
      const verify = (row: Passage) => {
        const { root, version } = check(row.record_id);
        assert.deepEqual([row.version_id, row.device, row.source, row.t_start],
          [version.id, root.device, root.source, root.t_start], "Wrong version or origin for " + item.id);
        assert.deepEqual(row.lines, version.body.split("\n").map((quote, line_index) => ({ line_index, quote })));
      };
      probe.inspected.forEach(verify);
      const need = item.need;
      const hit = (ids: string[]) => need.length > 0 && need.every(id => ids.includes(id));
      function score(groups: Candidate[]): Score {
        const passages = groups.flatMap(g => g.passages);
        passages.forEach(verify);
        const ids = passages.map(p => p.record_id);
        assert(ids.length <= limits.excerpts && new Set(ids).size === ids.length);
        const pairs = groups.filter(g => g.passages.length > 1);
        const added = passages.filter(p => !baseline.includes(p.record_id));
        return {
          ids: ids.map(label), hit: hit(ids), pairs: pairs.length,
          badPairs: count(pairs, g => g.passages.length !== need.length || g.passages.some((p, n) => p.record_id !== need[n])),
          drafts: count(ids, id => check(id).draft), unrelated: count(ids, id => !need.includes(id) && !check(id).draft),
          chars: total(passages.map(characters)), added: added.length, addedChars: total(added.map(characters)),
          addedOffTarget: count(added, p => !need.includes(p.record_id)), removed: count(baseline, id => !ids.includes(id)),
        };
      }
      const results = Object.fromEntries(arms.map(arm => [arm, score(probe.results[arm])])) as Record<Arm, Score>;
      assert.deepEqual(results.first.ids, baseline.map(label), "Baseline lost a quote");
      const sample = { id: item.id, kind: item.kind, answerable: !!need.length, fullHit: hit(full), scores: results };
      if (round) {
        assert.deepEqual(sample, rows[i], "Replayed selection changed for " + set + "/" + item.id);
        continue;
      }
      rows.push(sample);
      lookups += probe.lookups;
      extraRead += extra.length;
      extraReadChars += total(extra.map(characters));
      fullCount += full.length;
      if (!details) continue;
      const originals = Object.fromEntries(probe.inspected.map(p => [label(p.record_id), p]));
      for (const id of full.slice(limits.excerpts)) {
        const { root, version } = check(id);
        originals[label(id)] = {
          record_id: id, version_id: version.id, source: root.source, device: root.device, t_start: root.t_start,
          lines: version.body.split("\n").map((quote, line_index) => ({ line_index, quote })),
        };
      }
      traces.push({
        id: item.id, kind: item.kind, question: item.question, queries: item.plan.queries, scope: item.scope,
        need: need.map(label), full: full.map(label), scores: results,
        groups: Object.fromEntries(arms.map(arm => [arm, probe.results[arm].map(g =>
          ({ mode: g.mode, ids: g.passages.map(p => label(p.record_id)) }))])),
        originals,
      });
    }
    return {
      set, questions: rows.length, answerable: count(rows, r => r.answerable), absent: count(rows, r => !r.answerable),
      ingested: corpus.ingested, fullHit: count(rows, r => r.fullHit), fullCount, lookups, extraRead, extraReadChars,
      outOfScope: 0, // check() and verify() abort instead of printing a successful run on the first mismatch.
      baselineTime: timed(baseMS), additionalTime: timed(extraMS),
      arms: Object.fromEntries(arms.map(arm => [arm, scores(rows, arm)])) as Record<Arm, ReturnType<typeof scores>>,
      ...(details ? { traces } : {}),
    };
  } finally { ctx.cleanup(); }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const set = args.find(a => !a.startsWith("--")) ?? "all";
  const runs = Number(args.find(a => a.startsWith("--runs="))?.slice(7) ?? "1");
  assert((set === "all" || sets.includes(set as SetName)) && args.every(a => a === set || a === "--details" ||
    /^--runs=\d+$/u.test(a)) && Number.isInteger(runs) && runs >= 1 && runs <= 10,
    "usage: bun scripts/benchmark-local-search.ts [all|" + sets.join("|") + "] [--details] [--runs=1..10]");
  const reports = [];
  for (const name of sets) if (set === "all" || set === name) reports.push(await evaluate(name, runs, args.includes("--details")));
  console.log(JSON.stringify({ metric: "first-round candidates only", bun: Bun.version, runs, limits, sceneDigest, denseDigest, reports }, null, 2));
}
