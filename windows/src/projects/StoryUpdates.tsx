import { signal, View, type Signal } from "nsh";
import { api } from "../api";
import type { TimelineDay, TimelinePage } from "../backendTypes";
import { rowEdge } from "../ui/layout";
import { DateHeading } from "../ui/DateHeading";
import { activityKey, groupTimelineDays } from "../localTimeline";
import { lang, location, revision, t } from "../session";
import { beingDeleted } from "../timeline/SegmentActions";
import { SegmentRow } from "../timeline/SegmentRow";
import { Failure, Hint, Loading, Stack } from "../ui/Controls";
import { read } from "../useResource";
import { projectWords } from "./words";

export async function history(id: string, signal: AbortSignal) {
  const days: TimelineDay[] = [];
  let cursor: string | null = null;
  const visited = new Set<string>();
  do {
    signal.throwIfAborted();
    const page: TimelinePage = await api.timeline({ thread_id: id }, cursor);
    days.push(...page.days);
    cursor = page.next_cursor;
    if (cursor && visited.has(cursor)) break;
    if (cursor) visited.add(cursor);
  } while (cursor);
  return groupTimelineDays(days, true);
}

export function StoryDays(p: {
  days: ReturnType<typeof groupTimelineDays>;
  nested?: boolean;
  disclosure?: Signal<string | undefined>;
}) {
  const open = p.disclosure ?? signal<string>();
  return (
    <Stack gap={p.nested ? 14 : 24}>
      <Each of={p.days} key={(entry) => entry.date}>
        {(entry) => (
          <Stack gap={0}>
            <DateHeading nested={p.nested} date={entry().date} open={() => location({ day: entry().date })} />
            <View style={{ marginHorizontal: -rowEdge, paddingTop: 4 }}>
              <Each
                of={entry().items.filter((row) => !beingDeleted(row, row.canonicalDate))}
                key={(item) => activityKey(item, item.canonicalDate)}
              >
                {(item) => (
                  <SegmentRow
                    item={item()}
                    date={item().canonicalDate}
                    localDate={entry().date}
                    open={open() === activityKey(item(), item().canonicalDate)}
                    toggle={() => {
                      const key = activityKey(item(), item().canonicalDate);
                      open.set(open() === key ? undefined : key);
                    }}
                    menu={() => [
                      {
                        label: t("在时间线查看", "Show on timeline"),
                        onSelect: () =>
                          location({
                            day: entry().date,
                            segment: item().id,
                            canonicalDay: item().canonicalDate,
                            segmentStart: item().t_start,
                          }),
                      },
                    ]}
                  />
                )}
              </Each>
            </View>
          </Stack>
        )}
      </Each>
    </Stack>
  );
}
export function StoryUpdates(p: { id: string }) {
  const story = read((signal) => history(p.id, signal), { key: () => p.id, revision });
  return (
    <Stack>
      <Failure error={story.error()} retry={story.reload} />
      {!story.value() && !story.error() ? <Loading text={projectWords(lang()).loadingStory} /> : null}
      {story.value()?.length ? (
        <StoryDays days={story.value()!} />
      ) : story.value() ? (
        <Hint>{projectWords(lang()).noStory}</Hint>
      ) : null}
    </Stack>
  );
}
