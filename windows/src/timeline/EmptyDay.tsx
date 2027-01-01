import { api } from "../api";
import { readLocalActiveDays } from "../localTimeline";
import { formatReadingDate, localDay, localDayBounds, shiftMonth, toDayKey } from "../dates";
import { canManage, day, detailed, lang, offline, remote, push, ready, revision, t } from "../session";
import { Button, Failure, Loading, Prose, Row, Stack } from "../ui/Controls";
import { read } from "../useResource";
import { selectDate } from "./Calendar";
import { timelineWords } from "./words";

async function firstDayAfter(date: string, signal: AbortSignal) {
  const last = toDayKey().slice(0, 7);
  for (let month = date.slice(0, 7), n = 0; month <= last && n <= 12; month = shiftMonth(month, 1), n++) {
    signal.throwIfAborted();
    const dates = await readLocalActiveDays(month, {
      readDay: api.day,
      readTimeZone: api.hubTimeZone,
      activeDays: api.activeDays,
      latestRecordDay: api.latestRecordDay,
      remote: remote(),
      offline: offline(),
      signal,
    });
    const first = dates.filter((v) => v > date).sort()[0];
    if (first) return first;
  }
}

export function EmptyDay(p: { organizing?: boolean }) {
  const l = timelineWords(lang());
  const presence = read(
    async (signal) => {
      const [from, to] = localDayBounds(day());
      const has = !!(await api.latestRecordDay(new Date(from).toISOString(), new Date(to - 1).toISOString()));
      signal.throwIfAborted();
      const earlier = has ? null : await api.latestRecordDay(undefined, new Date(from - 1).toISOString());
      return { has, earlier };
    },
    { key: day, revision, interval: 20000, enabled: () => ready() && !offline() },
  );
  const later = read((signal) => firstDayAfter(day(), signal), {
    key: day,
    revision,
    enabled: () =>
      ready() &&
      !offline() &&
      day() < toDayKey() &&
      !!presence.value() &&
      !presence.value()?.has &&
      !presence.value()?.earlier,
  });
  return (
    <Stack gap={10}>
      <Failure error={presence.error()} retry={presence.reload} fallback={l.recordsFailed} />
      {presence.busy() && !presence.value() ? (
        <Loading />
      ) : !presence.error() ? (
        <Prose tone="muted">{p.organizing ? l.summarizing : presence.value()?.has ? l.recordsOnly : l.empty}</Prose>
      ) : null}
      <Row wrap gap={6} style={{ marginLeft: -6 }}>
        {presence.value()?.has ? (
          <Button kind="link" label={t("查看原始记录", "Show originals")} onPress={() => detailed.set(true)} />
        ) : null}
        {presence.value()?.earlier ? (
          <Button
            kind="link"
            id="previous-active-day"
            label={l.nearestEarlier(formatReadingDate(localDay(presence.value()!.earlier!), lang()))}
            onPress={() => selectDate(presence.value()!.earlier!)}
          />
        ) : null}
        {later.value() ? (
          <Button
            kind="link"
            id="next-active-day"
            label={l.earliest(formatReadingDate(localDay(later.value()!), lang()))}
            onPress={() => selectDate(later.value()!)}
          />
        ) : null}
        {canManage() ? (
          <Button kind="quiet" label={l.addNoteForDay} onPress={() => push({ page: "note", day: day() })} />
        ) : null}
      </Row>
    </Stack>
  );
}
