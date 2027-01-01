import { View } from "nsh";
import { api } from "../api";
import { dayTitle, localDay, toDayKey } from "../dates";
import { readLocalTimeline } from "../localTimeline";
import { back, lang, location, offline, remote, revision } from "../session";
import { Button, Failure, Hint, Loading, Modal, Prose, Row, Space } from "../ui/Controls";
import { palette as c } from "../appearance";
import { read } from "../useResource";
import { weekLine, overviewText, weekDays } from "./week";
import { timelineWords } from "./words";

export function WeekReview(p: { day: string }) {
  const l = timelineWords(lang());
  const week = read(
    async (signal) => {
      const days = [];
      let partial = false;
      for (const date of weekDays(p.day, toDayKey())) {
        try {
          const data = await readLocalTimeline(date, {
            readDay: api.day,
            readTimeZone: api.hubTimeZone,
            signal,
            remote: remote(),
            offline: offline(),
          });
          const items =
            data?.rows.toReversed().filter(({ draft, item }) => !draft && !item.quiet && item.kind !== "focus") ?? [];
          const text = weekLine(
            data && overviewText(data.overview, data.overviewLines, lang()),
            items.map(({ item }) => item.title),
          );
          if (text) days.push({ day: date, text });
        } catch (error) {
          signal.throwIfAborted();
          partial = true;
        }
      }
      return { days, partial };
    },
    { key: () => p.day, revision, interval: 30000 },
  );
  return (
    <Modal
      id="week"
      title={l.weekTitle}
      close={back}
      width={640}
      footer={
        <Row>
          <Space />
          <Button label={l.done} onPress={back} />
        </Row>
      }
    >
      <Failure error={week.error()} retry={week.reload} />
      {!week.value() ? (
        <Loading />
      ) : week.value()?.partial ? (
        <Hint>{l.weekPartial}</Hint>
      ) : !week.value()?.days.length ? (
        <Hint>{l.weekEmpty}</Hint>
      ) : null}
      <Each of={week.value()?.days ?? []} key={(d) => d.day}>
        {(d) => (
          <View
            role="button"
            focusable
            onPress={() => location({ day: d().day })}
            style={{ padding: 9, gap: 6, borderRadius: 6 }}
            hoverStyle={{ backgroundColor: c().hover }}
          >
            <Hint>{dayTitle(localDay(d().day), lang())}</Hint>
            <Prose>{d().text}</Prose>
          </View>
        )}
      </Each>
    </Modal>
  );
}
