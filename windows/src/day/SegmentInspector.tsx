import { computed, Scroll } from "nsh";
import { durationText } from "../ActivityRecords";
import { formatReadingDate } from "../dates";
import { activityKey, type LocatedItem } from "../localTimeline";
import { generation, lang, select } from "../session";
import { SourceIcon } from "../SourceIcons";
import { sourceLabel } from "../sources";
import { listedText } from "../timeline/rows";
import { beingDeleted, SegmentActionRow } from "../timeline/SegmentActions";
import { segmentTarget } from "../timeline/segmentTarget";
import { Button, Hint, Label, Prose, Row, Stack } from "../ui/Controls";
import { words } from "../words";
import { timeRange, windowsIn, type Block } from "./model";
import { dayWords } from "./words";

export function SegmentInspector(p: { block: Block; reviewed: LocatedItem[] }) {
  const memberIds = computed(() => new Set(p.block.records.map((r) => r.id)));
  const related = computed(() =>
    p.reviewed.filter((a) => !beingDeleted(a, a.canonicalDate) && a.record_ids?.some((id) => memberIds().has(id))),
  );
  const l = dayWords(lang());
  const project = () => p.block.thread?.project_name;
  const projectId = () => p.block.thread?.project_id;
  const state = () => l.status[p.block.thread?.status ?? ""];
  const subtitle = () => !p.block.thread && !related().length && windowsIn(p.block, lang(), 6);
  return (
    <Scroll
      testID="activity-inspector"
      style={{ flex: 1 }}
      contentStyle={{ gap: 17, paddingRight: 12, paddingBottom: 52 }}
    >
      <Row wrap>
        <Each of={p.block.apps.slice(0, 3)}>{(app) => <SourceIcon app={app()} size={27} lang={lang()} />}</Each>
        {project() && projectId() ? (
          <Button kind="link" label={project()!} onPress={() => select({ page: "project", id: projectId()! })} />
        ) : project() ? (
          <Hint>{project()}</Hint>
        ) : null}
        {state() ? <Hint>{state()}</Hint> : null}
      </Row>
      <Row wrap>
        <Hint>{formatReadingDate(new Date(p.block.start), lang())}</Hint>
        <Hint>{timeRange(p.block.start, p.block.end, lang())}</Hint>
        {p.block.seconds >= 60 ? <Hint>{l.activeTime(durationText(p.block.seconds * 1000, lang()))}</Hint> : null}
      </Row>
      {subtitle() ? <Prose>{subtitle()}</Prose> : null}
      <Each of={related()} key={(item) => activityKey(item, item.canonicalDate)}>
        {(item) => {
          const text = computed(() => listedText(item(), false, lang()));
          const target = computed(() => segmentTarget(item(), item().canonicalDate, generation()));
          return (
            <Stack gap={7}>
              {text().title !== p.block.title ? (
                <Prose size={17} bold>
                  {text().title}
                </Prose>
              ) : null}
              {text().description ? <Prose>{text().description}</Prose> : null}
              <SegmentActionRow thread={item().thread_id ?? undefined} target={target()} />
            </Stack>
          );
        }}
      </Each>
      {p.block.apps.length > 1 ? (
        <Stack>
          <Label bold>{words(lang()).app}</Label>
          <Each of={p.block.apps}>
            {(app) => (
              <Row>
                <SourceIcon app={app()} size={18} lang={lang()} />
                <Label lines={2} flex={1}>
                  {sourceLabel(app(), lang())}
                </Label>
                <Hint>{app().seconds >= 60 ? durationText(app().seconds * 1000, lang()) : l.count(app().records)}</Hint>
              </Row>
            )}
          </Each>
        </Stack>
      ) : null}
    </Scroll>
  );
}
