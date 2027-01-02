import { computed, effect, signal, untracked, View } from "nsh";
import { api } from "../api";
import type { Project, TaskSummary } from "../backendTypes";
import { formatDateTime } from "../dates";
import { activityKey, groupTimelineDays } from "../localTimeline";
import { canManage, canQuote, collapsed, lang, projectPosition, ready, push, revision, t } from "../session";
import { searchSourceName } from "../sources";
import { Button, Failure, Group, Hint, Label, Loading, More, ToolbarGroup, Page, Prose, ReadingLead, Setting, Stack } from "../ui/Controls";
import { read } from "../useResource";
import { projectMenu } from "./ProjectActions";
import { ProjectTask } from "./ProjectTask";
import { history, StoryDays } from "./StoryUpdates";
import { withoutShown } from "./projectPaging";
import { projectProgress } from "./progress";
import { usePageTools } from "../ui/pageTools";
import { scaled } from "../ui/readingSize";
import { compactHeight } from "../ui/layout";
import { projectWords } from "./words";

export function ProjectPage(p: { id: string; projects: Project[] }) {
  const l = projectWords(lang()),
    data = computed(() => p.projects.find((project) => project.id === p.id));
  const place = projectPosition(p.id),
    active = place.active;
  const tasks = read(() => api.projectContext(p.id), {
    key: () => p.id + "/" + revision(),
    enabled: ready,
    interval: 30000,
  });
  const evidence = read(() => api.projectEvidence(p.id), {
    key: () => p.id,
    enabled: canQuote,
    revision,
    interval: 30000,
  });
  const adjusted = signal(new Map<string, { row: TaskSummary; index: number }>());
  effect(() => {
    const rows = tasks.value();
    if (!rows || tasks.error()) return;
    untracked(() => {
      const ids = new Set(rows.map((row) => row.id));
      if (active() && !ids.has(active()!)) active.set(undefined);
      const changes = new Map(adjusted());
      for (const [key, { row }] of changes) if (row.status === "active" && ids.has(key)) changes.delete(key);
      if (changes.size !== adjusted().size) adjusted.set(changes);
    });
  });
  const list = computed(() => {
    const all = [...(tasks.value() ?? [])];
    for (const { row, index } of [...adjusted().values()].sort((a, b) => a.index - b.index)) {
      const current = all.findIndex((value) => value.id === row.id);
      if (current >= 0) all.splice(current, 1);
      all.splice(index, 0, row);
    }
    return all;
  });
  const progress = projectProgress(p.id, place);
  const story = read((signal) => history(active()!, signal), {
    key: () => active() ?? "",
    enabled: () => ready() && !!active(),
    revision,
    interval: 180000,
  });
  const days = computed(() => {
    const shown = new Set(story.value()?.flatMap((d) => d.items.map((i) => activityKey(i, i.canonicalDate))) ?? []);
    return groupTimelineDays(withoutShown(progress.page()?.days ?? [], shown));
  });
  usePageTools({
    trailing: () =>
      canManage() && data() ? <ToolbarGroup><More id="project-menu" items={() => projectMenu(data()!, p.projects)} /></ToolbarGroup> : null,
  });
  return (
    <Page id={"project-" + p.id} gap={compactHeight() ? 24 : 32}>
      {collapsed() || data()?.brief ? (
        <View style={{ gap: 12, maxWidth: 612 }}>
          {collapsed() ? (
            <Prose size={22} bold>
              {data()?.name ?? t("项目", "Project")}
            </Prose>
          ) : null}
          {data()?.brief ? (
            <ReadingLead text={data()!.brief!} />
          ) : null}
        </View>
      ) : null}
      <Failure error={evidence.error()} retry={evidence.reload} />
      {canQuote() && evidence.value()?.length ? (
        <Group title={l.pendingEvidence}>
          <Each of={evidence.value() ?? []} key={(r) => r.id}>
            {(r) => (
              <Setting
                title={searchSourceName(r().source, lang())}
                detail={formatDateTime(r().t_start, lang())}
                onPress={() => push({ page: "record", id: r().id, project: p.id, origin: "project-evidence" })}
              />
            )}
          </Each>
        </Group>
      ) : null}
      {tasks.value() && !list().length && progress.page() && !days().length && !tasks.error() && !progress.error() ? (
        <Hint>{l.empty}</Hint>
      ) : (
        <>
          <Stack gap={8}>
            <Label bold size={scaled(12)} tone="muted">
              {l.inProgress}
            </Label>
            <Failure error={tasks.error()} retry={tasks.reload} />
            {!tasks.value() && !tasks.error() ? <Loading text={l.loadingTasks} /> : null}
            {tasks.value() && !list().length ? <Hint>{l.noTasks}</Hint> : null}
            <Each of={list()} key={(task) => task.id}>
              {(task, i) => (
                <Stack gap={6}>
                  <ProjectTask
                    task={task()}
                    active={active() === task().id}
                    toggle={() => {
                      place.story.set(undefined);
                      active.set(active() === task().id ? undefined : task().id);
                    }}
                    status={(status) => {
                      const row = { ...task(), status },
                        index = i();
                      adjusted.update((previous) => new Map(previous).set(row.id, { row, index }));
                      if (active() === task().id) active.set(undefined);
                      tasks.reload();
                    }}
                  />
                  {active() === task().id ? (
                    <View style={{ gap: 10, paddingLeft: 16, paddingBottom: 16 }}>
                      <Failure error={story.error()} retry={story.reload} />
                      {!story.value() && !story.error() ? <Loading text={l.loadingStory} /> : null}
                      {story.value()?.length ? (
                        <StoryDays nested disclosure={place.story} days={story.value()!} />
                      ) : story.value() ? (
                        <Hint>{l.noStory}</Hint>
                      ) : null}
                    </View>
                  ) : null}
                </Stack>
              )}
            </Each>
            {list().some((row) => row.status === "active") ? (
              <Label size={scaled(12)} tone="muted">
                {l.aiContext}
              </Label>
            ) : null}
          </Stack>
          <Stack gap={8}>
            <Label bold size={scaled(12)} tone="muted">
              {l.recentProgress}
            </Label>
            <Failure error={progress.error()} retry={progress.reload} />
            {!progress.page() && !progress.error() ? <Loading text={l.loadingProgress} /> : null}
            {progress.page() && !days().length ? <Hint>{l.noProgress}</Hint> : null}
            <StoryDays days={days()} disclosure={place.progress} />
            <Failure error={progress.moreError()} retry={progress.load} />
            {progress.page()?.next_cursor && !progress.moreError() ? (
              <View style={{ alignSelf: "flex-start", marginLeft: -6 }}>
                <Button
                  kind="link"
                  id="load-progress"
                  label={l.loadEarlier}
                  disabled={progress.busy()}
                  onPress={progress.load}
                />
              </View>
            ) : null}
          </Stack>
        </>
      )}
    </Page>
  );
}
