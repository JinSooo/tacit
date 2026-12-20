import { useCallback } from "react";
import { api } from "../api";
import { formatReadingDate, localDay, localDayBounds, shiftMonth, toDayKey } from "../dates";
import type { Lang } from "../i18n";
import { readLocalActiveDays } from "../localTimeline";
import { useResource } from "../useResource";
import { timelineWords } from "./words";

async function firstDayAfter(day: string, signal: AbortSignal) {
  const last = toDayKey().slice(0, 7);
  for (let month = day.slice(0, 7), read = 0; month <= last && read <= 12; month = shiftMonth(month, 1), read++) {
    const dates = await readLocalActiveDays(month, {
      readDay: api.day, readTimeZone: api.hubTimeZone, activeDays: api.activeDays, latestRecordDay: api.latestRecordDay, signal,
    });
    const found = dates.filter(date => date > day).sort()[0];
    if (found) return found;
  }
}

/** An empty day says where the records are: the closest earlier day, or the earliest one when this is before all of them. */
export function EmptyDaySteps({ day, lang, ready, go, addNote }: {
  day: string; lang: Lang; ready: boolean; go: (day: string) => void; addNote?: () => void;
}) {
  const t = timelineWords(lang);
  const find = useCallback(async (signal: AbortSignal) => {
    const earlier = await api.latestRecordDay(undefined, new Date(localDayBounds(day)[0] - 1).toISOString());
    if (earlier) return { day: earlier, earlier: true };
    const first = await firstDayAfter(day, signal);
    return first ? { day: first, earlier: false } : undefined;
  }, [day]);
  const nearest = useResource("nearest:" + day, find, 0, ready).data;
  return <p className="empty-day-steps">
    {nearest && <button type="button" className="link" onClick={() => go(nearest.day)}>
      {(nearest.earlier ? t.nearestEarlier : t.earliest)(formatReadingDate(localDay(nearest.day), lang))}</button>}
    {addNote && <button type="button" className="quiet" onClick={addNote}>{t.addNoteForDay}</button>}
  </p>;
}
