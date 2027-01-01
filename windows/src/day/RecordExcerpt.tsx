import { computed, View } from "nsh";
import { RecordBadges, readingText } from "../ActivityRecords";
import { api } from "../api";
import { formatTime } from "../i18n";
import { lang, revision } from "../session";
import { Failure, Hint, Label, Prose, Row, Stack } from "../ui/Controls";
import { read } from "../useResource";
import { chatSpeaker, recordTitle } from "./model";
import type { DayRow } from "./listRows";

export function RecordExcerpt(p: { row: Extract<DayRow, { kind: "message" }> }) {
  const target = () => p.row.record;
  const data = read(() => api.record(target().id), { key: () => target().id, revision });
  const speaker = computed(() => chatSpeaker(target(), lang()));
  const body = computed(() => {
    const message = data.value();
    return (message && readingText(message, lang())) || recordTitle(target(), lang());
  });
  return (
    <Stack gap={5} flex={1}>
      {p.row.room ? <Label bold>{p.row.room}</Label> : null}
      <Row gap={12} style={{ alignItems: "flex-start" }}>
        <View style={{ width: lang() === "zh" ? 50 : 76, paddingTop: 4 }}>
          {p.row.repeated ? null : <Hint>{formatTime(target().t_start, lang())}</Hint>}
        </View>
        <View style={{ flex: 1 }}>
          <Prose lines={6}>
            {speaker().name ? (
              <Label size={14} bold tone={speaker().me ? "accent" : "ink"}>
                {speaker().name + "  "}
              </Label>
            ) : null}
            {body()}
          </Prose>
        </View>
        <RecordBadges records={[target()]} />
      </Row>
      <Failure error={data.error()} retry={data.reload} />
    </Stack>
  );
}
