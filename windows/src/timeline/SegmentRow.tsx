import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import type { TimelineItem } from "../backendTypes";
import type { Lang } from "../i18n";
import { SourceIcons } from "../SourceIcons";
import { InkSpecks } from "../ui/EnsoMark";
import { useContextMenu } from "../ui/Menu";
import { FrontPage } from "../ui/Toolbar";
import { words } from "../words";
import { localDayBounds } from "../dates";
import { lastActivity, type ReadingGroup } from "./reading";
import { clockOn, listedText, readingTimes, segmentTimes } from "./rows";
import { timelineWords } from "./words";

/** Start above end, the digits aligned at the left so that a time is found by scanning down the edge. */
export function TimeColumn({ times, children }: { times: string[]; children?: ReactNode }) {
  return <span className="activity-time">{times.map((time, index) => <span key={index}>{time}</span>)}{children}</span>;
}

type RecordingLabel = { source: string; duration?: string };
export const InlineRecordingLabel = createContext<((label?: RecordingLabel) => void) | undefined>(undefined);

export function SegmentRow({ item, day, lang, draft = false, dim = false, organizing = false, open, project, toggle, menu, hint, children, rowRef, title, description, member = false, compact = false }: {
  item: TimelineItem; day: string; lang: Lang; draft?: boolean; dim?: boolean; organizing?: boolean; open: boolean; project?: string;
  toggle: () => void; children?: ReactNode; rowRef?: Ref<HTMLButtonElement>; hint?: ReactNode;
  /** Items of the right-click menu. Left out where the segment cannot be changed. */
  menu?: ReactNode;
  /** The same text with the searched words marked. */
  title?: ReactNode; description?: ReactNode; compact?: boolean; member?: boolean;
}) {
  const listed = listedText(item, draft, lang);
  const context = useContextMenu(listed.title);
  const [recording, setRecording] = useState<RecordingLabel>();
  const [polish, setPolish] = useState<typeof listed>();
  const finish = useCallback(() => setPolish(undefined), []);
  const front = useContext(FrontPage);
  const row = useRef<HTMLLIElement>(null);
  const previous = useRef({ listed, draft, day });
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { listed, draft, day };
    if (!front || draft || old.day !== day) setPolish(undefined);
    else if (old.draft && old.day === day && row.current && inViewport(row.current)) setPolish(old.listed);
  }, [day, draft, front, listed.title, listed.description]);
  useFinishInkWhenHidden(row, Boolean(polish), finish);

  const times = compact ? readingTimes(Date.parse(item.t_start), lastActivity(item), lang, !member && !open) : segmentTimes(item, day, lang);
  return <li data-member={member || undefined} ref={row} className="activity" data-polish={polish ? "" : undefined} data-draft={draft} data-expanded={open} data-dim={dim} data-focus={item.kind === "focus"}>
    <button ref={rowRef} type="button" className="activity-button" aria-expanded={open} data-preview={compact && !member && !open || undefined} onClick={toggle}
      aria-description={open ? words(lang).collapseOriginalRecords : words(lang).expandOriginalRecords}
      onContextMenu={event => { if (menu) context.open(event, menu); }}>
      <TimeColumn times={times} />
      <span className="activity-text">
        <span className="activity-head">
          <span className="activity-title ink-text">
            {polish && <span aria-hidden className="ink-previous">{polish.title}</span>}
            <span className="ink-current">{title ?? listed.title}</span>
          </span>
          <span className="activity-meta">
            {organizing && <i className="summarizing-indicator" role="status" aria-label={timelineWords(lang).summarizing} title={timelineWords(lang).summarizing} />}
            {project && <span className="activity-project" title={project}>{project}</span>}
            {open && recording ? <span className="activity-recording">
              {recording.duration && recording.source}
              <span className="recording-detail">
                {recording.duration ? ` · ${recording.duration}` : recording.source}
                <SourceIcons item={item} lang={lang} decorative />
              </span>
            </span> : <SourceIcons item={item} lang={lang} />}
          </span>
        </span>
        {(listed.description || polish?.description) && <span className="activity-description ink-text">
          {polish?.description && <span className="ink-previous" aria-hidden>{polish.description}</span>}
          <span className="ink-current">{description ?? listed.description}</span>
        </span>}
      </span>
      <CaretDownIcon className="activity-caret" size={12} aria-hidden />
    </button>
    <i className="activity-dot" aria-hidden onAnimationEnd={event => {
      if (event.animationName === "ink-dot" || event.animationName === "ink-dot-reduced") setPolish(undefined);
    }}>{polish && <InkSpecks />}</i>
    {!open && hint}
    <InlineRecordingLabel.Provider value={setRecording}>{children}</InlineRecordingLabel.Provider>
    {context.menu}
  </li>;
}

/** The disclosure is only a preview. Record actions stay on the original segments. */
export function FoldRow({ group, day, count, lang, open, toggle }: {
  group?: ReadingGroup; day: string; count: number; lang: Lang; open: boolean; toggle: () => void;
}) {
  const t = timelineWords(lang);
  const continued = !!group && group.start < localDayBounds(day)[0];
  const preview = group && listedText(group.latest.item, group.latest.draft, lang);
  const times = !group ? [] : continued ? [clockOn(day, group.lastActivity, lang)] : readingTimes(group.start, group.lastActivity, lang, true);
  return <li className={group ? "activity activity-group" : "activity activity-fold"} data-expanded={open} data-continued={continued}>
    <button type="button" className="activity-button" aria-expanded={open}
      aria-description={group ? undefined : t.quietHint(count, open)} onClick={toggle}>
      <TimeColumn times={times} />
      {count > 1 && <i className="paper-stack" aria-hidden />}
      <span className="activity-text">{preview ? <>
        <span className="activity-head">
          <span className="activity-title">{preview.title}</span>
          <span className="activity-meta">{continued ? t.continued : t.parts(count)}</span>
        </span>
        {!continued && !open && preview.description && <span className="activity-description">{preview.description}</span>}
      </> : t.quiet(count)}</span>
      <CaretDownIcon className="activity-caret" size={12} aria-hidden />
    </button>
  </li>;
}

export function inViewport(element: HTMLElement) {
  const bounds = element.getBoundingClientRect();
  const viewport = element.closest(".reader-layer")?.getBoundingClientRect();
  return document.visibilityState !== "hidden" && bounds.bottom >= (viewport?.top ?? 0) && bounds.top <= (viewport?.bottom ?? window.innerHeight);
}

export function useFinishInkWhenHidden(ref: RefObject<HTMLElement | null>, active: boolean, finish: () => void) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      if (entries.some(entry => !entry.isIntersecting)) finish();
    });
    const visibility = () => { if (document.hidden) finish(); };
    observer?.observe(element);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [ref, active, finish]);
}

export const privateMark = (lang: Lang) => <span className="private-mark" title={words(lang).privateRecordHelp}>{timelineWords(lang).private}</span>;
