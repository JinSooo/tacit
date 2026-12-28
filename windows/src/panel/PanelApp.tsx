import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { AppWindowIcon, CaretDownIcon, GearSixIcon, TrayIcon } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, native } from "../api";
import { setInstallationAppearance } from "../appearance";
import { confirmCutWithdrawal } from "../segment-delete/withdrawal";
import type { StatusSnapshot } from "../backendTypes";
import { CaptureMark, CaptureMenu, useCaptureActionFocus } from "../CaptureFooter";
import { pairingExpired } from "../captureStatus";
import { formatDayHeader, localDay, toDayKey } from "../dates";
import { detectLang, formatTime, type Lang } from "../i18n";
import { readLocalTimeline } from "../localTimeline";
import { overviewText } from "../timeline/week";
import { ReadsToday } from "../ReadsToday";
import { unionRanges } from "../timeRanges";
import { ActivityCuts } from "../ui/ActivityCuts";
import type { RecordingPauseAction } from "../settingsTypes";
import { words } from "../words";
import { activeDuration, activitySpans, capturePresentation, hour, latestActivity, recentActivity } from "./model";
import type { WindowTarget } from "./target";
import { ListeningMark } from "./ListeningMark";
import { RollingNumber } from "./RollingNumber";
import { canDeleteRecentRecords } from "./access";
import { mergePanelReads, routeKey, started, type Snapshot } from "./reads";
import { panelWords } from "./words";
import "./panel.css";

function usePanelStatus() {
  const [status, setStatus] = useState<StatusSnapshot>(), [checked, setChecked] = useState(false);
  useEffect(() => {
    let active = true, revision = 0;
    const apply = (next: StatusSnapshot) => {
      if (!active) return;
      revision++;
      setStatus(next);
      setChecked(true);
    };
    const read = () => {
      const requested = revision;
      void api.status().then(next => { if (requested === revision) apply(next); }).catch(() => {
        if (active) setChecked(true);
      });
    };
    const stop = api.onStatus(apply);
    read();
    const timer = window.setInterval(read, 2_000);
    return () => { active = false; clearInterval(timer); void stop.then(end => end()).catch(() => {}); };
  }, []);
  return { status, setStatus, checked };
}

function usePanelReads(status?: StatusSnapshot) {
  const route = routeKey(status), lang = detectLang(status?.lang);
  const ready = status?.hub.state === "running", remote = status?.remote?.mode === "remote";
  const offline = remote && (!status.remote?.channel || status.remote.channel.kind === "offline");
  const [loaded, setLoaded] = useState<{ route: string; data: Snapshot }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!native) return;
    const stop = listen<{ ticket?: string } | null>("panel-cache-invalidated", ({ payload }) => {
      void confirmCutWithdrawal(payload?.ticket, () => {
        setLoaded(undefined);
        setRevision(value => value + 1);
      }).catch(error => console.error("Could not confirm panel withdrawal", error));
    });
    return () => { void stop.then(end => end()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!ready) return;
    const ctrl = new AbortController();
    let kept = started();
    let timer: number | undefined;
    async function poll() {
      const now = Date.now(), day = toDayKey(new Date(now));
      // Read the epoch before fetching anything: a deletion can invalidate these replies.
      const cache = native ? await invoke<{ epoch: number; data: Snapshot | null } | null>("panel_cached_reads", { route })
        .catch(() => undefined) : undefined;
      if (ctrl.signal.aborted) return;
      if (cache?.data && (!kept.day || cache.data.now > kept.now)) {
        const data = cache.data;
        kept = { ...data, day, now, ...(data.day !== day && { timeline: undefined, currentError: undefined, reads: 0 }) };
        setLoaded({ route, data: kept });
      }
      const [current, hourRows, recent, service, pending] = await Promise.allSettled([
        readLocalTimeline(day, { readDay: api.day, readTimeZone: api.hubTimeZone, now, remote, offline, signal: ctrl.signal }),
        api.panelRecords(new Date(now - 6 * hour).toISOString()).then(result => result.records),
        api.panelRecords().then(result => result.records),
        api.serviceStatus().then(result => result.agent_reads_today),
        api.pending().then(result => result.length),
      ]);
      if (ctrl.signal.aborted) return;
      const next = mergePanelReads(kept, day, now, { current, hour: hourRows, recent, reads: service, pending }, lang);
      const accepted = cache && await invoke<boolean>("panel_store_reads", { route, epoch: cache.epoch, data: next }).catch(() => false);
      if (ctrl.signal.aborted) return;
      if (!cache || accepted) {
        kept = next;
        setLoaded({ route, data: next });
      }
      timer = window.setTimeout(poll, 30_000);
    }
    void poll();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [route, ready, remote, offline, revision, lang]);
  return ready && loaded?.route === route ? loaded.data : undefined;
}

export function PanelContent({ lang, status, data, pause, open, canDelete, pauseError, openMicrophoneSettings }: {
  lang: Lang; status?: StatusSnapshot; data: Snapshot; pause: (action: RecordingPauseAction) => void;
  open: (target: WindowTarget) => void; canDelete: boolean; pauseError?: boolean; openMicrophoneSettings?: () => void;
}) {
  const common = words(lang), t = panelWords(lang);
  const expired = pairingExpired(status?.remote);
  const capture = capturePresentation(status, lang);
  const action = useCaptureActionFocus();
  const current = data.day ? latestActivity(data.day, data.timeline, lang) : undefined;
  // Windows has no desktop widget; the panel carries its date and today's overview (once written at night).
  const overview = data.timeline && overviewText(data.timeline.overview, data.timeline.overviewLines, lang);
  const failed = !!data.timeline?.failed;
  const spans = unionRanges(activitySpans(data.hour ?? [], data.now), [data.now - hour, data.now]);
  const rows = recentActivity(data.recent ?? [], current, lang);
  const empty = data.timeline !== undefined && !current && !failed && !data.currentError;
  const hasPause = capture?.kind === "recording" || capture?.kind === "listening";
  const seconds = Math.floor(activeDuration(spans, data.now) / 1_000);
  const amount = seconds === 3_600 ? 1 : seconds >= 60 ? Math.floor(seconds / 60) : seconds;
  const unit = seconds === 3_600 ? t.hours : seconds >= 60 ? t.minutes : t.seconds;
  const micBlocked = status?.settings.audio && !status.paused
    && (status.audio.micIssue === "blocked" || status.audio.micReport?.reason === "blocked");
  return <>
    {capture && <header className="panel-status" data-state={capture.kind}>
      <div className="panel-state">
        <CaptureMark recording={hasPause} paused={capture.kind === "paused"} attention={capture.attention}>
          {capture.kind === "listening" && <ListeningMark />}
        </CaptureMark>
        <div className="panel-status-text">
          <strong aria-live="polite" aria-atomic="true">{capture.title}</strong>
          {capture.settled && data.reads > 0 ? <ReadsToday count={data.reads} scope={routeKey(status)} lang={lang} className="panel-reads" open={() => open({ page: "agentReads" })} />
            : capture.detail && <small className={capture.attention ? "attention" : undefined}>{capture.detail}</small>}
        </div>
      </div>
      {capture.kind === "paused" && <button ref={action} type="button" className="button" onClick={() => pause("resume")}>{common.resume}</button>}
      {micBlocked && <button type="button" className="button" onClick={openMicrophoneSettings}>{t.grantPermission}</button>}
      {hasPause && <CaptureMenu ref={action} snapshot={status} pause={pause} lang={lang} label={t.pause} className="button panel-pause"
        icon={<>{t.pause}<CaretDownIcon size={10} aria-hidden /></>}
        deleteRecent={canDelete ? () => open({ page: "recentDeletion", generation: status?.remote?.generation ?? 0 }) : undefined} />}
    </header>}
    {status?.pauseSaveWarning && <p className="panel-problem attention">
      <span role="alert">{status.pauseSaveWarning}</span>{" "}
      <button type="button" className="link" onClick={() => pause("retry_save")}>{common.retryPauseSave}</button>
    </p>}
    {pauseError && <p className="panel-problem attention" role="alert">{t.pauseError}</p>}
    {expired ? <section className="panel-activity">
      <button type="button" className="panel-current" onClick={() => open({ page: "backend" })}>
        <span className="attention">{common.pairingExpired}</span>
        <small data-prominent>{common.openBackend}</small>
      </button>
    </section> : <>
    <section className="panel-activity">
      {data.day && <div className="panel-today">
        <h2>{formatDayHeader(localDay(data.day), lang)}</h2>
        {overview && <p>{overview}</p>}
      </div>}
      <button type="button" className="panel-current" aria-label={current || empty || failed || data.currentError ? undefined : t.now}
        onClick={() => open({ page: "timeline" })}>
        {data.currentError && <small title={data.currentError} data-prominent={!current}>{current ? t.currentStale : t.currentError}</small>}
        {failed && <small data-prominent={!current}>{t.failed}</small>}
        {current ? <>
          <span className="panel-current-title">{current.title}</span>
          {current.description && <span className="panel-current-description">{current.description}</span>}
          <small className="panel-time">{current.times.length > 1 ? t.period(current.times[0], current.times[1]) : current.times[0]}</small>
        </> : empty ? <small data-prominent>{t.noCurrent}</small>
          : data.timeline === undefined && !data.currentError && <i className="panel-skeleton" aria-hidden />}
      </button>
      {!!spans.length && <div className="panel-hour">
        <div><strong>{t.hour}</strong><span className="panel-duration">
          {lang === "zh" && "活跃 "}<RollingNumber value={seconds >= 60 ? Math.floor(seconds / 60) * 60 : seconds}>{amount}</RollingNumber> {unit}{lang === "en" && " active"}
        </span></div>
        <div className="panel-intervals" aria-hidden>
          {spans.map(([start, end]) => <i key={start} style={{
            left: `${100 * (start - data.now + hour) / hour}%`, width: `${100 * (end - start) / hour}%`,
          }}>
            <ActivityCuts width={320 * (end - start) / hour} offset={320 * (start - data.now + hour) / hour} />
          </i>)}
        </div>
      </div>}
    </section>
    {data.recentError && <p className="panel-problem" title={data.recentError}>
      {data.recentAt && rows.length ? t.recentStale(formatTime(new Date(data.recentAt).toISOString(), lang)) : t.recentError}
    </p>}
    {data.recent?.length === 0 && !empty && !data.recentError && <p className="panel-empty">{t.empty}</p>}
    {!!rows.length && <ul className="panel-recent">
      {rows.map((row, index) => <li key={row.id}>
        <button type="button" onClick={() => open({ page: "record", id: row.id, date: row.date })}>
          <time>{row.time}</time><i aria-hidden style={{ "--recent-dot-opacity": index ? 0.86 - (index - 1) * 0.16 : 1 } as CSSProperties} />
          <span><strong>{row.title}</strong>{row.detail && <small>{row.detail}</small>}</span>
        </button>
      </li>)}
    </ul>}
    </>}
    <footer className="panel-footer">
      {!expired && data.pending > 0 && <button type="button" className="panel-confirm" onClick={() => open({ page: "pending" })}>
        <TrayIcon size={14} aria-hidden /> {t.confirm} <span className="panel-badge"><RollingNumber value={data.pending}>{data.pending}</RollingNumber></span>
      </button>}
      <button type="button" className="icon-button" aria-label={common.settings} title={common.settings}
        onClick={() => open({ page: "settings" })}><GearSixIcon size={16} aria-hidden /></button>
      <button type="button" className="icon-button" aria-label={t.open} title={t.open}
        onClick={() => open({ page: "timeline" })}><AppWindowIcon size={16} aria-hidden /></button>
    </footer>
  </>;
}

export default function PanelApp() {
  const root = useRef<HTMLElement>(null);
  const { status, setStatus, checked } = usePanelStatus();
  const data = usePanelReads(status);
  const lang = detectLang(status?.lang);
  const [pauseError, setPauseError] = useState(false);
  const ready = checked && (status?.hub.state !== "running" || !!data);
  const open = (target: WindowTarget) => {
    if (native) void invoke("panel_open_target", { target }).catch(console.error);
  };
  const pause = (action: RecordingPauseAction) => {
    setPauseError(false);
    void api.setRecordingPause(action).then(setStatus).catch(error => {
      if (error !== "recording_pause_save_failed") setPauseError(true);
    });
  };

  useLayoutEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.documentElement.classList.toggle("panel-webview", native);
    if (status?.newAppearanceDefault !== undefined) setInstallationAppearance(!status.newAppearanceDefault);
  }, [lang, status?.newAppearanceDefault]);

  useEffect(() => {
    const element = root.current;
    if (!native || !element || !ready) return;
    let last = 0;
    const report = () => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      if (height <= 0 || height === last) return;
      last = height;
      void invoke("panel_fit", { height }).catch(console.error);
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    report();
    return () => observer.disconnect();
  }, [ready]);

  const canDelete = canDeleteRecentRecords(status);
  const openMicrophoneSettings = () => { void api.openMicrophoneSettings().catch(console.error); };
  const unavailable = checked && status?.hub.state !== "running";
  const reason = status?.hub.state === "failed" ? status.hub.message : words(lang).connectionInterrupted;
  return <main ref={root} tabIndex={-1} className="tray-panel" onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape" && native) { event.preventDefault(); void invoke("panel_dismiss").catch(console.error); }
    if (event.key.toLowerCase() === "o" && event.ctrlKey) { event.preventDefault(); open({ page: "timeline" }); }
  }} onFocus={event => {
    if (event.target === root.current) root.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }}>
    <PanelContent {...{ lang, status, pause, open, canDelete, pauseError, openMicrophoneSettings }}
      data={data ?? { ...started(), ...(unavailable && { currentError: reason, recentError: reason }) }} />
  </main>;
}
