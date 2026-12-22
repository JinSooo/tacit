import type { ReactNode } from "react";
import { GearSixIcon, PauseCircleIcon, PlayIcon } from "@phosphor-icons/react";
import { MenuButton, MenuHeading, MenuItem, MenuSeparator } from "./ui/Menu";
import type { StatusSnapshot } from "./backendTypes";
import { captureConnectionInterrupted, captureStatus } from "./captureStatus";
import type { Lang } from "./i18n";
import type { RecordingPauseAction } from "./settingsTypes";
import { ReadsToday } from "./ReadsToday";
import { settingsWords, words } from "./words";

export interface CaptureActions {
  snapshot?: StatusSnapshot;
  connectionInterrupted?: boolean;
  pause: (action: RecordingPauseAction) => void;
  /** Only where this computer may delete records. */
  deleteRecent?: () => void;
}

/** What the toolbar says while the sidebar is hidden. Nothing as long as recording works. */
export function captureNotice({ snapshot, connectionInterrupted }: CaptureActions, lang: Lang) {
  if (snapshot?.pauseSaveWarning) return { text: words(lang).pauseSaveFailed, attention: true };
  const state = snapshot && captureStatus(snapshot, lang);
  return state && (!state.recording || state.attention || snapshot.delivery.issue)
    ? { text: state.title, attention: state.attention }
    : captureConnectionInterrupted(snapshot, connectionInterrupted) ? { text: words(lang).connectionInterrupted, attention: true } : undefined;
}

export function CaptureMenu({ snapshot, pause, deleteRecent, lang, label, icon, className }: CaptureActions & {
  lang: Lang; label: string; icon: ReactNode; className?: string;
}) {
  const t = words(lang), s = settingsWords(lang);
  const canPause = snapshot && captureStatus(snapshot, lang).sources > 0;
  const warning = snapshot?.pauseSaveWarning;
  if (!snapshot?.paused && !canPause && !deleteRecent && !warning) return <span className={className}>{icon}</span>;
  return <MenuButton label={label} icon={icon} align="start" className={className}>
    {warning && <>
      <MenuHeading>{warning}</MenuHeading>
      <MenuItem onSelect={() => pause("retry_save")}>{t.retryPauseSave}</MenuItem>
    </>}
    {snapshot?.paused ? <MenuItem onSelect={() => pause("resume")}>{t.resume}</MenuItem> : canPause && <>
      <MenuItem onSelect={() => pause("hour")}>{s.pauseHour}</MenuItem>
      <MenuItem onSelect={() => pause("tomorrow")}>{s.pauseTomorrow}</MenuItem>
    </>}
    {deleteRecent && <>{(snapshot?.paused || canPause || warning) && <MenuSeparator />}<MenuItem danger onSelect={deleteRecent}>{t.deleteRecent}</MenuItem></>}
  </MenuButton>;
}

/** Bottom of the sidebar: what is being recorded, how often AI tools looked today, pause and settings. */
export function CaptureFooter({ lang, returnLabel, openSettings, readsToday, readsScope = "", openReads, ...capture }: CaptureActions & {
  lang: Lang; returnLabel?: string; openSettings: () => void; readsToday?: number; readsScope?: string; openReads: () => void;
}) {
  const t = words(lang);
  const { snapshot, pause } = capture;
  const state = snapshot && captureStatus(snapshot, lang);
  const detail = state && (state.detail ?? (!state.sources && !snapshot.paused ? t.allSourcesOff : undefined));
  return <div className="sidebar-footer">
    {state && <div className="capture-status">
      <i aria-hidden className={state.recording ? "recording-dot active" : "recording-dot"} />
      <span>{state.title}</span>
      {snapshot?.paused
        ? <button type="button" className="icon-button resume" title={t.resume} aria-label={t.resume} onClick={() => pause("resume")}><PlayIcon size={16} aria-hidden /></button>
        : state.recording && <CaptureMenu {...capture} lang={lang} label={t.pause} icon={<PauseCircleIcon size={18} aria-hidden />} className="icon-button" />}
      <button type="button" className="icon-button settings-entry" title={returnLabel ?? t.settings} aria-label={returnLabel ?? t.settings}
        aria-pressed={!!returnLabel} onClick={openSettings}><GearSixIcon size={16} aria-hidden /></button>
      {detail ? <small className={state.attention ? "attention" : undefined}>{detail}</small>
        : state.settled && !!readsToday && <ReadsToday count={readsToday} scope={readsScope} lang={lang} className="reads-today" open={openReads} />}
      {snapshot?.pauseSaveWarning && <small className="attention">
        <span role="alert">{snapshot.pauseSaveWarning}</span>{" "}
        <button type="button" className="link" onClick={() => pause("retry_save")}>{t.retryPauseSave}</button>
      </small>}
    </div>}
  </div>;
}
