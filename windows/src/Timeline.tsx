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
import { localDay, shiftDay } from "./dates";
import { isSkeleton } from "./SourceIcons";
import { TimelineNotice } from "./TimelineNotice";
import { RecordingRecoveryLine } from "./RecordingRecoveryLine";
import { words } from "./words";

const noOmissions: string[] = [];

interface Props {
  focus?: TimelineFocus; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean; onProjectChange: () => void;
}

export function Timeline({ day, today, setDay, detailed, setDetailed, lang, projects, snapshot, go, statusError, onProjectChange, focus, openTask, openRecord }: Props) {
  const t = words(lang);
  const target = useRef<HTMLButtonElement>(null);
  const focused = useRef<TimelineFocus>(undefined);
  const [expanded, setExpanded] = useState<{ day: string; id: string }>();
  const [device, setDevice] = useState<string>();
  const [revision, setRevision] = useState(0);
  const changed = () => setRevision(n => n + 1);
  const ready = snapshot?.hub.state === "running";
  const load = useCallback(() => api.day(day), [day]);
  const { data: diary, error } = useResource(day + ":" + revision, load, 10_000, ready);
  const cutoff = diary?.detail?.cutoff;
  const polished = (diary?.detail?.items ?? []).filter(item => Array.isArray(item.record_ids));
  const ids = new Set(polished.map(item => item.id));
  const drafts = day === today ? (diary?.drafts ?? []).filter(item => !ids.has(item.id)) : [];
  const rows = [
    ...polished.map(item => ({ item, draft: false })),
    ...drafts.map(item => ({ item, draft: true })),
  ].sort((a, b) => Date.parse(b.item.t_start) - Date.parse(a.item.t_start) || b.item.id.localeCompare(a.item.id));
  const devices = [...new Set(rows.flatMap(({ item }) => item.devices ?? []))].sort();
  const visibleDevice = device && devices.includes(device) ? device : undefined;
  const visibleRows = visibleDevice ? rows.filter(({ item }) => item.devices?.includes(visibleDevice) ?? true) : rows;
  const targetId = focus?.day === day ? focus.segment : undefined;
  const targetExists = visibleRows.some(({ item }) => item.id === targetId);
  useEffect(() => {
    if (!detailed && targetId && targetExists && focused.current !== focus) {
      focused.current = focus;
      setExpanded({ day, id: targetId });
      target.current?.scrollIntoView({ block: "center" });
      target.current?.focus({ preventScroll: true });
    }
  }, [day, detailed, focus, targetExists, targetId]);
  const newestDraft = visibleRows.find(row => row.draft)?.item.id;
  const showProjects = new Set(visibleRows.flatMap(({ item }) => item.project_id ? [item.project_id] : [])).size > 1;

  const requests = useResource("requests", api.requests, 10_000, ready && day === today).data;
  const organizing = requests?.some(request => request.kind === "regen_days"
    && request.from && request.from <= day && request.to && request.to >= day && ["queued", "running"].includes(request.status));
  const needsRecordCheck = !detailed && !!ready && diary !== undefined && !rows.length && !diary?.detail?.summary;
  const readPresence = useCallback(() => api.latestRecordDay(
    localDay(day).toISOString(), new Date(localDay(shiftDay(day, 1)).getTime() - 1).toISOString(),
  ), [day]);
  const presence = useResource(day, readPresence, 20_000, needsRecordCheck);
  // The current backend supplies drafts. Older responses can still expose the pending-record fold.
  const legacyFold = !!cutoff && diary?.drafts === undefined && ready && day === today && !detailed;
  const readRecent = useCallback(() => cutoff ? api.recentRecords(day, cutoff) : Promise.resolve([]), [day, cutoff]);
  const recent = useResource(day + cutoff, readRecent, 20_000, legacyFold).data
    ?.filter(record => !isSkeleton(record.source) && record.sensitivity !== "private") ?? [];
  const [showRecent, setShowRecent] = useState(false);

  useCatchUp(!!ready && day === today && !error, diary, api.catchUpToday);

  const navigation = <DayNavigation day={day} today={today} setDay={setDay} detailed={detailed} setDetailed={setDetailed} lang={lang} ready={ready} />;
  const header = <div className="timeline-header">
    {!detailed && devices.length > 1 && <label className="timeline-device-filter"><span>{t.device}</span><DeviceFilter lang={lang} devices={devices} value={visibleDevice} change={setDevice} /></label>}
    {(detailed || !visibleDevice) && diary?.detail?.summary && <p className="overview">{diary.detail.summary}</p>}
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
    {detailed && ready ? <DetailedDay key={day} day={day} lang={lang} chapters={diary?.detail?.timeline} header={header}
      focusRecord={focus?.day === day ? focus.record : undefined} searchFocus={focus?.day === day ? focus.search : undefined}
      omitted={diary?.detail?.omitted_record_ids ?? noOmissions} changed={changed} />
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
        {visibleRows.map(({ item, draft }) => <ActivityRow key={item.id} item={item} draft={draft} lang={lang} rowRef={item.id === targetId ? target : undefined}
          organizing={!!organizing && item.id === newestDraft} open={expanded?.day === day && expanded.id === item.id}
          project={showProjects ? projects.find(project => project.id === item.project_id)?.name : undefined}
          toggle={() => setExpanded(previous => previous?.id === item.id && previous.day === day ? undefined : { day, id: item.id })}>
          {expanded?.day === day && expanded.id === item.id && <ActivityRecords day={day} item={item} draft={draft} lang={lang}
            changed={changed} openRecord={openRecord}
            taskHistory={item.thread_id ? () => openTask(item.thread_id!, changed) : undefined} />}
        </ActivityRow>)}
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
