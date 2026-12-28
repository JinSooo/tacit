import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ClockIcon, DevicesIcon, FunnelSimpleIcon, XIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { durationText, fetchRecords } from "./ActivityRecords";
import type { DayChapter, RecordSearchFocus } from "./backendTypes";
import { availableLanes, DayLanes, matchesLane, type Lane, type TimeRange } from "./DayLanes";
import { localDayBounds } from "./dates";
import { DayRows } from "./day/DayRows";
import { activeSeconds, audio, chatName, clock, conversationOwners, foldBlocks, foldRecords, isChat, makeBlocks, recordRange, timeRange,
  type Block, type Selection } from "./day/model";
import { SegmentInspector } from "./day/SegmentInspector";
import { dayWords } from "./day/words";
import { useDeviceNames } from "./deviceNames";
import type { Lang } from "./i18n";
import type { LocatedItem } from "./localTimeline";
import { RecordInspector } from "./record/RecordInspector";
import type { DecisionAnchor } from "./projects/decisionEvidence";
import { noteDiagnosticButton } from "./report/actions";
import { FilterMenu } from "./timeline/DayHeader";
import { listedText, matchesDevice } from "./timeline/rows";
import { timelineWords } from "./timeline/words";
import { EmptyPage, LoadFailed, Loading } from "./ui/States";
import { FrontPage, ToolbarItems } from "./ui/Toolbar";
import { useResource } from "./useResource";
import { useReadingPlace } from "./ReaderState";
import { requestErrorMessage, words } from "./words";

interface Props {
  day: string; lang: Lang; chapters?: DayChapter[]; omitted: string[];
  focusRecord?: string; searchFocus?: RecordSearchFocus; changed: () => void; revision?: number;
  header?: (stats?: ReactNode) => ReactNode;
  onFilterChange?: (filtered: boolean) => void;
  device?: string; setDevice: (device?: string) => void; namesAvailable?: boolean;
  reviewed?: LocatedItem[]; drafts?: LocatedItem[]; openTask?: (id: string) => void; openProject?: (id: string) => void;
  openTaskDetail?: (id: string, anchor: DecisionAnchor) => void;
}

const none: LocatedItem[] = [];
const scrollKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

// The container query places the inspector above the day when the two columns
// no longer fit. Read the actual grid placement, including after a sidebar resize.
function stackedInspector(page: Element | null) {
  const pane = page?.querySelector<HTMLElement>(".history-inspector");
  return pane && getComputedStyle(pane).gridRowStart === "1" ? pane : undefined;
}

/** Hours off screen keep an estimated height until drawn, so a jump can land short once they are. As on the Mac,
 *  re-center once if the row ends up clipped or within 8 px of the bottom, unless the reader scrolled, picked
 *  another row, closed it or left. Returns the function that stops watching. */
function recenterIfClipped(row: HTMLElement): (() => void) | undefined {
  if (typeof IntersectionObserver !== "function") return;
  const root = row.closest<HTMLElement>(".reader-layer");
  // A press on the scroll bar or with the middle button counts once it moves the list; a click on the page does not.
  let pressed = false;
  const scrolled = (event: Event) => {
    if (event.type === "pointerdown") { pressed = event.target === root || (event as MouseEvent).button === 1; return; }
    if (event.type === "pointerup") { pressed = false; return; }
    if (event.type === "scroll" && !pressed) return;
    if (event instanceof KeyboardEvent && !scrollKeys.has(event.key)) return;
    stop();
  };
  const input = ["wheel", "touchmove", "keydown", "pointerdown", "pointerup", "scroll"] as const;
  const stop = () => {
    observer.disconnect();
    for (const type of input) window.removeEventListener(type, scrolled, true);
  };
  const observer = new IntersectionObserver(([entry]) => {
    if (!row.isConnected || !row.hasAttribute("aria-current")) return stop();
    if (!entry || entry.intersectionRatio >= 1) return;
    stop();
    row.scrollIntoView({ block: "center" });
  }, { root, rootMargin: "0px 0px -8px 0px", threshold: 1 });
  for (const type of input) window.addEventListener(type, scrolled, { capture: true, passive: true });
  observer.observe(row);
  return stop;
}

export function DetailedDay({ onFilterChange, day, lang, chapters, omitted, focusRecord, searchFocus, changed, header, revision = 0,
  device, setDevice, namesAvailable = false, reviewed = none, drafts = none, openTask, openTaskDetail, openProject }: Props) {
  const t = words(lang), timeline = timelineWords(lang), copy = dayWords(lang);
  const front = useContext(FrontPage);
  const page = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement>(null);
  const pendingScroll = useRef<"inspector" | HTMLElement | null>(null);
  const consumedFocus = useRef<string>(undefined);
  const stopRecenter = useRef<() => void>(undefined);
  const focusKey = focusRecord ? JSON.stringify([focusRecord, searchFocus?.version, searchFocus?.query]) : undefined;
  const [seenFocus, setSeenFocus] = useState(focusKey);
  // As on the Mac, a page hidden while the screen was locked comes back with its filters, open rows and selection.
  const [source, setSource] = useReadingPlace<Lane | undefined>("detailed:source", undefined);
  const [brush, setBrush] = useReadingPlace<TimeRange | undefined>("detailed:brush", undefined);
  const [expanded, setExpanded] = useReadingPlace<Set<string>>("detailed:expanded", () => new Set());
  const [selection, setSelection] = useReadingPlace<Selection | undefined>("detailed:selection",
    () => focusRecord ? { kind: "record", id: focusRecord, search: searchFocus } : undefined);
  const [reading, setReading] = useReadingPlace("detailed:reading", false);
  const [scrollTo, setScrollTo] = useState<string>();
  const [deleted, setDeleted] = useState<Set<string>>(() => new Set());
  const [retry, setRetry] = useState(0);
  if (focusKey !== seenFocus) {
    setSeenFocus(focusKey);
    if (focusRecord) {
      setSelection({ kind: "record", id: focusRecord, search: searchFocus });
      setBrush(undefined);
      setSource(undefined);
      setReading(false);
    }
  }
  const wanted = [...new Set([...omitted, ...(focusRecord ? [focusRecord] : [])])].sort().join(",");
  const domain = useMemo(() => localDayBounds(day), [day]);
  const load = useCallback(async (signal: AbortSignal) => {
    const [records, groups] = await Promise.all([api.dayRecords(day, signal), api.historyGroups(day)]);
    const known = new Set(records.map(record => record.id));
    const extras = await fetchRecords(wanted.split(",").filter(id => id && !known.has(id)).join(","), signal);
    return { records: [...records, ...extras.filter(record => {
      const [start, end] = recordRange(record);
      return record.id === focusRecord || start < domain[1] && (start >= domain[0] || end > domain[0]);
    })], groups };
  }, [day, domain, wanted, focusRecord]);
  const { data, error } = useResource(day, load, 15_000, true, revision + retry);
  const records = useMemo(() => error ? [] : (data?.records ?? []).filter(record => !deleted.has(record.id)), [data, error, deleted]);
  const ids = useMemo(() => [...new Set(records.flatMap(record => record.device ? [record.device] : []))], [records]);
  const { devices, name: deviceName } = useDeviceNames(ids, lang, namesAvailable);
  const visibleDevice = device && devices.includes(device) ? device : undefined;
  const deviceRecords = useMemo(() => records.filter(record => matchesDevice(record.device, visibleDevice)), [records, visibleDevice]);
  const lanes = useMemo(() => availableLanes(records), [records]);
  const filtered = !!(source || visibleDevice || brush);
  useEffect(() => { onFilterChange?.(filtered); }, [filtered, onFilterChange]);
  const visible = useMemo(() => deviceRecords.filter(record => matchesLane(record, source) &&
    (!brush || recordRange(record)[0] <= brush[1] && recordRange(record)[1] >= brush[0])), [deviceRecords, source, brush]);
  const blocks = useMemo(() => data ? makeBlocks(records, data.groups, lang) : [], [data, records, lang]);
  const filteredBlocks = useMemo(() => filtered && data ? makeBlocks(records, data.groups, lang, new Set(visible.map(record => record.id)))
    : blocks, [filtered, data, records, visible, lang, blocks]);
  const items = useMemo(() => foldBlocks(filteredBlocks), [filteredBlocks]);
  const owners = useMemo(() => conversationOwners(data?.groups.conversations ?? []), [data]);
  const titles = useMemo(() => new Map([...conversationOwners(data?.groups.conversations.filter(item => item.title != null) ?? [])]
    .map(([id, { conversation }]) => [id, conversation.title!])), [data]);
  const runs = useMemo(() => new Map(filteredBlocks.filter(block => expanded.has(block.id) && !isChat(block))
    .map(block => [block.id, foldRecords(block.records, owners)])), [filteredBlocks, expanded, owners]);

  const selected = selection?.kind === "record" ? selection.id : undefined;
  const selectedBlock = selection?.kind === "segment" ? filteredBlocks.find(block => block.id === selection.id)
    : filteredBlocks.find(block => block.records.some(record => record.id === selected));
  const showRecord = selection?.kind === "record" && !error;
  const hasInspector = !!(showRecord || selectedBlock);
  const readingRecord = reading && showRecord;
  const omittedSet = useMemo(() => new Set(omitted), [omitted]);

  const revealRow = useCallback((id: string) => {
    const item = items.find(item => item.blocks.some(block => block.records.some(record => record.id === id)));
    const block = item?.blocks.find(block => block.records.some(record => record.id === id));
    if (!item || !block) return;
    setExpanded(previous => new Set([...previous, ...(item.folded ? [item.id] : []), ...(block.records.length > 1 ? [block.id] : [])]));
    setScrollTo(id);
  }, [items]);

  useEffect(() => {
    if (!focusRecord) {
      consumedFocus.current = undefined;
      return;
    }
    if (consumedFocus.current === focusKey || !data || !records.some(record => record.id === focusRecord)) return;
    consumedFocus.current = focusKey;
    if (!filtered && selection?.kind === "record" && selection.id === focusRecord && selection.search === searchFocus) revealRow(focusRecord);
  }, [data, filtered, focusKey, focusRecord, records, revealRow, searchFocus, selection]);

  const previousFilters = useRef({ source, brush, device: visibleDevice });
  useEffect(() => {
    const previous = previousFilters.current;
    previousFilters.current = { source, brush, device: visibleDevice };
    if (!data || error || previous.source === source && previous.brush === brush && previous.device === visibleDevice) return;
    setScrollTo(undefined);
    if (selection && !selectedBlock) {
      setSelection(undefined);
      setReading(false);
    }
  }, [data, error, source, brush, visibleDevice, selection, selectedBlock]);

  function choose(next: Selection, rememberOrigin = true) {
    const active = document.activeElement;
    if (rememberOrigin && active instanceof HTMLElement && (!hasInspector || active.closest(".day-contents"))) origin.current = active;
    pendingScroll.current = "inspector";
    setReading(false);
    setSelection(next);
  }

  useLayoutEffect(() => {
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (target === "inspector") {
      const pane = stackedInspector(page.current);
      if (!pane) return;
      // Keep Tab in the newly revealed details without adding a tab stop.
      pane.tabIndex = -1;
      pane.focus({ preventScroll: true });
      pane.scrollIntoView({ block: "start" });
    } else if (target?.isConnected) target.scrollIntoView({ block: "center" });
  }, [selection]);

  function closeInspector() {
    stopRecenter.current?.();
    setReading(false);
    setSelection(undefined);
    setScrollTo(undefined);
    const row = origin.current?.isConnected ? origin.current
      : page.current?.querySelector<HTMLButtonElement>("[data-day-row][aria-current], [data-day-record][aria-current]");
    row?.focus({ preventScroll: true });
    if (row && stackedInspector(page.current)) pendingScroll.current = row;
    origin.current = null;
  }

  function reveal(id: string) {
    choose({ kind: "record", id });
    revealRow(id);
  }

  function locateRow(ids: Iterable<string>) {
    if (!scrollTo || !Array.from(ids).includes(scrollTo)) return;
    return (row: HTMLButtonElement | null) => {
      if (!row) return;
      setScrollTo(undefined);
      stopRecenter.current?.();
      if (stackedInspector(row.closest(".detailed-day"))) {
        // Keep the search hit in view. Its row is now below the whole transcript.
        origin.current = row;
        return;
      }
      row.scrollIntoView({ block: "center" });
      row.focus({ preventScroll: true });
      stopRecenter.current = recenterIfClipped(row);
    };
  }
  useEffect(() => () => stopRecenter.current?.(), []);

  useEffect(() => {
    if (!front) return;
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || document.querySelector("dialog[open], .menu, .day-calendar")) return;
      if (event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && event.code === "KeyI" && hasInspector) {
        event.preventDefault();
        closeInspector();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const active = document.activeElement;
      const inList = active?.matches("[data-day-row], [data-day-record]") && page.current?.contains(active);
      const noFocus = active === document.body;
      const atPage = noFocus || page.current?.contains(active);
      if (!atPage || active?.matches("input, textarea, select, [contenteditable]")) return;
      if (event.key === "Escape") {
        if (readingRecord) setReading(false);
        else if (hasInspector) closeInspector();
        else if (inList) (active as HTMLElement).blur();
        else if (brush) setBrush(undefined);
        else return;
        event.preventDefault();
        return;
      }
      if (readingRecord || (!inList && !noFocus)) return;
      if (inList && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        (active as HTMLElement).click();
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const rows = [...page.current!.querySelectorAll<HTMLButtonElement>("[data-day-row], [data-day-record]")];
      if (!rows.length) return;
      const at = rows.indexOf(active as HTMLButtonElement);
      const next = rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
      event.preventDefault();
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: "nearest" });
      if (!hasInspector || next === active) return;
      if (next.dataset.dayRecord) choose({ kind: "record", id: next.dataset.dayRecord }, false);
      else if (next.dataset.daySegment) choose({ kind: "segment", id: next.dataset.daySegment }, false);
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });

  const stats = useMemo(() => {
    if (!records.length) return;
    const count = copy.activityCount(blocks.length);
    const earliest = records.reduce((first, record) => Math.min(first, recordRange(record)[0]), Infinity);
    return [filtered ? copy.fullDay(count) : count, copy.activeTime(durationText(activeSeconds(records) * 1000, lang)), copy.startTime(clock(earliest, lang))];
  }, [blocks, records, filtered, lang]);

  function note(block: Block) {
    if (!block.records.some(record => audio(record) || chatName(record) !== undefined)) return;
    const ids = new Set(block.records.map(record => record.id));
    for (const items of [reviewed, drafts]) {
      for (const item of items) {
        if (!item.record_ids?.length || !item.record_ids.every(id => ids.has(id))) continue;
        const { description, title } = listedText(item, items === drafts, lang);
        const text = [description, title].find(text => text && text !== block.title);
        if (text) return text;
      }
    }
  }

  return <div ref={page} className={readingRecord ? "detailed-day reading-record" : hasInspector ? "detailed-day has-inspector" : "detailed-day"}>
    <div className="day-contents" hidden={readingRecord}>
      {header?.(stats && <p className="detail-stats day-stats muted mono-numbers" title={copy.activeTimeHelp}>{stats.join(lang === "zh" ? "，" : ", ")}</p>)}
      <ToolbarItems place="leading">
        <FilterMenu icon={FunnelSimpleIcon} title={timeline.source} all={timeline.allSources} options={lanes} value={source} change={setSource}
          name={lane => lane === "browser" ? copy.browsing : t.lanes[lane]} lang={lang} />
        <FilterMenu icon={DevicesIcon} title={timeline.device} all={timeline.allDevices} options={devices} value={visibleDevice} change={setDevice}
          name={deviceName} lang={lang} />
      </ToolbarItems>
      {error ? <LoadFailed lang={lang} report="timeline_load">{requestErrorMessage(error, lang)}
        <button type="button" className="quiet" onClick={() => {
          noteDiagnosticButton("retry");
          setRetry(value => value + 1);
          changed();
        }}>{t.retry}</button>
      </LoadFailed>
        : !data ? <Loading page lang={lang} label={t.readingRecords} />
        : !records.length ? <EmptyPage>{copy.empty}</EmptyPage> : <>
          <div className="history-swimlanes day-swimlanes">
            <DayLanes records={deviceRecords} chapters={chapters} day={day} domain={domain} lang={lang} source={source} setSource={setSource}
              brush={brush} setBrush={setBrush} selected={selected} reveal={reveal} conversationTitles={titles} />
            {filtered && <div className="history-filter-chips day-filter-chips mono-numbers">
              {brush && <button type="button" className="history-filter-chip" aria-label={t.clearHistoryFilter(timeRange(...brush, lang))}
                onClick={() => setBrush(undefined)}><ClockIcon size={12} aria-hidden />{timeRange(...brush, lang)}<XIcon size={10} aria-hidden /></button>}
              <span className="muted" role="status">{copy.filtered(visible.length)}</span>
              {source && visibleDevice && <button type="button" className="link" title={copy.clearBothHelp}
                onClick={() => { setSource(undefined); setDevice(undefined); }}>{copy.clearBoth}</button>}
            </div>}
          </div>
          {!items.length ? <EmptyPage>{copy.noMatches}</EmptyPage> : <DayRows items={items} state={{
            lang, omitted: omittedSet, expanded, selection, locate: scrollTo, revision: revision + retry, runs, note,
            select: choose, locateRow, keepVisible: setScrollTo, toggle: id => setExpanded(previous => {
              const next = new Set(previous);
              if (!next.delete(id)) next.add(id);
              return next;
            }),
          }} />}
        </>}
    </div>
    {showRecord ? <RecordInspector key={selection.search?.version ? `search:${selected}:${selection.search.version}` : selected}
      id={selection.id} lang={lang} close={closeInspector} deleted={id => {
        setDeleted(ids => new Set([...ids, id]));
        closeInspector();
        changed();
      }} search={selection.search} openTask={openTask} openTaskDetail={openTaskDetail}
      reading={reading} toggleReading={() => setReading(value => !value)}
      back={selectedBlock && selectedBlock.records.length > 1 ? { title: selectedBlock.title, select: () => choose({ kind: "segment", id: selectedBlock.id }) } : undefined} />
      : selectedBlock && <SegmentInspector block={selectedBlock} reviewed={reviewed} lang={lang} close={closeInspector} openTask={openTask} openProject={openProject} />}
  </div>;
}
