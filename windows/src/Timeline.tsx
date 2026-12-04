import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { ActivityRow } from "./ActivityList";
import { ActivityRecords, RecentRecords, type OpenRecord } from "./ActivityRecords";
import { api } from "./api";
import type { Project, StatusSnapshot, TimelineFocus } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import type { Route } from "./Sidebar";
import { DetailedDay, DeviceFilter } from "./DetailedDay";
import { DelayedMessage } from "./DelayedMessage";
import { DayActivityStrip } from "./DayActivityStrip";
import { DayNavigation } from "./DayNavigation";
import { useCatchUp } from "./useCatchUp";
import { useResource } from "./useResource";
import { localDayBounds } from "./dates";
import { activityKey, readLocalTimeline } from "./localTimeline";
import { isSkeleton } from "./SourceIcons";
import { TimelineNotice } from "./TimelineNotice";
import { RecordingRecoveryLine } from "./RecordingRecoveryLine";
import { RecentDeletionButton } from "./RecentDeletionButton";
import { words } from "./words";

const noOmissions: string[] = [];

interface Props {
  focus?: TimelineFocus; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean; onProjectChange: () => void; onRecordsDeleted: () => void;
}

export function Timeline({ day, today, setDay, detailed, setDetailed, lang, projects, snapshot, go, statusError, onProjectChange, onRecordsDeleted, focus, openTask, openRecord }: Props) {
  const t = words(lang);
  const target = useRef<HTMLButtonElement>(null);
  const focused = useRef<TimelineFocus>(undefined);
  const [expanded, setExpanded] = useState<{ day: string; key: string }>();
  const [device, setDevice] = useState<string>();
  const [revision, setRevision] = useState(0);
  const changed = () => setRevision(n => n + 1);
  const ready = snapshot?.hub.state === "running";
  const remote = snapshot?.remote?.mode === "remote";
  const offline = remote && (!snapshot?.remote?.channel || snapshot.remote.channel.kind === "offline");
  const canExclude = ready && !snapshot?.remote?.binding_error && (!remote ||
    snapshot?.remote?.role === "admin" && snapshot.remote.channel?.kind === "direct" && !snapshot.remote.frozen);
  const canonicalDay = focus?.day === day ? focus.canonicalDay : undefined;
  const load = useCallback((signal: AbortSignal) => readLocalTimeline(day, {
    readDay: api.day, readTimeZone: api.hubTimeZone, signal, remote, offline, canonicalDay,
  }), [day, remote, offline, canonicalDay]);
  const { data: diary, error } = useResource(day + ":" + revision, load, 10_000, ready);
  const cutoff = diary?.cutoff;
  const rows = diary?.rows ?? [];
  const overview = diary?.overview ?? diary?.overviewLines.map(line =>
    /[。！？.!?…]$/u.test(line) ? line : line + (lang === "zh" ? "。" : "."),
  ).join(lang === "zh" ? "" : " ");
  const devices = [...new Set(rows.flatMap(({ item }) => item.devices ?? []))].sort();
  const visibleDevice = device && devices.includes(device) ? device : undefined;
  const visibleRows = visibleDevice ? rows.filter(({ item }) => item.devices?.includes(visibleDevice) ?? true) : rows;
  const targetItem = focus?.day === day && focus.segment ? visibleRows.find(({ item }) =>
    item.id === focus.segment && (focus.segmentStart
      ? Date.parse(item.t_start) === Date.parse(focus.segmentStart)
      : item.canonicalDate === (focus.canonicalDay ?? day)),
  )?.item : undefined;
  const targetKey = targetItem && activityKey(targetItem, targetItem.canonicalDate);
  useEffect(() => {
    if (!detailed && targetKey && focused.current !== focus) {
      focused.current = focus;
      setExpanded({ day, key: targetKey });
      target.current?.scrollIntoView({ block: "center" });
      target.current?.focus({ preventScroll: true });
    }
  }, [day, detailed, focus, targetKey]);
  const newestDraft = visibleRows.find(row => row.draft)?.item;
  const showProjects = new Set(visibleRows.flatMap(({ item }) => item.project_id ? [item.project_id] : [])).size > 1;

  const requests = useResource("requests", api.requests, 10_000, ready && !offline && (day === today || !!diary?.catchUpDay)).data;
  const organizing = requests?.some(request => request.kind === "regen_days"
    && ["queued", "running"].includes(request.status)
    && diary?.canonicalDays.some(date => request.from && request.from <= date && request.to && request.to >= date));
  const needsRecordCheck = !detailed && !!ready && !offline && diary !== undefined && !rows.length && !overview;
  const readPresence = useCallback(() => {
    const [start, end] = localDayBounds(day);
    return api.latestRecordDay(new Date(start).toISOString(), new Date(end - 1).toISOString());
  }, [day]);
  const presence = useResource(day, readPresence, 20_000, needsRecordCheck);
  // The current backend supplies drafts. Older responses can still expose the pending-record fold.
  const legacyFold = !!cutoff && !!diary?.legacyFold && ready && day === today && !detailed && !offline;
  const readRecent = useCallback(() => cutoff ? api.recentRecords(day, cutoff) : Promise.resolve([]), [day, cutoff]);
  const recent = useResource(day + cutoff, readRecent, 20_000, legacyFold).data
    ?.filter(record => !isSkeleton(record.source) && record.sensitivity !== "private") ?? [];
  const [showRecent, setShowRecent] = useState(false);

  const catchUpDay = diary?.catchUpDay;
  useCatchUp(!!ready && !offline && day === today && !error && !!catchUpDay, diary, () => api.catchUpToday(catchUpDay!));

  const connection = snapshot?.remote;
  const canDelete = ready && day === today && !connection?.binding_error && !connection?.frozen && (connection?.mode !== "remote" || connection.role === "admin");
  const navigation = <DayNavigation day={day} today={today} setDay={setDay} detailed={detailed} setDetailed={setDetailed} lang={lang}
    ready={ready} offline={offline} remote={remote}>
    {canDelete && <RecentDeletionButton key={connection?.generation ?? 0} generation={connection?.generation ?? 0} lang={lang} changed={onRecordsDeleted} />}
  </DayNavigation>;
  const header = <div className="timeline-header">
    {!detailed && devices.length > 1 && <label className="timeline-device-filter"><span>{t.device}</span><DeviceFilter lang={lang} devices={devices} value={visibleDevice} change={setDevice} /></label>}
    {(detailed || !visibleDevice) && overview && <p className="overview">{overview}</p>}
    {!detailed && <DayActivityStrip day={day} items={visibleRows.map(row => row.item)} lang={lang} />}
    <TimelineNotice snapshot={snapshot} statusError={statusError} projects={projects} lang={lang}
      openSettings={panel => go({ page: "settings", panel })} onProjectChange={onProjectChange} />
    <RecordingRecoveryLine key={day} day={day} lang={lang} changed={changed} />
    {Boolean(error) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
    {ready && !error && diary === undefined && <DelayedMessage text={t.loadTimeline} />}
    {needsRecordCheck && !error && (presence.data !== undefined || diary?.failed) &&
      <p className={diary?.failed ? "timeline-message attention" : "timeline-message"}>{diary?.failed ? t.summaryFailed : presence.data ? t.noTimeline : t.empty}</p>}
  </div>;
  return <section lang={lang} className={detailed ? "reading-column timeline is-detailed" : "reading-column timeline"}>
    <div className="timeline-day-heading">{navigation}</div>
    {detailed && ready ? <DetailedDay key={day} day={day} lang={lang} chapters={diary?.chapters} header={header}
      focusRecord={focus?.day === day ? focus.record : undefined} searchFocus={focus?.day === day ? focus.search : undefined}
      omitted={diary?.omitted ?? noOmissions} changed={changed} />
      : header}
    {!detailed && <div key={day} className="timeline-content">
      {recent.length > 0 && cutoff && <div className="recent-fold">
        <button className="text-button" aria-expanded={showRecent} onClick={() => setShowRecent(!showRecent)}>
          <CaretDownIcon className="record-caret" size={12} aria-hidden />
          {organizing ? t.summarizing : t.unprocessed(formatTime(cutoff, lang), recent.length)}
        </button>
        {showRecent && <RecentRecords ids={recent.map(record => record.id).join(",")} lang={lang} openRecord={openRecord} changed={changed} />}
      </div>}
      {visibleRows.length > 0 && <ol className="activities">
        {visibleRows.map(({ item, draft }) => {
          const key = activityKey(item, item.canonicalDate);
          const open = expanded?.day === day && expanded.key === key;
          return <ActivityRow key={key} item={item} draft={draft} lang={lang} rowRef={key === targetKey ? target : undefined}
            organizing={!!organizing && item === newestDraft} open={open}
            project={showProjects ? projects.find(project => project.id === item.project_id)?.name : undefined}
            toggle={() => setExpanded(open ? undefined : { day, key })}>
            {open && <ActivityRecords day={item.canonicalDate} item={item} draft={draft} lang={lang}
              changed={changed} openRecord={openRecord} exclusionAccess={canExclude
                ? { generation: snapshot?.remote?.generation ?? 0, committed: onProjectChange } : undefined}
              taskHistory={item.thread_id ? () => openTask(item.thread_id!, changed) : undefined} />}
          </ActivityRow>;
        })}
      </ol>}
      {ready && diary !== undefined && <footer className="timeline-footer">
        <span className={diary?.failed ? "attention" : ""}>
          {cutoff && visibleRows.length ? t.cutoff(formatTime(cutoff, lang), visibleRows.some(row => row.draft)) : ""}
          {diary?.failed && visibleRows.length > 0 && <span>{t.summaryFailed}</span>}
        </span>
        <button className="text-button" onClick={() => setDetailed(true)}>{t.allRecords}</button>
      </footer>}
    </div>}
  </section>;
}
