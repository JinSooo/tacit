import { useCallback, useEffect, useState } from "react";
import { DayActivities, DayHeading } from "./ActivityList";
import type { OpenRecord } from "./ActivityRecords";
import { api } from "./api";
import type { TimelineDay, TimelinePage } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { segmentKey } from "./projectPaging";
import { useResource } from "./useResource";
import { words } from "./words";

async function history(id: string, signal: AbortSignal) {
  const days: TimelineDay[] = [];
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const page: TimelinePage = await api.timeline({ thread_id: id }, cursor);
    days.push(...page.days);
    cursor = page.next_cursor;
  } while (cursor);
  return days.reverse().map(day => ({ ...day, items: [...day.items].reverse() }));
}

export function StoryUpdates({ id, lang, version = 0, changed, openRecord, shown }: {
  id: string; lang: Lang; version?: number; changed: () => void; openRecord: OpenRecord;
  /** Reports which segments this story lists, so a page can avoid listing them a second time. */
  shown?: (keys: ReadonlySet<string>) => void;
}) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const load = useCallback((signal: AbortSignal) => history(id, signal), [id]);
  const { data, error } = useResource(id + ":" + (revision + version), load);
  useEffect(() => {
    if (!shown) return;
    shown(new Set((data ?? []).flatMap(day => day.items.map(item => segmentKey(day.date, item.id)))));
    return () => shown(new Set());
  }, [data, shown]);
  if (error) return <p role="alert" className="attention">{t.couldNotFinish}</p>;
  if (!data) return <DelayedMessage text={t.loadTimeline} />;
  if (!data.length) return <p className="muted">{t.noTaskHistory}</p>;
  return <div className="story-updates">
    {data.map(day => <section className="grouped-activities" key={day.date}>
      <DayHeading day={day.date} lang={lang} showWeekday={lang === "zh"} />
      <DayActivities scope={"story:" + id} day={day.date} items={day.items} lang={lang} openRecord={openRecord} changed={() => {
        setRevision(n => n + 1);
        changed();
      }} />
    </section>)}
  </div>;
}
