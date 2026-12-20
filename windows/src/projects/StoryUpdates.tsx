import { useCallback, useEffect, useState } from "react";
import { DayActivities, DayHeading } from "../ActivityList";
import type { OpenRecord } from "../ActivityRecords";
import { api } from "../api";
import type { TimelineDay, TimelinePage } from "../backendTypes";
import { EmptyNote, EmptyPage, Loading, LoadFailed } from "../ui/States";
import { requestErrorMessage } from "../words";
import { projectWords } from "./words";
import type { Lang } from "../i18n";
import { activityKey, groupTimelineDays } from "../localTimeline";
import { useResource } from "../useResource";

async function history(id: string, signal: AbortSignal) {
  const days: TimelineDay[] = [];
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const page: TimelinePage = await api.timeline({ thread_id: id }, cursor);
    days.push(...page.days);
    cursor = page.next_cursor;
  } while (cursor);
  return groupTimelineDays(days, true);
}

export function StoryUpdates({ id, lang, version = 0, changed, openRecord, shown, standalone = false }: {
  id: string; lang: Lang; version?: number; changed: () => void; openRecord: OpenRecord;
  /** Reports which segments this story lists, so a page can avoid listing them a second time. */
  standalone?: boolean;
  shown?: (keys: ReadonlySet<string>) => void;
}) {
  const t = projectWords(lang);
  const [revision, setRevision] = useState(0);
  const load = useCallback((signal: AbortSignal) => history(id, signal), [id]);
  const { data, error } = useResource(id + ":" + (revision + version), load);
  useEffect(() => {
    if (!shown) return;
    shown(new Set((error ? [] : data ?? []).flatMap(day => day.items.map(item => activityKey(item, item.canonicalDate)))));
    return () => shown(new Set());
  }, [data, error, shown]);
  if (error) return <LoadFailed lang={lang} retry={() => setRevision(n => n + 1)}>{requestErrorMessage(error, lang)}</LoadFailed>;
  if (!data) return <Loading lang={lang} label={t.loadingStory} />;
  if (!data.length) return standalone ? <EmptyPage>{t.noStory}</EmptyPage> : <EmptyNote>{t.noStory}</EmptyNote>;
  return <div className="story-updates">
    {data.map(day => <section className="grouped-activities" key={day.date}>
      <DayHeading day={day.date} lang={lang} />
      <DayActivities scope={"story:" + id} day={day.date} items={day.items} lang={lang} openRecord={openRecord} changed={() => {
        setRevision(n => n + 1);
        changed();
      }} />
    </section>)}
  </div>;
}
