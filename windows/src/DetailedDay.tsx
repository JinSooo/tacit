import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CaretDownIcon, CaretRightIcon, ClockIcon, FolderIcon, FunnelSimpleIcon, XIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { durationText } from "./ActivityRecords";
import type { DayChapter, HistoryGroups, HistorySegment, RecordSearchFocus, RecordSummary } from "./backendTypes";
import { availableLanes, DayLanes, matchesLane, overlaps, recordRange, type Lane, type TimeRange } from "./DayLanes";
import { localDayBounds } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { recordDisplayTitle, recordSourceApp, SourceIcon, sourceLabel, sourcePresentation } from "./SourceIcons";
import { useResource } from "./useResource";
import { RecordInspector } from "./RecordInspector";
import { unionRanges } from "./timeRanges";
import { words } from "./words";
import { isWeChatSource } from "../../packages/record/desktop-sources";

interface Block {
  id: string;
  title: string;
  start: number;
  subtitle?: string;
  summary?: string | null;
  thread?: HistorySegment["thread"];
  records: RecordSummary[];
  app: HistorySegment["apps"][number];
  apps: (Block["app"] & { duration: number })[];
}

type Selection = { kind: "segment"; id: string } | { kind: "record"; id: string; search?: RecordSearchFocus };

function recordTitle(record: RecordSummary, lang: Lang, appShown = false) {
  const raw = recordDisplayTitle(record, lang);
  const [head, ...parts] = raw.split(" · ").map(part => part.trim());
  if (!parts.length) return raw || sourceLabel(recordSourceApp(record), lang);
  const separator = lang === "zh" ? "，" : ", ";
  const colon = lang === "zh" ? "：" : ": ";
  if (["mac.screen", "windows.screen", "mac.app"].includes(record.source)) {
    const window = parts.filter(part => part && ![head, "无标题", "（无标题）"].includes(part)).join(separator);
    return window ? (appShown ? window : head + colon + window) : head;
  }
  if (isWeChatSource(record.source) && parts.length >= 2) {
    return parts[0] + colon + parts.slice(1).join(separator);
  }
  if (record.source.endsWith(".audio")) return sourceLabel(record, lang);
  return head + colon + parts.join(separator);
}

function blockApps(records: RecordSummary[], declared: HistorySegment["apps"] | undefined, lang: Lang): Block["apps"] {
  const sources = new Map<string, { app: Block["app"]; records: RecordSummary[] }>();
  for (const record of records) {
    const app = recordSourceApp(record);
    const key = sourcePresentation(app, lang).key;
    const entry = sources.get(key);
    if (entry) {
      entry.records.push(record);
      if (!entry.app.name && app.name) entry.app = app;
    } else {
      sources.set(key, { app, records: [record] });
    }
  }
  const usage = new Map([...sources].map(([key, entry]) => [key, {
    ...entry.app, records: entry.records.length, duration: unionDuration(entry.records, [-Infinity, Infinity]),
  }]));
  if (declared?.length) {
    return declared.map(app => ({ ...app, duration: usage.get(sourcePresentation(app, lang).key)?.duration ?? 0 }));
  }
  return [...usage.values()].sort((a, b) => b.duration - a.duration || b.records - a.records ||
    (a.app ?? a.source).localeCompare(b.app ?? b.source) || (a.name ?? "").localeCompare(b.name ?? ""));
}

function makeBlocks(records: RecordSummary[], groups: HistoryGroups, lang: Lang, filtered = false): Block[] {
  const index = new Map(records.map(record => [record.id, record]));
  const blocks: Block[] = [];
  function add(id: string, ids: string[], group?: HistorySegment, conversation?: string | null) {
    const members = ids.flatMap(id => {
      const record = index.get(id);
      if (!record) return [];
      index.delete(id);
      return [record];
    }).sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start));
    const first = members[0];
    if (!first) return;
    const apps = blockApps(members, filtered && members.length < ids.length ? undefined : group?.apps, lang);
    const icon = apps[0];
    const title = group?.thread?.title || conversation || sourceLabel(icon, lang);
    const windows = members.filter(record => !record.source.endsWith(".audio"))
      .map(record => record.context?.window || recordTitle(record, lang, true));
    const subtitle = [...new Set(windows.filter(window => window && ![title, "无标题", "（无标题）"].includes(window)))]
      .slice(0, 3).join(lang === "zh" ? "，" : ", ");
    blocks.push({ id, title, start: Date.parse(members.at(-1)!.t_start), subtitle,
      summary: group?.thread?.brief, thread: group?.thread, records: members, app: icon,
      apps });
  }
  for (const conversation of groups.conversations) {
    const first = conversation.record_ids[0];
    if (first) add("conversation:" + first, conversation.record_ids, undefined, conversation.title);
  }
  for (const group of groups.segments) {
    add(group.id, group.record_ids, group);
  }
  for (const record of index.values()) add(record.id, [record.id]);
  return blocks.sort((a, b) => b.start - a.start || b.id.localeCompare(a.id));
}

function unionDuration(records: RecordSummary[], domain: TimeRange) {
  return unionRanges(records.map(recordRange), domain).reduce((total, [start, end]) => total + end - start, 0);
}

export function DetailedDay({ day, lang, chapters, omitted, focusRecord, searchFocus, changed, header }: {
  day: string; lang: Lang; chapters?: DayChapter[]; omitted: string[];
  focusRecord?: string; searchFocus?: RecordSearchFocus; changed: () => void;
  header?: ReactNode;
}) {
  const t = words(lang);
  const [source, setSource] = useState<Lane>();
  const [device, setDevice] = useState<string>();
  const [brush, setBrush] = useState<TimeRange>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<Selection | undefined>(() => focusRecord ? { kind: "record", id: focusRecord, search: searchFocus } : undefined);
  const [reading, setReading] = useState(false);
  const [scrollTo, setScrollTo] = useState<string>();
  const target = useRef<HTMLButtonElement>(null);
  const consumedFocus = useRef<string>(undefined);
  const load = useCallback(async (signal: AbortSignal) => {
    const [records, groups] = await Promise.all([api.dayRecords(day, signal), api.historyGroups(day)]);
    return { records, groups };
  }, [day]);
  const { data, error } = useResource(day, load, 15_000);
  const [deleted, setDeleted] = useState<Set<string>>(() => new Set());
  // The day list holds records that start on this day. Two kinds of record can still belong here: the ones kept off the
  // timeline, and the record being opened from a search, which may have started before midnight.
  const wanted = useMemo(() => [...new Set([...omitted, ...(focusRecord ? [focusRecord] : [])])], [omitted, focusRecord]);
  const loadMissing = useCallback(() => {
    if (!data) return Promise.resolve([]);
    const ids = new Set(data.records.map(record => record.id));
    return Promise.all(wanted.filter(id => !ids.has(id)).map(api.record));
  }, [data, wanted]);
  const extras = useResource(day + wanted.join(","), loadMissing, 0, !!data && wanted.length > 0).data;
  const records = useMemo(() => {
    const [start, end] = localDayBounds(day);
    const items = [...(data?.records ?? []), ...(extras ?? []).flatMap(record => {
      if (!record) return [];
      const [first, last] = recordRange(record);
      return record.id === focusRecord || first < end && (first >= start || last > start) ? [record] : [];
    })];
    return [...new Map(items.filter(record => !deleted.has(record.id)).map(record => [record.id, record])).values()];
  }, [day, data, extras, deleted, focusRecord]);
  const blocks = useMemo(() => data ? makeBlocks(records, data.groups, lang) : [], [records, data, lang]);
  const omittedSet = new Set(omitted);
  const domain: TimeRange = localDayBounds(day);
  const devices = useMemo(() => [...new Set(records.flatMap(record => record.device ? [record.device] : []))].sort(), [records]);
  const visibleDevice = devices.length > 1 && device && devices.includes(device) ? device : undefined;
  const deviceRecords = useMemo(() => visibleDevice ? records.filter(record => visibleDevice === record.device) : records, [records, visibleDevice]);
  const lanes = availableLanes(deviceRecords);
  const filtered = !!(source || visibleDevice || brush);
  const visible = useMemo(() => {
    if (!filtered || !data) return blocks;
    const matching = deviceRecords.filter(record => matchesLane(record, source) && (!brush || overlaps(recordRange(record), brush)));
    return makeBlocks(matching, data.groups, lang, true);
  }, [filtered, data, blocks, deviceRecords, source, brush, lang]);
  const selected = selection?.kind === "record" ? selection.id : undefined;
  const selectedBlock = selection?.kind === "segment"
    ? visible.find(block => block.id === selection.id)
    : visible.find(block => block.records.some(record => record.id === selected));
  const showRecord = selection?.kind === "record" && (!filtered || !!selectedBlock);
  const earliest = useMemo(() => records.reduce((first, record) => Math.min(first, Date.parse(record.t_start)), Infinity), [records]);
  const duration = useMemo(() => unionDuration(records, localDayBounds(day)), [day, records]);

  function reveal(id: string) {
    setSource(undefined);
    setDevice(undefined);
    setBrush(undefined);
    setSelection({ kind: "record", id });
    const block = blocks.find(block => block.records.some(record => record.id === id));
    if (block) {
      setExpanded(previous => new Set([...previous, block.id]));
      setScrollTo(id);
    }
  }

  useEffect(() => {
    if (!focusRecord) {
      consumedFocus.current = undefined;
      return;
    }
    if (consumedFocus.current === focusRecord) return;
    const block = blocks.find(block => block.records.some(record => record.id === focusRecord));
    if (block) {
      consumedFocus.current = focusRecord;
      setSelection({ kind: "record", id: focusRecord, search: searchFocus });
      setReading(false);
      setExpanded(previous => new Set([...previous, block.id]));
      setScrollTo(focusRecord);
    }
  }, [focusRecord, searchFocus, blocks]);

  useEffect(() => {
    if (!scrollTo || !target.current) return;
    target.current.scrollIntoView({ block: "center" });
    target.current.focus({ preventScroll: true });
    setScrollTo(undefined);
  }, [scrollTo, visible.length]);

  function closeInspector() {
    setReading(false);
    setSelection(undefined);
  }

  function deletedRecord(id: string) {
    setDeleted(ids => new Set([...ids, id]));
    closeInspector();
    changed();
  }

  const hours = new Map<number, Block[]>();
  for (const block of visible) {
    const hour = Math.max(domain[0], domain[0] + Math.floor((block.start - domain[0]) / 3_600_000) * 3_600_000);
    const list = hours.get(hour) ?? [];
    list.push(block);
    hours.set(hour, list);
  }
  const time = (ms: number) => formatTime(new Date(ms).toISOString(), lang);
  const endOf = (block: Block) => block.records.reduce((end, record) => Math.max(end, recordRange(record)[1]), block.start);
  const timeRange = (start: number, end: number) => time(start) === time(end) ? time(start) : time(start) + "–" + time(end);
  const hasInspector = !!(showRecord || selectedBlock);
  const readingRecord = reading && showRecord;
  const separator = lang === "zh" ? "，" : ", ";

  return <div className={readingRecord ? "detailed-day reading-record" : hasInspector ? "detailed-day has-inspector" : "detailed-day"} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      if (readingRecord) setReading(false);
      else if (hasInspector) closeInspector();
      else setBrush(undefined);
    }
  }}>
    <div className="day-contents" hidden={readingRecord}>
      {records.length > 0 && <div className="history-controls">
        <p className="detail-stats muted mono-numbers">{[
          t.activityCount(blocks.length), t.activeTime(durationText(duration, lang)), t.firstStart(time(earliest)),
        ].join(separator)}</p>
        <details className="history-filter-menu" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key !== "Escape" || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }}>
          <summary className="history-filter-toggle" aria-label={t.filterHistory} title={t.filterHistory}
            data-active={!!(source || visibleDevice || brush)}>
            <FunnelSimpleIcon size={16} weight={source || visibleDevice || brush ? "fill" : "regular"} aria-hidden />
            <CaretDownIcon size={10} aria-hidden />
          </summary>
          <div className="history-filters">
            <label>{t.historySource}
              <select value={source ?? ""} onChange={event => setSource(lanes.find(lane => lane === event.target.value))}>
                <option value="">{t.allSources}</option>
                {lanes.map(lane => <option key={lane} value={lane}>{t.lanes[lane]}</option>)}
              </select>
            </label>
            {devices.length > 1 && <label>{t.device}<DeviceFilter lang={lang} devices={devices} value={visibleDevice} change={next => {
              setDevice(next);
              setSource(undefined);
            }} /></label>}
            <label>{t.timeRange}
              <select value={brush?.join(",") ?? ""} onChange={event => {
                const [start, end] = event.target.value.split(",").map(Number);
                setBrush(event.target.value ? [start, end] : undefined);
              }}>
                <option value="">{t.allHours}</option>
                {brush && (brush[1] !== Math.min(brush[0] + 3_600_000, domain[1]) ||
                  (brush[0] - domain[0]) % 3_600_000 !== 0) &&
                  <option value={brush.join(",")}>{timeRange(...brush)}</option>}
                {Array.from({ length: Math.ceil((domain[1] - domain[0]) / 3_600_000) }, (_, i) => domain[0] + i * 3_600_000).map(start =>
                  <option key={start} value={[start, Math.min(start + 3_600_000, domain[1])].join(",")}>{time(start)}</option>)}
              </select>
            </label>
          </div>
        </details>
      </div>}
      {header}
      {Boolean(error) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
      {!error && !data && <DelayedMessage text={t.readingRecords} />}
      {data && !records.length && <p className="timeline-message">{t.empty}</p>}
      {records.length > 0 && <>
        <div className="history-swimlanes">
          <DayLanes records={deviceRecords} chapters={chapters} day={day} domain={domain} lang={lang} source={source} setSource={setSource}
            brush={brush} setBrush={setBrush} selected={selected} reveal={reveal} />
          {(source || brush || visibleDevice) && <div className="history-filter-chips mono-numbers">
            {brush && <FilterChip label={timeRange(...brush)} lang={lang} clear={() => setBrush(undefined)}><ClockIcon size={12} aria-hidden /></FilterChip>}
            {source && <FilterChip label={t.lanes[source]} lang={lang} clear={() => setSource(undefined)}><FunnelSimpleIcon size={12} aria-hidden /></FilterChip>}
            {visibleDevice && <FilterChip label={visibleDevice} lang={lang} clear={() => setDevice(undefined)} />}
            <span className="muted" role="status">{t.recordCount(visible.reduce((count, block) => count + block.records.length, 0))}</span>
          </div>}
        </div>
        {!visible.length && <p className="timeline-message">{t.noMatchingRecords}</p>}
        {[...hours].map(([start, list]) => <section className="history-hour" key={start} style={{ "--history-height": `${32 + list.length * 80}px` } as CSSProperties}>
          <h2 className="mono-numbers"><span>{time(start)}</span></h2>
          {list.map(block => {
            const open = expanded.has(block.id);
            const duration = unionDuration(block.records, [block.start, endOf(block)]);
            return <div className="history-block" key={block.id}>
              <button className="record-row history-segment-row" aria-expanded={open}
                aria-current={selection?.kind === "segment" && selection.id === block.id ? "true" : undefined}
                onClick={() => {
                  setExpanded(previous => {
                    const next = new Set(previous);
                    if (next.has(block.id)) next.delete(block.id);
                    else next.add(block.id);
                    return next;
                  });
                  setSelection({ kind: "segment", id: block.id });
                }}>
                <span className="history-time mono-numbers">{timeRange(block.start, endOf(block))}</span>
                <span className="history-marker"><SourceIcon size={22} app={block.app} lang={lang} /></span>
                <span className="record-caption">
                  <span className="history-row-title">
                    <strong data-thread={!!block.thread}>{block.title}</strong>
                    {block.thread?.project_name && <span className="history-project muted" title={block.thread.project_name}>
                      <FolderIcon size={12} aria-hidden /><span>{block.thread.project_name}</span>
                    </span>}
                    {block.records.some(record => omittedSet.has(record.id)) && <span className="muted">{t.omitted}</span>}
                  </span>
                  {!block.thread && block.subtitle && <span className="muted history-subtitle" title={block.subtitle}>{block.subtitle}</span>}
                  {(block.thread || block.apps.length > 1) && <span className="history-apps muted">
                    {block.apps.slice(0, 4).map(app => {
                      const key = sourcePresentation(app, lang).key;
                      return <span key={app.source + ":" + key}>
                        <SourceIcon size={12} app={app} lang={lang} />{sourceLabel(app, lang)}
                        {app.duration >= 60_000 && <span className="mono-numbers">{durationText(app.duration, lang)}</span>}
                      </span>;
                    })}
                  </span>}
                </span>
                <span className="history-row-meta mono-numbers">
                  {duration >= 60_000 && <span>{durationText(duration, lang)}</span>}
                  <span>{t.recordCount(block.records.length)} <CaretRightIcon size={10} className="history-caret" aria-hidden /></span>
                </span>
              </button>
              {open && <ul className="history-members">{block.records.map(record => <li key={record.id}>
                <button className="record-row history-member-row" ref={scrollTo === record.id ? target : undefined}
                  aria-current={selected === record.id ? "true" : undefined} onClick={() => setSelection({ kind: "record", id: record.id })}>
                  <span className="history-time mono-numbers">{timeRange(...recordRange(record))}</span>
                  <span className="history-marker"><span className="nested-record-dot" aria-hidden /></span>
                  <span className="record-caption"><strong>{recordTitle(record, lang)}</strong>
                    {omittedSet.has(record.id) && <span className="muted">{t.omitted}</span>}
                  </span>
                </button>
              </li>)}</ul>}
            </div>;
          })}
        </section>)}
      </>}
    </div>
    {showRecord ? <RecordInspector key={selection.search?.version ? `search:${selected}:${selection.search.version}` : selected}
      id={selection.id} lang={lang} close={closeInspector} deleted={deletedRecord} search={selection.search}
      reading={reading} toggleReading={() => setReading(value => !value)} back={selectedBlock ? { title: selectedBlock.title, select: () => {
        setReading(false);
        setSelection({ kind: "segment", id: selectedBlock.id });
      } } : undefined} />
      : selectedBlock && <SegmentInspector block={selectedBlock} lang={lang} close={closeInspector}
        time={timeRange(selectedBlock.start, endOf(selectedBlock))}
        duration={unionDuration(selectedBlock.records, [selectedBlock.start, endOf(selectedBlock)])} />}
  </div>;
}

function SegmentInspector({ block, lang, close, time, duration }: {
  block: Block; lang: Lang; close: () => void; time: string; duration: number;
}) {
  const t = words(lang);
  return <aside className="history-inspector">
    <div className="inspector-heading">
      <h2>{block.title}</h2>
      <button className="icon-button" title={t.closeDetails} aria-label={t.closeDetails} onClick={close}><XIcon size={16} /></button>
    </div>
    <div className="inspector-meta muted mono-numbers">
      <SourceIcon app={block.app} lang={lang} size={30} />
      <span>{time}{duration >= 60_000 && <> · {t.activeTime(durationText(duration, lang))}</>}</span>
    </div>
    {(block.summary || block.subtitle) && <p className="segment-inspector-summary">{block.summary || block.subtitle}</p>}
    <h3>{t.app}</h3>
    <ul className="segment-inspector-apps">{block.apps.map((app, index) =>
      <li key={index}><SourceIcon app={app} lang={lang} size={16} />{sourceLabel(app, lang)}</li>)}</ul>
  </aside>;
}

function FilterChip({ label, lang, children, clear }: { label: string; lang: Lang; children?: ReactNode; clear: () => void }) {
  return <button type="button" className="history-filter-chip" aria-label={words(lang).clearHistoryFilter(label)} onClick={event => {
    event.currentTarget.closest(".day-contents")?.querySelector<HTMLElement>(".history-filter-toggle")?.focus();
    clear();
  }}>{children}{label}<XIcon size={10} aria-hidden /></button>;
}

export function DeviceFilter({ lang, devices, value, change }: {
  lang: Lang; devices: string[]; value?: string; change: (value?: string) => void;
}) {
  const t = words(lang);
  if (devices.length < 2) return null;
  return <select aria-label={t.device} value={value ?? ""} onChange={event => change(event.target.value || undefined)}>
    <option value="">{t.allDevices}</option>
    {devices.map(id => <option key={id}>{id}</option>)}
  </select>;
}
