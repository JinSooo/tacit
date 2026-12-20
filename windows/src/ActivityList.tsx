import type { OpenRecord } from "./ActivityRecords";
import type { Project } from "./backendTypes";
import { formatReadingDate, localDay } from "./dates";
import type { Lang } from "./i18n";
import { activityKey, type LocatedItem } from "./localTimeline";
import { useDisclosure } from "./ReaderState";
import { SegmentMenuItems, useSegmentActions } from "./timeline/SegmentActions";
import { SegmentRecords } from "./timeline/SegmentRecords";
import { SegmentRow } from "./timeline/SegmentRow";
import { words } from "./words";

export function DayHeading({ day, lang }: { day: string; lang: Lang }) {
  const date = localDay(day);
  const weekday = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { weekday: "long" }).format(date);
  return <h2 className="day-heading"><time dateTime={day}>{formatReadingDate(date, lang)} <span>{weekday}</span></time></h2>;
}

/** One day's segments outside the timeline: in a project, a task's history or a week. */
export function DayActivities({ scope, day, items, lang, projects, changed, openRecord, openTask, jump }: {
  scope: string; day: string; items: LocatedItem[]; lang: Lang; projects?: Project[];
  changed: () => void; openRecord: OpenRecord; openTask?: (id: string, changed: () => void) => void; jump?: (id: string) => void;
}) {
  const [expanded, setExpanded] = useDisclosure<string | undefined>(`activities:${scope}:${day}`, undefined);
  const actions = useSegmentActions();
  return <ol className="activities">
    {items.filter(item => !actions.hidden(item, item.canonicalDate)).map(item => {
      const key = activityKey(item, item.canonicalDate), open = expanded === key;
      const target = actions.offer(item, item.canonicalDate);
      const story = openTask && item.thread_id ? () => openTask(item.thread_id!, changed) : undefined;
      return <SegmentRow key={key} item={item} day={day} lang={lang} open={open} dim={!!item.quiet}
        project={projects?.find(project => project.id === item.project_id)?.name}
        menu={(target || story) && <SegmentMenuItems target={target} story={story} lang={lang} />}
        toggle={() => setExpanded(open ? undefined : key)}>
        {open && <SegmentRecords item={item} day={day} date={item.canonicalDate} lang={lang} changed={changed} openRecord={openRecord} story={story}
          extra={jump && <button type="button" className="link" onClick={() => jump(item.id)}>{words(lang).openTimeline}</button>} />}
      </SegmentRow>;
    })}
  </ol>;
}
