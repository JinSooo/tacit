// bun scripts/benchmark-reading-context.ts
// Counterfactual: start at the first eligible original, then explicitly open its context.
// Never call this from search or Ask. Use only the disposable synthetic database below.
import { strict as assert } from "node:assert";
import type { AskScope } from "../hub/src/ask-scope.ts";
import { conversationsIn } from "../hub/src/conversations.ts";
import type { HubDB } from "../hub/src/db.ts";
import { AUDIO_SOURCES, isWeChatSource } from "../hub/src/record-sources.ts";
import { setup } from "../hub/test/helpers.ts";
import { shorterSearchTerms } from "../packages/record/search-snippet.ts";
import { reader } from "./local-search-candidates.ts";
import { denseDigest, seed } from "./local-search-corpus.ts";

// Use the desktop search order. Keep the full query distinct from the short query;
// the second one costs a deliberate change of search terms.
export function openFirst(hub: HubDB, scope: AskScope, q: string) {
  return hub.db.transaction(() => {
    const get = reader(hub, scope);
    if (!q.trim() || !scope.source) throw Error("Expected a query scoped to one source");
    const page = hub.list(new URLSearchParams({
      from: scope.from!, to: scope.to!, source: scope.source, q, limit: "50",
    }));
    const roots = new Set(page.records.map(r => r.id && hub.rootId(r.id)).filter((id): id is string => !!id));
    const candidates = Array.from(roots).flatMap(id => get(id) ?? []);
    const focus = candidates[0];
    // Even a result we cannot grade prevents a zero-match suggestion in the app.
    if (!focus) return { candidates, context: [], empty: !page.records.length && !page.next_cursor };
    const { device, source, record_id: id } = focus;
    const time = Date.parse(focus.t_start);
    let ids: string[] = [];
    if (AUDIO_SOURCES.has(source)) {
      const group = conversationsIn(hub, time, time, device).find(g => g.record_ids.includes(id));
      if (group) ids = group.record_ids;
    } else if (isWeChatSource(source)) {
      const chat = JSON.parse(focus.context ?? "{}")?.chat;
      if (chat) {
        const page = hub.list(new URLSearchParams({
          from: new Date(time - 3_600_000).toISOString(), to: new Date(time + 3_600_000).toISOString(),
          source, limit: "500",
        }));
        ids = page.records.filter(r => r.device === device && r.context?.chat === chat)
          .sort((a, b) => Date.parse(a.t_start!) - Date.parse(b.t_start!) || a.id!.localeCompare(b.id!)).map(r => r.id!);
      }
    }
    // Bound even a long audio conversation. Eligibility is checked after taking the
    // window, so hiding a row never silently replaces it with a more distant one.
    const at = ids.indexOf(id);
    const window = at < 0 ? [id] : ids.slice(Math.max(0, at - 8), at + 9);
    const context = window.flatMap(ref => {
      const row = get(ref);
      return row && row.device === device && row.source === source ? [row] : [];
    });
    return { candidates, context, empty: false };
  })();
}

export function measureReading() {
  const ctx = setup();
  try {
    const corpus = seed(ctx, "dense");
    return (["query", "firstTerm", "retryWhenEmpty"] as const).map(strategy => {
      const rows = corpus.examples.map(item => {
        const terms = item.plan.queries[0].keywords;
        const initial = openFirst(ctx.db, item.scope, strategy === "firstTerm" ? terms.split(/\s+/u)[0] : terms);
        // Freeze the original first-word choice, even when the interface offers several.
        const retry = strategy === "retryWhenEmpty" && initial.empty ? shorterSearchTerms(terms)[0] : undefined;
        const { candidates, context } = retry ? openFirst(ctx.db, item.scope, retry) : initial;
        const seen = new Set<string>();
        function verify(row: typeof candidates[number]) {
          const control = corpus.check(item, row.record_id);
          assert.equal(control.version.id, row.version_id);
          assert.equal(control.version.body, row.body);
          seen.add(row.record_id);
          return control.label;
        }
        const results = candidates.map(verify), opened = context.map(verify);
        assert(!results.length || opened.includes(results[0]));
        const need = item.need.map(id => corpus.check(item, id).label);
        const hit = (ids: string[]) => !!need.length && need.every(label => ids.includes(label));
        const extra = opened.filter(label => !results.includes(label));
        return { id: item.id, retry, results, opened, need, listHit: hit(results), openedHit: hit(opened),
          combinedHit: hit([...results, ...opened]), read: seen.size, extra: extra.length,
          extraDistractors: extra.filter(label => !need.includes(label)).length,
          drafts: context.filter(row => corpus.check(item, row.record_id).draft).length };
      });
      const sum = (fn: (row: typeof rows[number]) => number) => rows.reduce((n, r) => n + fn(r), 0);
      return {
        strategy, questions: rows.length, answerable: rows.filter(r => r.need.length).length,
        retried: rows.filter(r => r.retry).map(r => r.id),
        listHits: rows.filter(r => r.listHit).length, openedHits: rows.filter(r => r.openedHit).length,
        combinedHits: rows.filter(r => r.combinedHit).length,
        gains: rows.filter(r => r.combinedHit && !r.listHit).map(r => r.id),
        missed: rows.filter(r => r.need.length && !r.combinedHit).map(r => r.id),
        unanswerableWithResults: rows.filter(r => !r.need.length && r.results.length).map(r => r.id),
        read: sum(r => r.read), extra: sum(r => r.extra), extraDistractors: sum(r => r.extraDistractors),
        draftsOpened: sum(r => r.drafts), rows,
      };
    });
  } finally { ctx.cleanup(); }
}

if (import.meta.main) console.log(JSON.stringify({ denseDigest, reports: measureReading() }, null, 2));
