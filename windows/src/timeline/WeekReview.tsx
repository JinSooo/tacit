import { useCallback } from "react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { dayTitle, localDay } from "../dates";
import type { Lang } from "../i18n";
import { readLocalTimeline } from "../localTimeline";
import { Loading } from "../ui/States";
import { useResource } from "../useResource";
import { overviewText, weekDays, weekLine } from "./week";
import { timelineWords } from "./words";

/** The week around a day, one line each. A day leads to its timeline. */
export function WeekReview({ day, today, lang, remote, offline, close, pick }: {
  day: string; today: string; lang: Lang; remote?: boolean; offline?: boolean; close: () => void; pick: (day: string) => void;
}) {
  const t = timelineWords(lang);
  const load = useCallback(async (signal: AbortSignal) => {
    const days: { day: string; text: string }[] = [];
    let partial = false;
    for (const date of weekDays(day, today)) {
      try {
        const view = await readLocalTimeline(date, { readDay: api.day, readTimeZone: api.hubTimeZone, signal, remote, offline });
        const items = view?.rows.toReversed().filter(({ draft, item }) => !draft && !item.quiet && item.kind !== "focus") ?? [];
        const text = weekLine(view && overviewText(view.overview, view.overviewLines, lang), items.map(({ item }) => item.title));
        if (text) days.push({ day: date, text });
      } catch (failure) {
        if (signal.aborted) throw failure;
        partial = true;
      }
    }
    return { days, partial };
  }, [day, today, remote, offline, lang]);
  const { data } = useResource(`week:${day}`, load, 30_000);
  return <ConfirmDialog title={t.weekTitle} close={close}>
    <div className="week">
      {!data ? <Loading lang={lang} /> : data.partial ? <p className="muted" role="status">{t.weekPartial}</p>
        : !data.days.length && <p className="muted" role="status">{t.weekEmpty}</p>}
      {data?.days.map(entry => <button type="button" key={entry.day} onClick={() => { close(); pick(entry.day); }}>
        <small>{dayTitle(localDay(entry.day), lang)}</small>{entry.text}
      </button>)}
    </div>
    <div className="dialog-actions"><button type="button" className="button" autoFocus onClick={close}>{t.done}</button></div>
  </ConfirmDialog>;
}
