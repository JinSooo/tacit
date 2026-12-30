import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckIcon, DevicesIcon, MicrophoneIcon } from "@phosphor-icons/react";
import type { OpenRecord } from "../ActivityRecords";
import type { DecisionAnchor } from "../projects/decisionEvidence";
import { api } from "../api";
import type { DistillRequest, Project, StatusSnapshot, TimelineFocus } from "../backendTypes";
import { localDayBounds } from "../dates";
import { DayActivityStrip } from "../DayActivityStrip";
import { useDeviceNames } from "../deviceNames";
import type { Lang } from "../i18n";
import { activityKey, readLocalTimeline } from "../localTimeline";
import type { Route } from "../Sidebar";
import { MenuItem, MenuSeparator } from "../ui/Menu";
import { FrontPage, ToolbarItems } from "../ui/Toolbar";
import { IssueReportButton } from "../report/actions";
import { LoadFailed, Loading } from "../ui/States";
import { pageModule } from "../ui/pageModule";
import { useCatchUp } from "../useCatchUp";
import { useResource } from "../useResource";
import { requestErrorMessage, words } from "../words";
import { InkOverview } from "./InkOverview";
import { overviewText } from "./week";
import { DayHeader, DayToolbar, FilterMenu } from "./DayHeader";
import { EmptyDaySteps } from "./EmptyDay";
import { EditHint } from "../ui/EditHint";
import { hintWanted } from "../ui/hints";
import { coversDraft, isOrganizingNow, OrganizeButton, organizeTitle, useOrganize } from "./organize";
import { readingGroups, type ReadingGroup, type ReadingRow as Row } from "./reading";
import { clockOn, foldQuiet, matchesActivityDevice, showsProjects } from "./rows";
import { listed } from "./recovery";
import { RecoveryDialog, RecoveryNotice, useRecovery, useRecoverySheet } from "./RecordingRecovery";
import { SegmentMenuItems, useSegmentActions } from "./SegmentActions";
import { SegmentRecords } from "./SegmentRecords";
import { FoldRow, SegmentRow } from "./SegmentRow";
import { useTimelineNotices } from "./TimelineNotice";
import { timelineWords } from "./words";
import { ReadingScope, useReadingPlace } from "../ReaderState";
import { noteReload } from "../report/pageReloads";

const noOmissions: string[] = [];
const dayModule = pageModule(() => import("../DetailedDay"));

interface Props {
  place?: "timeline" | "search-day";
  focus?: TimelineFocus; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  openTaskDetail?: (id: string, changed: () => void, anchor: DecisionAnchor) => void;
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean; onProjectChange: () => void;
  /** May organize, add notes and delete. */ canManage: boolean;
  addNote?: () => void; openWeek?: (day: string) => void;
  /** Shown once after the recent records were deleted. */ deletedRecords?: number;
}

type Entry = { key: string; row: Row; dim: boolean; member?: boolean } | { key: string; fold: Row[]; group?: ReadingGroup; open: boolean };

export function Timeline({ day, today, setDay, detailed: wantsDetail, setDetailed, lang, projects, snapshot, go, statusError, onProjectChange, canManage, focus,
  openTask, openTaskDetail, openRecord, addNote, openWeek, deletedRecords, place = "timeline" }: Props) {
  const detail = dayModule.usePage(wantsDetail);
  const loadingDetail = wantsDetail && detail === undefined;
  // A tray or search jump asks for a particular record. Avoid briefly showing the simple list instead.
  const detailed = wantsDetail && (!loadingDetail || !!focus?.record);
  const t = timelineWords(lang), common = words(lang);
  const page = useRef<HTMLElement>(null);
  const target = useRef<HTMLButtonElement>(null);
  const focused = useRef<TimelineFocus>(undefined);
  const front = useContext(FrontPage);
  const actions = useSegmentActions();
  const [expanded, setExpanded] = useReadingPlace<{ day: string; key: string } | undefined>(place + ":expanded", undefined);
  const [openFolds, setOpenFolds] = useReadingPlace<ReadonlySet<string>>(place + ":folds", () => new Set());
  const [device, setDevice] = useReadingPlace<string | undefined>(place + ":device", undefined);
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision(n => n + 1), []);
  const ready = snapshot?.hub.state === "running";
  const remote = snapshot?.remote?.mode === "remote";
  const offline = remote && (!snapshot?.remote?.channel || snapshot.remote.channel.kind === "offline");
  const canonicalDay = focus?.day === day ? focus.canonicalDay : undefined;
  const isToday = day === today;

  const [detailedFiltered, setDetailedFiltered] = useState(false);
  const load = useCallback((signal: AbortSignal) => {
    noteReload("timeline.load");
    return readLocalTimeline(day, {
      readDay: api.day, readTimeZone: api.hubTimeZone, signal, remote, offline, canonicalDay,
    });
  }, [day, remote, offline, canonicalDay]);
  // Past days change too, when they are organized again. Nobody has to press a button to see that.
  const [hadDrafts, setHadDrafts] = useState(false);

  const requests = useResource("requests", api.requests, 10_000, !!ready && !offline && (isToday || hadDrafts)).data;
  const interval = isToday ? (requests?.some(request => request.kind === "organize_now" && covers(request, [day])) ? 10_000 : 30_000)
    : hadDrafts ? 30_000 : 180_000;
  const { data, error } = useResource(day, load, interval, ready, revision);
  // What was on screen stays until the new reading arrives. Another day fades meanwhile instead of flashing away.
  const kept = useRef<{ day: string; data: NonNullable<typeof data> | null }>(undefined);
  useEffect(() => {
    if (error) {
      if (data === undefined) kept.current = undefined;
      return;
    }
    if (data === undefined) return;
    const previous = kept.current;
    if (previous?.day !== day || !sameTimeline(previous.data, data)) noteReload("timeline.changed");
    kept.current = { day, data };
  }, [day, data, error]);
  const retained = data === undefined && !error ? kept.current : undefined;
  const diary = retained ? retained.data : data;
  const shownDay = retained?.day ?? day, stale = shownDay !== day;
  const loaded = data !== undefined;
  const rows = useMemo(() => (diary?.rows ?? []).map(row => ({ ...row, key: activityKey(row.item, row.item.canonicalDate) })), [diary]);
  const hasDrafts = rows.some(row => row.draft);
  useEffect(() => { if (loaded) setHadDrafts(hasDrafts); }, [loaded, hasDrafts]);

  const groups = useMemo(() => {
    const adjacent = (diary?.adjacent ?? []).map(row => ({ ...row, key: activityKey(row.item, row.item.canonicalDate) }));
    return readingGroups([...rows, ...adjacent].filter(({ item }) => !actions.hidden(item, item.canonicalDate)), shownDay);
  }, [rows, diary, actions, shownDay]);
  const ids = [...new Set(groups.flatMap(group => group.members.flatMap(({ item }) => item.devices ?? [])))];
  const { devices, name: deviceName } = useDeviceNames(ids, lang, !!ready && !offline);
  const visibleDevice = device && devices.includes(device) ? device : undefined;
  const visibleRows = rows.filter(({ item }) => !actions.hidden(item, item.canonicalDate)
    && matchesActivityDevice(item, visibleDevice));
  const filtered = useMemo(() => !visibleDevice ? groups : readingGroups(groups.flatMap(group =>
    group.members.filter(({ item }) => matchesActivityDevice(item, visibleDevice))), shownDay), [groups, visibleDevice, shownDay]);
  const named = showsProjects(filtered.flatMap(group => group.members.map(row => row.item)));
  const midnight = localDayBounds(shownDay)[0];
  const entries = foldQuiet(filtered, group => group.latest.item).flatMap((entry): Entry[] => {
    const group = entry.type === "folded" ? undefined : entry.value;
    if (group && group.members.length === 1 && group.start >= midnight) {
      return [{ key: group.latest.key, row: group.latest, dim: entry.type === "segment" && entry.dim }];
    }
    const fold = entry.type === "folded" ? entry.values.map(value => value.latest) : entry.value.members;
    const key = (group ? "group:" : "fold:") + shownDay + ":" + fold[0].key;
    const open = openFolds.has(key);
    return [{ key, fold, group, open }, ...open ? fold.map(row => ({ key: row.key, row, member: true, dim: !group })) : []];
  });

  const targetItem = focus?.day === day && focus.segment ? rows.find(({ item }) =>
    item.id === focus.segment && (focus.segmentStart
      ? Date.parse(item.t_start) === Date.parse(focus.segmentStart)
      : item.canonicalDate === (focus.canonicalDay ?? day))) : undefined;
  const targetFold = targetItem && entries.find(entry => "fold" in entry && !entry.open && entry.fold.some(row => row.key === targetItem.key))?.key;
  useEffect(() => {
    if (detailed || !targetItem || focused.current === focus) return;
    if (targetFold) return setOpenFolds(previous => new Set([...previous, targetFold]));
    focused.current = focus;
    setExpanded({ day, key: targetItem.key });
    target.current?.scrollIntoView({ block: "center" });
    target.current?.focus({ preventScroll: true });
  }, [day, detailed, focus, targetItem, targetFold]);

  const toggleFold = (key: string) => setOpenFolds(previous => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  function pick(next: string) {
    if (next > today || next === day) return;
    setDay(next);
  }

  // ↑ ↓ move through the lines, Enter and Space open the one in focus, Esc closes it and then lets go of it.
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  useEffect(() => {
    if (!front) return;
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || document.querySelector("dialog[open], .menu, .day-calendar")) return;
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.code === "KeyR") {
        event.preventDefault();
        changed();
        return;
      }
      if (detailed || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      const active = document.activeElement, list = page.current?.querySelector(".activities");
      if (!list || active && active !== document.body && !page.current!.contains(active)) return;
      if (active instanceof HTMLElement && active.matches("input, textarea, select, [contenteditable]")) return;
      const lines = [...list.querySelectorAll<HTMLElement>(":scope > .activity > .activity-button")];
      const at = lines.findIndex(line => line === active || line.parentElement!.contains(active));
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!lines.length || at < 0 && event.key === "ArrowUp") return;
        const next = at < 0 ? lines.find(line => line.getAttribute("aria-expanded") === "true") ?? lines[0] : lines[at + (event.key === "ArrowDown" ? 1 : -1)];
        event.preventDefault();
        next?.focus({ preventScroll: true });
        next?.scrollIntoView({ block: "nearest" });
      } else if (event.key === "Escape") {
        const line = lines[at];
        if (line?.getAttribute("aria-expanded") === "true") { line.click(); line.focus({ preventScroll: true }); }
        else if (line) line.blur();
        else if (expandedRef.current) setExpanded(undefined);
        else return;
        event.preventDefault();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [front, detailed, changed]);

  const overview = diary && overviewText(diary.overview, diary.overviewLines, lang);
  const catchUpDay = diary?.catchUpDay;
  const covering = requests?.filter(request => covers(request, diary?.canonicalDays ?? [day]));
  const activeRequest = covering?.find(isOrganizingNow);
  const draftStarts = useMemo(() => data?.rows.filter(row => row.draft).map(row => Date.parse(row.item.t_start)), [data]);
  const organizing = useOrganize({ lang, enabled: !!ready && !offline && isToday && canManage, changed, activeRequest, drafts: draftStarts });
  useCatchUp(!!ready && !offline && isToday && loaded && !error && !!catchUpDay, data, () => api.catchUpToday(catchUpDay!));
  const progress = organizing.manual ?? covering?.find(request => request.kind === "regen_days");
  const newestDraft = rows.find(row => row.draft)?.key;

  const readPresence = useCallback(async () => {
    const [start, end] = localDayBounds(day);
    return !!await api.latestRecordDay(new Date(start).toISOString(), new Date(end - 1).toISOString());
  }, [day]);
  const binding = snapshot?.remote;
  const recovery = useRecovery(day, !!ready && !binding?.binding_error && !binding?.frozen && !binding?.switching, revision,
    JSON.stringify([binding?.generation, binding?.mode, binding?.hub_id, binding?.device_id, snapshot?.sourceDevice]));
  const recoveryDevice = !detailed && loaded ? visibleDevice : device;
  const localRecovery = !stale && (!recoveryDevice || recoveryDevice === snapshot?.sourceDevice) ? recovery : undefined;
  const sheet = useRecoverySheet(day, today, localRecovery, canManage && !remote && !statusError);
  const previousRecovery = useRef<{ day: string; data: NonNullable<typeof recovery> }>(undefined);
  useEffect(() => {
    if (!recovery) return;
    const previous = previousRecovery.current;
    previousRecovery.current = { day, data: recovery };
    if (previous?.day !== day || previous.data.scope !== recovery.scope || !previous.data.meetings?.length) return;
    const remaining = new Set(recovery.meetings?.map(m => m.id));
    if (previous.data.meetings.some(m => !remaining.has(m.id))) changed();
  }, [day, recovery, changed]);
  const meetings = stale || visibleDevice || (detailed && detailedFiltered) ? undefined : recovery?.meetings;
  const phases = lang === "zh"
    ? { recording: "正在录音", pending: "已录音，等待转写完成", retry: "转写失败，等待重试", failed: "转写失败" }
    : { recording: "Recording", pending: "Recorded, awaiting transcript", retry: "Transcription failed, retry pending", failed: "Transcription failed" };
  const blank = loaded && !rows.length && !groups.length;
  const [presenceAttempt, retryPresence] = useState(0);
  const presence = useResource(`presence:${day}:${presenceAttempt}`, readPresence, 20_000, blank && !!ready && !offline, revision);
  const hasRecords = rows.length > 0 || (presence.error === undefined ? presence.data : undefined);

  /** A report about a day covers that day, and today only up to now. */
  const dayRange = (date = day) => {
    const [start, end] = localDayBounds(date);
    return { from: new Date(start), to: new Date(Math.max(start, Math.min(end, Date.now()))) };
  };
  let status: ReactNode = null;
  if (error && !loaded) status = <LoadFailed lang={lang} retry={changed} report="timeline_load">{requestErrorMessage(error, lang, offline ? common.unavailableRefresh : common.couldNotFinish)}</LoadFailed>;
  else if (diary?.failed && !diary.reviewed) status = <LoadFailed lang={lang} report="summary" range={dayRange}>{t.lastFailed}</LoadFailed>;
  else if (rows.length || groups.length || meetings?.length) status = null;
  else if (presence.error !== undefined) status = <LoadFailed lang={lang} retry={() => retryPresence(n => n + 1)} report="timeline_load" range={dayRange}>
    {requestErrorMessage(presence.error, lang, t.recordsFailed)}
  </LoadFailed>;
  else if (!loaded && !kept.current || blank && hasRecords === undefined && !offline) status = ready ? <Loading lang={lang} label={t.loading} /> : null;
  else if (blank && hasRecords === false && !overview) status = <>
    <p className="timeline-message">{t.empty}</p>
    <EmptyDaySteps day={day} lang={lang} ready={!!ready && !offline} go={setDay} addNote={addNote} />
  </>;
  else if (blank && !overview) status = <p className="timeline-message">{progress ? t.summarizing : hasRecords ? t.recordsOnly : t.noActivity}</p>;

  const { first, notices } = useTimelineNotices({ snapshot, statusError, projects, lang, isToday, canManage, onProjectChange,
    openSettings: (panel, open) => go({ page: "settings", panel, open }) });

  const choice = { day, today, pick, lang, ready: !!ready, offline, remote };
  const hintKey = hintWanted("timeline") ? entries.find(entry => "row" in entry && actions.offer(entry.row.item, entry.row.item.canonicalDate))?.key : undefined;
  const wholeDay = !!diary?.cutoff && Date.parse(diary.cutoff) >= localDayBounds(shownDay)[1] && !hasDrafts && !diary.failed;
  const emptyFailure = loaded && diary?.reviewed && diary.failed && diary.cutoff && !rows.length;
  const note = diary?.cutoff && visibleRows.length && !wholeDay
    ? t.cutoff(clockOn(shownDay, Date.parse(diary.cutoff), lang), hasDrafts, diary.failed) : "";

  const header = (stats?: ReactNode) => <div className="timeline-header">
    <DayHeader {...choice} stats={stats} />
    <InkOverview day={shownDay} loaded={loaded} unfiltered={!visibleDevice} text={overview || undefined} stale={stale} />
    {meetings?.map(m => <div key={m.id} className="meeting-progress">
      <MicrophoneIcon size={14} />
      <span>{clockOn(day, Date.parse(m.start), lang)}{m.end && "–" + clockOn(day, Date.parse(m.end), lang)}</span>
      {lang === "zh" ? "会议" : "Meeting"} · {phases[m.phase]}
    </div>)}
    {!detailed && status}
    {!detailed && rows.length > 0 && <DayActivityStrip day={shownDay} items={visibleRows.map(row => row.item)} lang={lang} />}
    {first}
    {isToday && organizing.notice && (organizing.notice.failed
      ? <LoadFailed lang={lang} report="summary" range={dayRange}>{organizing.notice.text}</LoadFailed>
      : <p className="muted" role="status">{organizing.notice.text}</p>)}
    {deletedRecords !== undefined && <p className="muted timeline-deleted" role="status"><CheckIcon size={14} aria-hidden />{t.deleted(deletedRecords)}</p>}
    {notices}
    {sheet.notice && <RecoveryNotice target={sheet.notice} lang={lang}
      open={() => sheet.open(sheet.notice)} range={() => dayRange(sheet.notice?.day)} />}
    <RecoveryNotice day={localRecovery} lang={lang} open={() => sheet.open()} range={dayRange} />
  </div>;

  return <section ref={page} lang={lang} aria-busy={loadingDetail || undefined}
    className={`reading-column${front ? " timeline" : ""}${detailed ? " is-detailed" : ""}`}>
    {loadingDetail && <ToolbarItems><Loading lang={lang} label={common.readingRecords} /></ToolbarItems>}
    {/* A day opened over a search already has its own Back action and Ctrl+[ shortcut. */}
    <DayToolbar day={day} today={today} pick={pick} lang={lang}
      back={detailed && place === "timeline" ? () => setDetailed(false) : undefined}
      filters={!detailed && <FilterMenu icon={DevicesIcon} title={t.device} all={t.allDevices} options={devices} value={visibleDevice} change={setDevice} name={deviceName} lang={lang} />}
      organize={isToday && canManage && loaded && hasDrafts && <OrganizeButton state={organizing} filtered={detailed ? detailedFiltered : !!visibleDevice} lang={lang} />}
      more={<>
        {detailed && place === "search-day" && <MenuItem onSelect={() => setDetailed(false)}>{t.openSimpleDay}</MenuItem>}
        {addNote && <MenuItem hint="Ctrl+N" onSelect={addNote}>{t.addNote}</MenuItem>}
        {isToday && canManage && !hasDrafts && <MenuItem disabled={organizing.running} onSelect={organizing.start}>{organizeTitle(lang, organizing.running, detailed ? detailedFiltered : !!visibleDevice)}</MenuItem>}
        {!detailed && <>
          {addNote && <MenuSeparator />}
          <MenuItem onSelect={() => setDetailed(true)}>{common.allRecords}</MenuItem>
          {openWeek && !visibleDevice && <MenuItem onSelect={() => openWeek(day)}>{t.week}</MenuItem>}
        </>}
        {listed(localRecovery).recordings.length > 0 && <MenuItem onSelect={() => sheet.open()}>{t.untranscribed}</MenuItem>}
      </>} />
    {sheet.selected && <RecoveryDialog key={sheet.selected.scope} day={sheet.selected} target={sheet.target}
      lang={lang} close={sheet.close} changed={changed} />}
    {detail && ready ? <ReadingScope id={day}><detail.DetailedDay key={day} day={day} lang={lang} chapters={data?.chapters} header={header}
      onFilterChange={setDetailedFiltered} device={device} setDevice={setDevice} namesAvailable={!offline} revision={revision}
      focusRecord={focus?.day === day ? focus.record : undefined} searchFocus={focus?.day === day ? focus.search : undefined}
      omitted={data?.omitted ?? noOmissions} changed={changed}
      reviewed={data?.rows.filter(row => !row.draft).map(row => row.item)}
      drafts={data?.rows.filter(row => row.draft).map(row => row.item)}
      openProject={id => go({ page: "project", id })} openTask={id => openTask(id, changed)}
      openTaskDetail={openTaskDetail && ((id, anchor) => openTaskDetail(id, changed, anchor))} /></ReadingScope> : header()}
    {detail === null && <LoadFailed lang={lang} retry={dayModule.preload}>{common.couldNotFinish}</LoadFailed>}
    {!detailed && <div key={shownDay} className="timeline-content" data-stale={stale}>
      {entries.length > 0 && <ol className="activities">{entries.map(entry => {
        if ("fold" in entry) return <FoldRow key={entry.key} lang={lang} day={shownDay} group={entry.group}
          count={entry.fold.length} open={entry.open} toggle={() => toggleFold(entry.key)} />;
        const { row, dim } = entry, { item, draft } = row, open = expanded?.day === shownDay && expanded.key === row.key;
        const offered = actions.offer(item, item.canonicalDate);
        const story = item.thread_id ? () => openTask(item.thread_id!, changed) : undefined;
        return <SegmentRow compact member={entry.member} key={row.key} item={item} day={shownDay} draft={draft} dim={dim} lang={lang} open={open}
          rowRef={row.key === targetItem?.key ? target : undefined} organizing={draft && coversDraft(progress, item.t_start, row.key === newestDraft)}
          project={named ? projects.find(project => project.id === item.project_id)?.name : undefined}
          menu={(offered || story) && <SegmentMenuItems target={offered} story={story} lang={lang} />}
          hint={row.key === hintKey && <EditHint hint="timeline" text={t.editHint} />}
          toggle={() => setExpanded(open ? undefined : { day: shownDay, key: row.key })}>
          {open && <SegmentRecords day={shownDay} date={item.canonicalDate} item={item} draft={draft} lang={lang} changed={changed} openRecord={openRecord} story={story} />}
        </SegmentRow>;
      })}</ol>}
      {emptyFailure && <LoadFailed lang={lang} report="summary" range={dayRange}>{t.lastFailed}</LoadFailed>}
      {loaded && (note || hasRecords) && <footer className="timeline-footer">
        {note && <span className={diary?.failed ? "attention" : undefined}>{note}</span>}
        {note && diary?.failed && <IssueReportButton category="summary" lang={lang} range={dayRange} />}
        {hasRecords && <button type="button" className="link" onPointerEnter={dayModule.preload} onFocus={dayModule.preload}
          onClick={() => setDetailed(true)}>{common.allRecords}</button>}
      </footer>}
    </div>}
  </section>;
}

const covers = (request: DistillRequest, days: string[]) => ["regen_days", "organize_now"].includes(request.kind)
  && ["queued", "running"].includes(request.status) && days.some(day => request.from && request.from <= day && request.to && request.to >= day);

// Compare the JSON values already on screen. Polling returns new objects even for
// identical content. Never serialize, log or keep an extra copy of the text.
function sameTimeline(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameTimeline(item, b[i]));
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameTimeline(a[key as keyof typeof a], b[key as keyof typeof b]));
}
