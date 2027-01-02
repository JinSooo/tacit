import { onMac } from "../bridge";
import {
  announce,
  batch,
  cleanup,
  computed,
  effect,
  keymap,
  List,
  signal,
  untracked,
  View,
  Text,
  type InputRef,
  type ListRef,
} from "nsh";
import { api, RequestError } from "../api";
import type { Project } from "../backendTypes";
import { readLocalTimeline, recordTimelineFocus } from "../localTimeline";
import {
  answers,
  canQuote,
  generation,
  lang,
  offline,
  openSearchResult,
  overlays,
  searchPosition,
  push,
  ready,
  recentSearches,
  remote,
  rememberSearch,
  revision,
  search,
  searchExpansion,
  searchFocus,
  t,
} from "../session";
import { Button, Failure, Field, Hint, Icon, Label, Loading, Row, Stack, Tip, Tool } from "../ui/Controls";
import { palette as c } from "../appearance";
import { columnWidth, pageEnd, pageInset, pageTop, rowEdge } from "../ui/layout";
import { action, read } from "../useResource";
import { AskAnswer, askHistory, type AskTurn } from "./AskAnswer";
import type { AskEvidence, AskScope } from "./askTypes";
import { Filters } from "./Filters";
import { knownQuoteMarks, rememberQuoteMarks, type MarkPage } from "./quoteMarks";
import { bounds, independentFailure, markPage, searchBatch, type SearchFilter, type SearchResults } from "./results";
import { matchLabel, SearchRow } from "./Rows";
import { hits, type Hit } from "./hits";
import { beingDeleted } from "../timeline/SegmentActions";
import { searchWords } from "./words";

export function SearchPage(p: { projects: Project[] }) {
  const l = searchWords(lang()),
    selected = signal(-1),
    loading = signal(false),
    asking = signal(false);
  const composing = signal(false),
    query = computed(() => search().query.trim()),
    typed = signal(query());
  const filter = computed<SearchFilter>(() => ({
    ...(search().source ? { source: search().source } : {}),
    ...(search().project ? { project: search().project } : {}),
    ...(search().from && search().to ? { days: { first: search().from, last: search().to } } : {}),
  }));
  const marked = () => search().marked;
  const probing = read(async () => (await api.listQuoteMarks({ q: "" }, generation())).marks.length > 0, {
    key: () => String(generation()),
    enabled: canQuote,
    revision,
    interval: 30000,
  });
  effect(() => {
    const exists = probing.value();
    if (exists !== undefined && !probing.error()) rememberQuoteMarks(generation(), exists);
  });
  const scope = computed<AskScope>(() => ({
    ...bounds(filter()),
    ...(marked() ? { marked_only: true } : {}),
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  const identity = computed(() =>
    JSON.stringify([query(), filter(), marked(), generation(), revision(), lang(), canQuote(), offline()]),
  );
  const active = () => !!query() || !!Object.keys(filter()).length || marked();
  const resultKey = signal<string>(),
    result = signal<SearchResults>(),
    marks = signal<MarkPage>(),
    problem = signal<unknown>(),
    moreProblem = signal<unknown>();
  const expansion = computed(() =>
    searchExpansion()?.key === identity()
      ? searchExpansion()!
      : { key: identity(), item: "", matches: new Set<string>() },
  );
  const expanded = () => expansion().item;
  const toggle = (row: Hit) => searchExpansion.set({ ...expansion(), item: expanded() === row.key ? "" : row.key });
  const hitsShown = computed<Hit[]>(() => {
    // The list can update before the effect below clears the previous results.
    // Never remount old rows (and restart their project reads) for a new query.
    if (resultKey() !== identity()) return [];
    return marked()
      ? (marks()?.marks ?? []).map((mark) => ({ key: "m" + mark.id, kind: "mark", mark }))
      : hits(result(), p.projects, expansion().matches).filter(
          (r) => r.kind !== "item" || !beingDeleted(r.item, r.item.canonicalDate),
        );
  });
  const current = computed(() => (answers()?.key === identity() ? (answers()?.turns ?? []) : []));
  const askingAllowed = () =>
    !composing() && !filter().project && ready() && !asking() && !overlays().length && !offline();
  const finished = () =>
    !!result() &&
    !result()?.offline &&
    !result()?.missing.length &&
    !result()?.activityCursor &&
    !result()?.recordCursor;
  const armed = () =>
    !marked() &&
    !loading() &&
    !problem() &&
    !moreProblem() &&
    !hitsShown().length &&
    finished() &&
    !current().length &&
    askingAllowed();
  const available = () =>
    marked()
      ? !!marks()?.next_cursor
      : !!(result()?.missing.length || result()?.activityCursor || result()?.recordCursor);
  let input: InputRef | undefined,
    list: ListRef | undefined,
    request: AbortController | undefined,
    question: AbortController | undefined;
  // Results are a subset of the day. Read at most once for each visible
  // date that has a single matched project, and share it across its rows.
  const projectDays = new Map<string, Promise<boolean>>();
  // Nearby local dates can need the same adjacent page for timezone conversion.
  // Only share pending lookups. A primary read may initiate a sync, so keep it separate.
  const adjacent = new Map<string, ReturnType<typeof api.day>>();
  function readDay(date: string, neighbor = false) {
    if (!neighbor) return api.day(date);
    const pending = adjacent.get(date);
    if (pending) return pending;
    const page = api.day(date, true).finally(() => {
      if (adjacent.get(date) === page) adjacent.delete(date);
    });
    adjacent.set(date, page);
    return page;
  }
  let dayRequest = new AbortController();
  function multipleProjects(date: string) {
    let found = projectDays.get(date);
    if (!found) {
      found = readLocalTimeline(date, {
        readDay,
        readTimeZone: api.hubTimeZone,
        signal: dayRequest.signal,
        remote: remote(),
        offline: offline(),
      }).then(
        (day) => new Set(day?.rows.flatMap((row) => (row.item.project_id ? [row.item.project_id] : []))).size > 1,
      );
      projectDays.set(date, found);
    }
    return found;
  }
  let previous = identity(),
    place = searchPosition(previous),
    loaded = 0;
  function cancel() {
    question?.abort();
    question = undefined;
    asking.set(false);
    const done = current().filter((turn) => !!turn.reply || !!turn.failure);
    answers.set(done.length ? { key: identity(), turns: done } : undefined);
  }
  cleanup(() => {
    if (loaded && identity() === previous) place.selected = hitsShown()[selected()]?.key;
    dayRequest.abort();
    adjacent.clear();
    request?.abort();
    question?.abort();
    if (asking()) cancel();
  });
  effect(() => {
    const key = identity();
    if (previous !== key) {
      previous = key;
      dayRequest.abort();
      dayRequest = new AbortController();
      projectDays.clear();
      adjacent.clear();
      untracked(() => {
        question?.abort();
        question = undefined;
        place = searchPosition(key);
        loaded = 0;
        batch(() => {
          answers.set(undefined);
          asking.set(false);
          selected.set(-1);
          searchExpansion.set(undefined);
        });
      });
    }
  });
  effect(() => {
    const value = query();
    if (value === typed() || composing()) return;
    if (!value) {
      typed.set("");
      return;
    }
    // Coalesce a burst of typing. Give broad single-character matches and
    // remote searches more time, without delaying a committed local phrase.
    const delay = remote() || /^.$/u.test(value) ? 240 : 100;
    const timer = setTimeout(() => typed.set(value), delay);
    return () => clearTimeout(timer);
  });
  effect(() => {
    searchFocus();
    requestAnimationFrame(() => input?.focus());
  });
  async function load(more = false) {
    if (more && (loading() || !available())) return;
    request?.abort();
    const req = (request = new AbortController()),
      signal = req.signal,
      key = identity();
    const live = () => !signal.aborted && key === identity();
    batch(() => {
      loading.set(true);
      problem.set(undefined);
      moreProblem.set(undefined);
    });
    if (!more) loaded = 0;
    // Use fresh cursors when the list is rebuilt. Never repeat an Ask, or
    // advance the good half of a partial search while retrying the other.
    const restore = place.offset,
      requested = place.depth;
    try {
      do {
        const retry = !!result()?.missing.length;
        if (marked()) {
          if (!canQuote()) throw new RequestError(403);
          const previous = loaded ? marks() : undefined;
          const next = await markPage(query(), filter(), generation(), signal, previous?.next_cursor ?? undefined);
          if (!live()) return;
          marks.set({
            marks: [...new Map([...(previous?.marks ?? []), ...next.marks].map((m) => [m.id, m])).values()],
            next_cursor: next.next_cursor,
          });
        } else {
          const next = await searchBatch(query(), filter(), signal, loaded ? result() : undefined, {
            preferLive: place.preferLive,
            onSyncMatch: (preview) => {
              if (live() && !loaded) result.set(preview);
            },
          });
          if (!live()) return;
          result.set(next);
        }
        if (!retry || !loaded) loaded++;
      } while (loaded < requested && available() && !result()?.missing.length);
      if (!result()?.missing.length) place.depth = loaded;
      if (!more) {
        const i = hitsShown().findIndex((hit) => hit.key === place.selected);
        selected.set(i);
        requestAnimationFrame(() => {
          if (live()) list?.scrollToOffset({ offset: restore, animated: false });
        });
      }
    } catch (error) {
      if (!live()) return;
      if (loaded && independentFailure(error)) moreProblem.set(error);
      else
        batch(() => {
          problem.set(error);
          result.set(undefined);
          marks.set(undefined);
        });
    } finally {
      if (live()) loading.set(false);
    }
  }
  effect(() => {
    const key = identity(),
      submitted = typed(),
      online = ready();
    untracked(() => {
      request?.abort();
      batch(() => {
        resultKey.set(key);
        result.set(undefined);
        marks.set(undefined);
        problem.set(undefined);
        moreProblem.set(undefined);
        loading.set(false);
      });
      if (online && submitted === query() && active()) void load();
    });
  });
  effect(() => {
    if (!hitsShown().length || !query()) return;
    const value = query(),
      timer = setTimeout(() => rememberSearch(value), 2000);
    return () => clearTimeout(timer);
  });
  const opening = action();
  const edit = (value: string) => search.update((state) => ({ ...state, query: value }));
  const recall = (value: string) => {
    batch(() => {
      edit(value);
      typed.set(value);
      selected.set(-1);
    });
  };
  const clear = () => {
    edit("");
    input?.focus();
  };
  function open(hit: Hit, keyboard = false) {
    const key = identity();
    rememberSearch(query());
    if (hit.kind === "date") return openSearchResult({ day: hit.date });
    if (hit.kind === "disclosure") {
      const index = hitsShown().findIndex((row) => row.key === hit.key);
      const next = new Set(expansion().matches);
      if (hit.expanded) next.delete(hit.key);
      else next.add(hit.key);
      searchExpansion.set({ ...expansion(), matches: next });
      const focus = hit.expanded ? hitsShown().findIndex((row) => row.key === hit.key) : index - 1;
      selected.set(keyboard ? focus : -1);
      if (focus >= 0) requestAnimationFrame(() => list?.scrollToIndex({ index: focus, viewPosition: 0.5 }));
      return;
    }
    if (hit.kind === "item" && keyboard) return toggle(hit);
    if (hit.kind === "item")
      return openSearchResult({
        day: hit.date,
        canonicalDay: hit.item.canonicalDate,
        segment: hit.item.id,
        segmentStart: hit.item.t_start,
      });
    if (hit.kind === "mark") {
      if (canQuote())
        push({ page: "record", id: hit.mark.record_id, mark: { id: hit.mark.id, generation: generation() } });
      return;
    }
    const record = hit.record;
    if (record.sync_copy) return push({ page: "record", id: record.id });
    const passage = {
      version: record.passage?.revision_id ?? record.version_id ?? record.id,
      text: query(),
      kind: "query" as const,
      line: record.passage?.line_index,
    };
    void opening.run(
      () => recordTimelineFocus(record.id, api, record),
      (target) => {
        if (identity() === key)
          openSearchResult({
            ...target,
            search: { version: passage.version, project: filter().project, query: query(), passage },
          });
      },
    );
  }
  function cite(item: AskEvidence) {
    if (!canQuote() || !current().length) return;
    if (marked()) {
      if (item.mark_id)
        push({ page: "record", id: item.record_id, mark: { id: item.mark_id, generation: generation() } });
      return;
    }
    const key = identity();
    void opening.run(
      async () => {
        const record = await api.record(item.record_id);
        const latest = record?.corrections?.at(-1) ?? record,
          version = [record, ...(record?.corrections ?? [])].find((r) => r?.id === item.version_id);
        if (
          !record ||
          record.id !== item.record_id ||
          !version ||
          [record, latest, version].some((r) => r?.sensitivity === "private")
        )
          throw new RequestError(404);
        return recordTimelineFocus(item.record_id, api, record);
      },
      (target) => {
        if (key === identity() && current().length)
          openSearchResult({
            ...target,
            search: {
              version: item.version_id,
              query: "",
              passage: { version: item.version_id, text: item.quote ?? "", kind: "citation" },
            },
          });
      },
    );
  }
  async function ask(text: string, earlier: AskTurn[] = []) {
    const prompt = text.trim();
    if (!prompt || !askingAllowed()) return;
    const key = identity(),
      controller = (question = new AbortController()),
      turn: AskTurn = { question: prompt };
    asking.set(true);
    answers.set({ key, turns: [...earlier, turn] });
    try {
      turn.reply = await askHistory(earlier, prompt, lang(), scope(), controller.signal);
    } catch (error) {
      turn.failure = error;
    } finally {
      if (question === controller && !controller.signal.aborted && key === identity()) {
        question = undefined;
        batch(() => {
          answers.set({ key, turns: [...earlier, { ...turn }] });
          asking.set(false);
        });
      }
    }
  }
  function enter() {
    if (composing()) return;
    const picked = hitsShown()[selected()];
    if (picked) open(picked, true);
    else if (!active() && recentSearches()[selected()]) {
      recall(recentSearches()[selected()]);
    } else if (typed() !== query()) typed.set(query());
    else if (armed()) void ask(query());
  }
  function move(step: number) {
    if (!active()) {
      selected.update((i) => Math.max(-1, Math.min(i + step, recentSearches().length - 1)));
      return;
    }
    const rows = hitsShown();
    let next = selected() + step;
    while (rows[next]?.kind === "date") next += step;
    if (next < 0) selected.set(-1);
    if (!rows[next]) return;
    selected.set(next);
    announce(matchLabel(rows[next]));
    list?.scrollToIndex({ index: next, viewPosition: 0.5 });
  }
  const editing = signal(false);
  effect(() => {
    if (!editing() || overlays().length) return;
    return keymap.bind(
      {
        down: () => move(1),
        up: () => move(-1),
        escape: () => {
          if (selected() >= 0) selected.set(-1);
          else clear();
        },
        "mod+enter": () => {
          if (!current().length) void ask(query());
        },
      },
      { when: "always", forFocus: true },
    );
  });
  const reload = () => void load();
  function top() {
    return (
      <Stack gap={12}>
        {current().length ? (
          <AskAnswer
            turns={current()}
            asking={asking()}
            open={cite}
            ask={(text, turns) => void ask(text, turns)}
            scoped={!!Object.keys(filter()).length || marked()}
            cancel={cancel}
            clear={() => answers.set(undefined)}
          />
        ) : null}
        {!active() && recentSearches().length ? (
          <Row wrap>
            <Each of={recentSearches()}>
              {(value, i) => (
                <Button
                  label={value()}
                  kind={selected() === i() ? "primary" : "quiet"}
                  icon="clock-counter-clockwise"
                  onPress={() => recall(value())}
                />
              )}
            </Each>
            <Button label={l.clearHistory} tip={l.clearRecent} kind="link" onPress={() => recentSearches.set([])} />
          </Row>
        ) : null}
        <Failure error={problem()} fallback={marked() ? l.marksUnavailable : undefined} retry={reload} />
        <Failure error={opening.error()} />
        {active() && !ready() ? (
          <Hint danger>{marked() ? l.marksUnavailable : t("后台暂不可用", "Background service unavailable")}</Hint>
        ) : null}
        {result()?.offline ? (
          <Row>
            <Hint>{hitsShown().length ? l.localScope : l.offlineEmpty}</Hint>
            <Button
              label={l.searchAgain}
              onPress={() => {
                place.preferLive = true;
                place.depth = 1;
                reload();
              }}
            />
          </Row>
        ) : null}
        {result()?.missing.length ? (
          <Row>
            <Hint>{result()?.missing.includes("timeline") ? l.timelineMissing : l.recordsMissing}</Hint>
            <Button id="retry-part" label={l.retry} disabled={loading()} onPress={() => void load(true)} />
          </Row>
        ) : null}
        {active() && ready() && !problem() && !hitsShown().length && !result()?.offline && !result()?.missing.length ? (
          loading() || typed() !== query() ? (
            <Loading />
          ) : !current().length ? (
            <Hint>{marked() ? l.marksEmpty : l.empty}</Hint>
          ) : null
        ) : null}
      </Stack>
    );
  }
  // AppKit keeps the question adjacent to the field. On Windows the
  // filters keep their position as the question appears and disappears.
  const filters = () => (
    <Filters
      projects={p.projects}
      hasMarks={canQuote() && (probing.value() ?? knownQuoteMarks(generation()))}
      findings={result()?.records.map((r) => r.source) ?? []}
    />
  );
  return (
    <View
      testID="search"
      style={{ flex: 1, paddingHorizontal: pageInset() - rowEdge, paddingTop: pageTop(), alignItems: "center" }}
    >
      <View style={{ width: "100%", maxWidth: columnWidth + 2 * rowEdge, flex: 1, gap: 12 }}>
        <View style={{ paddingHorizontal: rowEdge, gap: 4 }}>
          <View
            testID="search-field"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              height: 42,
              paddingLeft: 12,
              paddingRight: 6,
              borderRadius: 9,
              backgroundColor: c().sidebar,
              borderWidth: 1,
              borderColor: c().line,
            }}
            focusWithinStyle={{
              borderColor: c().border,
              boxShadow: "0 0 0 1px " + c().wash,
            }}
          >
            <Icon name="magnifying-glass" color={c().muted} size={16} />
            <View style={{ flex: 1 }}>
              <Field
                embedded
                id="search-query"
                limit={4096}
                keepFocus
                editing={editing.set}
                composition={composing.set}
                focus={(ref) => (input = ref)}
                autofocus
                value={search().query}
                change={edit}
                label={l.field}
                submit={enter}
              />
            </View>
            {search().query ? (
              <Tool compact size={14} icon="x" label={l.clear} id="clear-search" onPress={clear} />
            ) : null}
          </View>
          <View style={{ gap: 8 }}>
            {!onMac() ? filters() : null}
            {query() && !current().length ? (
              <View
                testID="ask"
                role="button"
                focusable={askingAllowed()}
                accessibilityLabel={l.askPrefix + query()}
                accessibilityState={{ disabled: !askingAllowed() }}
                tooltip={<Tip label={filter().project ? l.scopeProject : l.askHint} />}
                onPress={() => void ask(query())}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 12,
                  minHeight: 34,
                  borderRadius: 8,
                  backgroundColor: armed() ? c().focus : "transparent",
                  opacity: askingAllowed() ? 1 : 0.52,
                }}
                hoverStyle={{ backgroundColor: c().wash }}
                focusVisibleStyle={{ outlineWidth: 2, outlineColor: c().accent }}
              >
                <Icon name="sparkle" size={16} color={armed() ? c().accent : c().muted} />
                <Label size={15} flex={1} lines={1}>
                  <Text style={{ color: c().muted }}>{l.askPrefix}</Text>
                  {query()}
                </Label>
                {askingAllowed() ? (
                  <Label tone="muted" size={12}>
                    {armed() ? "↵" : onMac() ? "⌘↩" : "Ctrl+Enter"}
                  </Label>
                ) : null}
              </View>
            ) : null}
            {onMac() ? filters() : null}
          </View>
        </View>
        <List
          testID="search-results"
          each={hitsShown()}
          keyExtractor={(hit) => hit.key}
          ref={(ref) => (list = ref)}
          estimatedItemSize={86}
          style={{ flex: 1 }}
          onScroll={(e) => {
            if (loaded && !loading()) place.offset = e.offset.y;
          }}
          header={() => <View style={{ paddingHorizontal: rowEdge }}>{top()}</View>}
          footer={() => (
            <View style={{ paddingHorizontal: rowEdge, paddingBottom: pageEnd(), paddingTop: 12, gap: 10 }}>
              <Failure error={moreProblem()} fallback={l.moreMissing} retry={() => void load(true)} />
              {available() && !result()?.missing.length ? (
                <Button id="search-more" disabled={loading()} label={l.more} onPress={() => void load(true)} />
              ) : null}
            </View>
          )}
        >
          {(row, i) => (
            <SearchRow
              hit={row()}
              multipleProjects={multipleProjects}
              selected={i() === selected()}
              open={() => open(row())}
              expanded={expanded() === row().key}
              toggle={() => toggle(row())}
            />
          )}
        </List>
      </View>
    </View>
  );
}
