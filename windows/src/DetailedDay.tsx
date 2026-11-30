import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon, CaretLeftIcon, CaretRightIcon, XIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { durationText, recordDuration, RecordText } from "./ActivityRecords";
import type { DayChapter, HistoryGroups, RecordSummary } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { ConversationBlocks, isConversation } from "./ConversationDetail";
import { DayLanes, matchesLane, overlaps, recordRange, type TimeRange } from "./DayLanes";
import { localDay, shiftDay } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { SourceIcon, sourceLabel } from "./SourceIcons";
import { useResource } from "./useResource";
import { words } from "./words";

interface Block {
  id: string;
  title: string;
  start: number;
  subtitle?: string;
  records: RecordSummary[];
  app: { source: string; app?: string | null };
  apps: Block["app"][];
}

type Selection = { kind: "segment" | "record"; id: string };

function makeBlocks(records: RecordSummary[], groups: HistoryGroups, lang: Lang): Block[] {
  const index = new Map(records.map(record => [record.id, record]));
  const blocks: Block[] = [];
  function add(id: string, ids: string[], title?: string | null, subtitle?: string | null, apps?: Block["apps"]) {
    const members = ids.flatMap(id => {
      const record = index.get(id);
      if (!record) return [];
      index.delete(id);
      return [record];
    }).sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start));
    const first = members[0];
    if (!first) return;
    const icon = apps?.[0] ?? { source: first.source, app: first.context?.app };
    const label = title || sourceLabel(icon, lang);
    const caption = subtitle || [...new Set(members.map(record => record.context?.window || record.title)
      .filter(title => title && title !== label))].slice(0, 3).join(lang === "zh" ? "，" : ", ");
    blocks.push({ id, title: label, start: Date.parse(members.at(-1)!.t_start), subtitle: caption, records: members, app: icon, apps: apps?.length ? apps : [icon] });
  }
  for (const conversation of groups.conversations) {
    const first = conversation.record_ids[0];
    if (first) add("conversation:" + first, conversation.record_ids, conversation.title);
  }
  for (const group of groups.segments) {
    add(group.id, group.record_ids, group.thread?.title || group.apps[0]?.name, group.thread?.brief, group.apps);
  }
  for (const record of index.values()) add(record.id, [record.id], record.title);
  return blocks.sort((a, b) => b.start - a.start || b.id.localeCompare(a.id));
}

function unionDuration(records: RecordSummary[], [from, to]: TimeRange) {
  const intervals = records.map(recordRange).sort((a, b) => a[0] - b[0]);
  let end = from;
  let total = 0;
  for (const [start, stop] of intervals) {
    const next = Math.min(to, stop);
    if (next > end) {
      total += Math.max(0, next - Math.max(start, end));
      end = next;
    }
  }
  return total;
}

export function DetailedDay({ day, lang, chapters, omitted, focusRecord, changed, header }: {
  day: string; lang: Lang; chapters?: DayChapter[]; omitted: string[];
  focusRecord?: string; changed: () => void;
  header?: ReactNode;
}) {
  const t = words(lang);
  const [source, setSource] = useState<string>();
  const [device, setDevice] = useState<string>();
  const [brush, setBrush] = useState<TimeRange>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<Selection | undefined>(() => focusRecord ? { kind: "record", id: focusRecord } : undefined);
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
  const blocks = useMemo(() => {
    if (!data) return [];
    return makeBlocks([...data.records, ...(extras ?? []).filter(record => record !== null)]
      .filter(record => !deleted.has(record.id)), data.groups, lang);
  }, [data, extras, deleted, lang]);
  const selected = selection?.kind === "record" ? selection.id : undefined;
  const selectedBlock = selection?.kind === "segment"
    ? blocks.find(block => block.id === selection.id)
    : blocks.find(block => block.records.some(record => record.id === selected));
  const omittedSet = new Set(omitted);
  const records = useMemo(() => blocks.flatMap(block => block.records), [blocks]);
  const domain: TimeRange = [localDay(day).getTime(), localDay(shiftDay(day, 1)).getTime()];
  const devices = [...new Set(records.flatMap(record => record.device ? [record.device] : []))].sort();
  const visibleDevice = devices.length > 1 && device && devices.includes(device) ? device : undefined;
  const deviceRecords = records.filter(record => !visibleDevice || visibleDevice === record.device);
  const visible = blocks.flatMap(block => {
    const filtered = block.records.filter(record => (!visibleDevice || visibleDevice === record.device) &&
      matchesLane(record, source) && (!brush || overlaps(recordRange(record), brush)));
    return filtered.length ? [{ ...block, start: Date.parse(filtered.at(-1)!.t_start), records: filtered }] : [];
  }).sort((a, b) => b.start - a.start || b.id.localeCompare(a.id));
  const earliest = useMemo(() => records.reduce((first, record) => Math.min(first, Date.parse(record.t_start)), Infinity), [records]);
  const duration = useMemo(() => unionDuration(records, [localDay(day).getTime(), localDay(shiftDay(day, 1)).getTime()]), [day, records]);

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
      setSelection({ kind: "record", id: focusRecord });
      setReading(false);
      setExpanded(previous => new Set([...previous, block.id]));
      setScrollTo(focusRecord);
    }
  }, [focusRecord, blocks]);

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
  const hasInspector = !!(selected || selectedBlock);

  return <div className={reading ? "detailed-day reading-record" : hasInspector ? "detailed-day has-inspector" : "detailed-day"} onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      if (reading) setReading(false);
      else if (hasInspector) closeInspector();
      else setBrush(undefined);
    }
  }}>
    <div className="day-contents" hidden={reading}>
      {records.length > 0 && <div className="detail-stats muted mono-numbers">
        <span>{t.activityCount(blocks.length)}</span>
        <span>{t.activeTime(durationText(duration, lang))}</span>
        <span>{t.firstStart(time(earliest))}</span>
      </div>}
      {header}
      {Boolean(error) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
      {!error && !data && <DelayedMessage text={t.readingRecords} />}
      {data && !records.length && <p className="timeline-message">{t.empty}</p>}
      {records.length > 0 && <>
        <div className="history-swimlanes">
          <DayLanes records={deviceRecords} chapters={chapters} day={day} domain={domain} lang={lang} source={source} setSource={setSource}
            brush={brush} setBrush={setBrush} selected={selected} reveal={reveal} />
          <div className="history-filters">
            <DeviceFilter lang={lang} devices={devices} value={visibleDevice} change={next => {
              setDevice(next);
              setSource(undefined);
            }} />
            {blocks.length > 1 || brush ? <select aria-label={t.timeRange} value={brush?.join(",") ?? ""} onChange={event => {
              const [start, end] = event.target.value.split(",").map(Number);
              setBrush(start && end ? [start, end] : undefined);
            }}>
              <option value="">{t.allHours}</option>
              {brush && (brush[1] - brush[0] !== 3_600_000 || !((brush[0] - domain[0]) % 3_600_000 === 0)) &&
                <option value={brush.join(",")}>{time(brush[0])}–{time(brush[1])}</option>}
              {Array.from({ length: Math.ceil((domain[1] - domain[0]) / 3_600_000) }, (_, i) => domain[0] + i * 3_600_000).map(start =>
                <option key={start} value={[start, start + 3_600_000].join(",")}>{time(start)}</option>)}
            </select> : null}
          </div>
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
                  <strong>{block.title}</strong>
                  {block.subtitle && <span className="muted history-subtitle">{block.subtitle}</span>}
                  {block.records.some(record => omittedSet.has(record.id)) && <span className="muted">{t.omitted}</span>}
                </span>
                <span className="history-row-meta mono-numbers">
                  {duration >= 60_000 && <span>{durationText(duration, lang)}</span>}
                  <span>{t.recordCount(block.records.length)} <CaretRightIcon size={10} className="history-caret" aria-hidden /></span>
                </span>
              </button>
              {open && <ul className="history-members">{block.records.map(record => <li key={record.id}>
                <button className="record-row history-member-row" ref={scrollTo === record.id ? target : undefined}
                  aria-current={selected === record.id ? "true" : undefined} onClick={() => setSelection({ kind: "record", id: record.id })}>
                  <span className="history-time mono-numbers">{formatTime(record.t_start, lang)}</span>
                  <span className="history-marker"><span className="nested-record-dot" aria-hidden /></span>
                  <span className="record-caption"><strong>{record.title || sourceLabel({ source: record.source }, lang)}</strong>
                    {omittedSet.has(record.id) && <span className="muted">{t.omitted}</span>}
                  </span>
                </button>
              </li>)}</ul>}
            </div>;
          })}
        </section>)}
      </>}
    </div>
    {selected ? <RecordInspector key={selected} id={selected} lang={lang} close={closeInspector} deleted={deletedRecord}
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
    {block.subtitle && <p className="segment-inspector-summary">{block.subtitle}</p>}
    <h3>{t.app}</h3>
    <ul className="segment-inspector-apps">{block.apps.map((app, index) =>
      <li key={index}><SourceIcon app={app} lang={lang} size={16} />{sourceLabel(app, lang)}</li>)}</ul>
  </aside>;
}

function RecordInspector({ id, lang, close, deleted, reading, toggleReading, back }: {
  id: string; lang: Lang; close: () => void; deleted: (id: string) => void;
  reading: boolean; toggleReading: () => void;
  back?: { title: string; select: () => void };
}) {
  const t = words(lang);
  const load = useCallback(() => api.record(id), [id]);
  const { data: record, error } = useResource(id, load);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.deleteRecord(id);
      deleted(id);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  const current = record?.corrections?.at(-1);
  const readingRecord = record && current ? { ...record, body: current.body } : record;
  const icon = { source: record?.source ?? "", app: record?.context?.app };
  const fields = [[t.app, record?.context?.app], [t.window, record?.context?.window], [t.address, record?.context?.url]]
    .filter(([, value]) => value);
  const date = record && new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { month: "short", day: "numeric" }).format(new Date(record.t_start));
  const time = record && formatTime(record.t_start, lang);
  const end = record && formatTime(record.t_end, lang);
  const duration = record ? recordDuration(record) : 0;
  const recordActions = <button className="text-button attention delete-activity" onClick={() => { setFailed(false); setConfirm(true); }}>{t.delete}</button>;
  return <aside className="history-inspector">
    {back && <button className="text-button inspector-back" onClick={back.select}><CaretLeftIcon size={12} aria-hidden />{back.title}</button>}
    <div className="inspector-heading">
      {record && <h2>{record.title || sourceLabel(icon, lang)}</h2>}
      <div className="inspector-controls">
        {record && <button className="icon-button" title={reading ? t.returnToDetails : t.readRecord}
          aria-label={reading ? t.returnToDetails : t.readRecord} onClick={toggleReading}>
          {reading ? <ArrowsInSimpleIcon size={16} aria-hidden /> : <ArrowsOutSimpleIcon size={16} aria-hidden />}
        </button>}
        <button className="icon-button" title={t.closeDetails} aria-label={t.closeDetails} onClick={close}><XIcon size={16} /></button>
      </div>
    </div>
    {!error && record === undefined && <DelayedMessage text={t.readingRecords} />}
    {error ? <p className="attention" role="alert">{t.couldNotFinish}</p> : null}
    {record === null && <p className="muted">{t.recordUnavailable}</p>}
    {record && readingRecord && <>
      <div className="inspector-meta muted mono-numbers"><SourceIcon app={icon} lang={lang} size={20} />
        {[sourceLabel(icon, lang), [date, end && end !== time ? time + "–" + end : time].join(" "),
          duration > 0 ? durationText(duration, lang) : ""].filter(Boolean).join(" · ")}
      </div>
      {isConversation(record) ? <ConversationBlocks records={[record]} lang={lang}
        raw={() => <RecordText record={record} lang={lang} folded actions={recordActions} />}
        rows={() => <RecordText record={readingRecord} lang={lang} actions={recordActions} />} />
        : <RecordText record={readingRecord} lang={lang} actions={recordActions} />}
      {current && <RecordText record={record} lang={lang} folded />}
      {fields.length > 0 && <><h3>{t.context}</h3><dl>{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></>}
    </>}
    {confirm && <ConfirmDialog title={t.deleteRecord} close={() => { if (!busy) setConfirm(false); }}>
      <p>{t.deleteCount(1)}</p>
      {failed && <p className="attention" role="alert">{t.couldNotFinish}</p>}
      <div className="dialog-actions">
        <button className="text-button neutral" autoFocus disabled={busy} onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button className="text-button attention" disabled={busy} onClick={() => void remove()}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </aside>;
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
