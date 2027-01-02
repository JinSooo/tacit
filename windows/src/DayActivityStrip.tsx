import { computed } from "nsh";
import { ActivityBand } from "../../packages/tacit-ui/components/ActivityBand";
import { palette as c } from "./appearance";
import { scaled } from "./ui/readingSize";
import { Label, Row } from "./ui/Controls";
import type { TimelineItem } from "./backendTypes";
import { localDayBounds } from "./dates";
import { formatTime, type Lang } from "./i18n";
import { activityPeriods } from "./day/presence";

export function DayActivityStrip(p: { day: string; items: TimelineItem[]; lang: Lang }) {
  const periods = computed(() => activityPeriods(p.day, p.items));
  const time = (ms: number) =>
    p.lang === "zh" && ms === localDayBounds(p.day)[1] ? "24:00" : formatTime(new Date(ms).toISOString(), p.lang);
  const description = () =>
    (p.lang === "zh" ? "当天已确认的活动时段，" : "Confirmed activity periods, ") +
    periods()
      .ranges.map(([a, b]) => time(a) + (p.lang === "zh" ? " 至 " : " to ") + time(b))
      .join(p.lang === "zh" ? "、" : ", ");
  return (
    <>
      {periods().ranges.length ? (
        <Row gap={12}>
          <Label size={scaled(13)} tone="muted" bold>
            {time(periods().from)}
          </Label>
          <ActivityBand
            periods={periods()}
            description={description()}
            accent={c().accent}
            line={c().line}
          />
          <Label size={scaled(13)} tone="muted" bold>
            {time(periods().to!)}
          </Label>
        </Row>
      ) : null}
    </>
  );
}
