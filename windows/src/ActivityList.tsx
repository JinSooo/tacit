import { CaretDownIcon } from "@phosphor-icons/react";
import { ActivityRecords, type OpenRecord } from "./ActivityRecords";
import type { Project, TimelineItem } from "./backendTypes";
import { formatReadingDate, localDay } from "./dates";
import { formatTime, type Lang } from "./i18n";
import { segmentKey, type LocatedItem } from "./localTimeline";
import { useDisclosure } from "./ReaderState";
import { SourceIcons } from "./SourceIcons";
import { words } from "./words";

export function DayHeading({ day, lang, showWeekday = false }: { day: string; lang: Lang; showWeekday?: boolean }) {
  const date = localDay(day);
  const weekday = showWeekday ? new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { weekday: "long" }).format(date) : "";
  return <h2 className="day-heading"><time dateTime={day}>{formatReadingDate(date, lang)}{weekday && ` ${weekday}`}</time></h2>;
}

export function DayActivities({ scope, day, items, lang, projects, changed, openRecord, openTask, jump }: {
  scope: string; day: string; items: LocatedItem[]; lang: Lang; projects?: Project[];
  changed: () => void; openRecord: OpenRecord; openTask?: (id: string, changed: () => void) => void; jump?: (id: string) => void;
}) {
  const [expanded, setExpanded] = useDisclosure<string | undefined>(`activities:${scope}:${day}`, undefined);
  return <ol className="activities">
    {items.map(item => {
      const key = segmentKey(item.canonicalDate, item.id);
      return <ActivityRow key={key} item={item} lang={lang} open={expanded === key}
        project={projects?.find(project => project.id === item.project_id)?.name}
        toggle={() => setExpanded(expanded === key ? undefined : key)}>
        {expanded === key && <>
          <ActivityRecords day={item.canonicalDate} item={item} draft={false} lang={lang} changed={changed} openRecord={openRecord} aligned={!jump}
            taskHistory={openTask && item.thread_id ? () => openTask(item.thread_id!, changed) : undefined} />
          {jump && <div className="activity-jump"><button className="text-button" onClick={() => jump(item.id)}>{words(lang).openTimeline}</button></div>}
        </>}
      </ActivityRow>;
    })}
  </ol>;
}

export function ActivityRow({ item, draft = false, organizing = false, open, project, lang, toggle, children, rowRef }: {
  item: TimelineItem; draft?: boolean; organizing?: boolean; open: boolean; project?: string; lang: Lang; toggle: () => void; children?: React.ReactNode; rowRef?: React.Ref<HTMLButtonElement>;
}) {
  const t = words(lang);
  const title = draft && item.title_kind === "conversation" ? t.conversation : item.title;
  return <li className="activity" data-draft={draft} data-expanded={open}>
    <button ref={rowRef} className="activity-button" aria-expanded={open} onClick={toggle}>
      <span className="activity-time mono-numbers">{formatTime(item.t_start, lang)}{organizing && <i className="summarizing-indicator" role="status" aria-label={t.summarizing} title={t.summarizing} />}</span>
      <span className="activity-dot" aria-hidden />
      <span className="activity-text">
        <span className="activity-title">{title}</span>
        {(item.description || item.excerpt) && <span className="activity-description">{item.description || item.excerpt}</span>}
        <span className="activity-meta"><SourceIcons item={item} lang={lang} />{project && <span>{project}</span>}</span>
      </span>
      <CaretDownIcon className="activity-caret" size={14} aria-hidden />
    </button>
    {children}
  </li>;
}
