import { computed, signal } from "nsh";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { shiftDay, toDayKey } from "../dates";
import { lang, ready, search, status, t } from "../session";
import { searchSourceName } from "../sources";
import { DateButton } from "../timeline/Calendar";
import { Button, Choose, Hint, Label, Row } from "../ui/Controls";
import { read } from "../useResource";
import { dayBounds } from "./results";
import { searchWords } from "./words";

export function Filters(p: { projects: Project[]; hasMarks: boolean; hasExcerpts: boolean; findings: string[] }) {
  const today = toDayKey(),
    yesterday = shiftDay(today, -1),
    l = searchWords(lang());
  const set = (patch: Partial<ReturnType<typeof search>>) => search.update((current) => ({ ...current, ...patch }));
  const first = () => search().from || shiftDay(today, -90),
    last = () => search().to || today;
  const sources = read(() => api.recordSources(dayBounds(first(), last())), {
    key: () => first() + last(),
    enabled: ready,
  });
  const choices = computed(() => {
    const found = new Set([...(sources.value() ?? []), ...p.findings, search().source].filter(Boolean));
    return [
      { value: "*", title: l.allSources },
      ...[...found]
        .map((value) => ({ value, title: searchSourceName(value, lang(), found, status()?.extensionSources?.items) }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    ];
  });
  const projects = computed(() => [
    { value: "*", title: l.allProjects },
    ...p.projects.map((item) => ({ value: item.id, title: item.name })),
  ]);
  const presets = [
    { value: "*", title: l.anyDate, from: "", to: "" },
    { value: "today", title: l.today, from: today, to: today },
    { value: "yesterday", title: l.yesterday, from: yesterday, to: yesterday },
    { value: "week", title: l.last7, from: shiftDay(today, -6), to: today },
    { value: "month", title: l.last30, from: shiftDay(today, -29), to: today },
  ];
  const custom = signal(false);
  const selected = () =>
    custom()
      ? "custom"
      : (presets.find((item) => item.from === search().from && item.to === search().to)?.value ?? "custom");
  function pick(key: string) {
    custom.set(key === "custom");
    const item = presets.find((choice) => choice.value === key);
    set(item ? { from: item.from, to: item.to } : { from: first(), to: last() });
  }
  return (
    <Row gap={8} wrap>
      <Choose
        filter
        label={l.date}
        id="date-filter"
        items={[...presets, { value: "custom", title: l.chooseDates }]}
        value={selected()}
        change={pick}
      />
      {selected() === "custom" ? (
        <Row gap={6}>
          <DateButton label={l.from} value={first()} max={last()} change={(from) => set({ from })} />
          <Label>–</Label>
          <DateButton label={l.to} value={last()} min={first()} change={(to) => set({ to })} />
        </Row>
      ) : null}
      <Choose
        filter
        label={l.source}
        id="source-filter"
        items={choices()}
        value={search().source || "*"}
        searchable={choices().length > 10}
        change={(value) => set({ source: value === "*" ? "" : value })}
      />
      {sources.error() ? <Hint>{l.sourceUnavailable}</Hint> : null}
      {projects().length > 1 ? (
        <Choose
          filter
          label={l.project}
          items={projects()}
          id="project-filter"
          value={search().project || "*"}
          searchable={projects().length > 10}
          change={(value) => set({ project: value === "*" ? "" : value })}
        />
      ) : null}
      {p.hasMarks || search().marked ? (
        <Button
          id="marked-only"
          kind="quiet"
          selected={search().marked}
          label={l.marks}
          icon="bookmark-simple"
          onPress={() => set({ marked: !search().marked, excerpts: false })}
        />
      ) : null}
      {p.hasExcerpts || search().excerpts ? (
        <Button id="excerpts-only" kind="quiet" selected={search().excerpts}
          label={t("摘录", "Excerpts")} icon="quotes"
          onPress={() => set({ excerpts: !search().excerpts, marked: false })} />
      ) : null}
      {search().source || search().project || search().from || search().marked || search().excerpts ? (
        <Button
          kind="link"
          label={l.clearFilters}
          onPress={() => {
            custom.set(false);
            set({ from: "", to: "", project: "", source: "", marked: false, excerpts: false });
          }}
        />
      ) : null}
    </Row>
  );
}
