import { computed, signal, View } from "nsh";
import { RecordList, RecordRow } from "../ActivityRecords";
import { api, RequestError } from "../api";
import { palette as c } from "../appearance";
import type { Fact, Project, TaskDetail, TaskEvidence } from "../backendTypes";
import { invoke } from "../bridge";
import {
  canManage,
  canQuote,
  changed,
  dismiss,
  generation,
  lang,
  present,
  push,
  revision,
  select,
  t,
} from "../session";
import {
  Button,
  Copy,
  Failure,
  Field,
  Footer,
  Hint,
  Icon,
  Label,
  Loading,
  Modal,
  Page,
  Prose,
  Row,
  Stack,
} from "../ui/Controls";
import { scaled } from "../ui/readingSize";
import { read, action } from "../useResource";
import { decisionTarget, laterRecords, readableEvidence, type DecisionAnchor } from "./decisionEvidence";
import { DecisionHistoryDisclosure } from "./DecisionHistory";
import { StoryUpdates } from "./StoryUpdates";
import { projectWords } from "./words";

export function TaskStory(p: { id: string }) {
  const task = read(() => api.task(p.id), { key: () => p.id, revision });
  const l = projectWords(lang());
  return (
    <Page id={"story-" + p.id} title={task.value()?.title}>
      <Failure error={task.error()} retry={task.reload} />
      {task.value() ? (
        <Stack>
          {task.value()?.needs_regen ? <Hint>{l.pendingSummary}</Hint> : <Prose>{task.value()?.brief}</Prose>}
          <Row>
            <Button
              label={l.whatAiRemembers}
              kind="link"
              onPress={() => push({ page: "task", id: p.id, facts: true })}
            />
          </Row>
        </Stack>
      ) : null}
      <StoryUpdates id={p.id} />
    </Page>
  );
}

export function TaskDetailPage(p: { id: string; projects: Project[]; anchor?: DecisionAnchor }) {
  const l = projectWords(lang());
  const choice = signal<string | null>(),
    all = signal(false);
  const task = read(
    async () => {
      const data = await api.taskDetail(p.id);
      if (data.id !== p.id || (p.anchor?.project != null && data.project_id !== p.anchor.project))
        throw new RequestError(404);
      return data;
    },
    { key: () => p.id, revision, enabled: () => !p.anchor || canQuote() },
  );
  const details = computed(() => (!task.error() ? task.value() : undefined));
  const live = computed(() => (details()?.facts ?? []).filter((f) => !f.superseded_by && !f.invalid_at).reverse());
  const project = computed(() => p.projects.find((item) => item.id === details()?.project_id));
  const links = read(() => api.decisionHistoryLinks(p.id), {
    key: () => p.id,
    revision,
    interval: 30000,
    enabled: () => canQuote() && live().some((f) => f.kind === "decision"),
  });
  const evidence = read(
    async () => {
      if (p.anchor && (await api.timelineLocation(p.anchor.record, generation())).thread_id !== p.id)
        throw new RequestError(404);
      const index = await api.taskEvidence(p.id);
      if (index.id !== p.id || (index.project_id ?? null) !== (details()?.project_id ?? null))
        throw new RequestError(404);
      return index;
    },
    {
      key: () => p.id + "/" + details()?.project_id,
      revision,
      interval: 30000,
      enabled: () => !!details() && (all() || !!choice() || (!!p.anchor && canQuote())),
    },
  );
  const target = computed(
    () =>
      (p.anchor &&
        evidence.value() &&
        !evidence.error() &&
        decisionTarget(
          p.anchor,
          p.id,
          details()?.project_id,
          live(),
          evidence.value()!,
          links.error() ? [] : (links.value() ?? []),
        )) ||
      undefined,
  );
  const expanded = () => (choice() === undefined ? target()?.id : choice());
  function records(fact?: Fact) {
    return (
      <Stack gap={5}>
        <Failure error={evidence.error()} retry={evidence.reload} />
        {evidence.error() ? null : evidence.value() ? (
          <TaskRecords data={evidence.value()!} fact={fact} />
        ) : (
          <Loading />
        )}
      </Stack>
    );
  }
  return (
    <Page id={"task-" + p.id} title={details()?.title}>
      <Failure error={task.error()} retry={task.reload} />
      {p.anchor && !canQuote() ? <Hint>{l.missingEvidence}</Hint> : null}
      {!task.error() && task.busy() && !details() ? <Loading /> : null}
      {details() ? (
        <Stack gap={16}>
          {project() ? (
            <Row>
              <Button
                kind="link"
                icon="folder"
                label={project()!.name}
                onPress={() => select({ page: "project", id: project()!.id })}
              />
            </Row>
          ) : null}
          {details()?.needs_regen ? (
            <Hint>{l.pendingSummary}</Hint>
          ) : details()?.brief ? (
            <Prose>{details()?.brief}</Prose>
          ) : null}
          <Label bold size={scaled(13)} tone="muted">
            {l.whatAiRemembers}
          </Label>
          {!live().length ? <Hint>{l.noFacts}</Hint> : null}
          {(["decision", "rejected", "open", "next", "inference"] as const).map((kind) => (
            <FactGroup
              facts={live().filter((f) => f.kind === kind)}
              label={l.factKinds[kind]}
              reveal={target()?.id}
              render={(fact) => (
                <Stack gap={6}>
                  <View selectable style={{ backgroundColor: target()?.id === fact.id ? c().focus : "transparent" }}>
                    <Prose>{fact.text}</Prose>
                    {fact.reason ? <Hint>{fact.reason}</Hint> : null}
                  </View>
                  <Row wrap gap={5}>
                    {fact.origin === "user" ? <Hint>{l.writtenByYou}</Hint> : null}
                    {fact.kind === "inference" ? (
                      <Hint>{l.confidence(fact.confidence == null ? null : Math.trunc(fact.confidence * 100))}</Hint>
                    ) : null}
                    <Button
                      id={"fact-evidence-" + fact.id}
                      label={l.basedOn(fact.evidence.length)}
                      kind="link"
                      onPress={() => choice.set(expanded() === fact.id ? null : fact.id)}
                    />
                    {canManage() && (fact.kind === "decision" || fact.kind === "inference") ? (
                      <Button label={l.wrong} kind="quiet" onPress={() => present(() => <EditFact fact={fact} />)} />
                    ) : null}
                    {canManage() && fact.thread_id ? (
                      <Button
                        label={l.detach}
                        kind="quiet"
                        onPress={() => present(() => <EditFact fact={fact} detach />)}
                      />
                    ) : null}
                  </Row>
                  {expanded() === fact.id ? records(fact) : null}
                  {canQuote() && !links.error() && links.value()?.includes(fact.id) ? (
                    <DecisionHistoryDisclosure
                      thread={p.id}
                      fact={fact.id}
                      reveal={target()?.id === fact.id && target()?.previous}
                    />
                  ) : null}
                </Stack>
              )}
            />
          ))}
          {details()?.detail ? <TaskBody detail={details()!.detail!} /> : null}
          <Row>
            <Button label={l.supportingRecords} kind="link" onPress={() => all.update((v) => !v)} />
          </Row>
          {all() ? records() : null}
        </Stack>
      ) : null}
    </Page>
  );
}

function FactGroup(p: {
  facts: Fact[];
  label: string;
  reveal?: string;
  render: (fact: Fact) => import("nsh").JSX.Element;
}) {
  const all = signal(false);
  const show = () => all() || p.facts.some((f) => f.id === p.reveal);
  return (
    <>
      {p.facts.length ? (
        <Stack gap={10}>
          <Label bold size={scaled(13)} tone="muted">
            {p.label}
          </Label>
          <Each of={p.facts.slice(0, show() ? undefined : 3)} key={(fact) => fact.id}>
            {(f) => <View>{p.render(f())}</View>}
          </Each>
          {!show() && p.facts.length > 3 ? (
            <Button label={projectWords(lang()).showFacts(p.facts.length)} kind="link" onPress={() => all.set(true)} />
          ) : null}
        </Stack>
      ) : null}
    </>
  );
}

function EditFact(p: { fact: Fact; detach?: boolean }) {
  const job = action(),
    l = projectWords(lang()),
    value = signal(p.fact.text);
  const composing = signal(false);
  const disabled = () =>
    composing() || job.busy() || !canManage() || (!p.detach && (!value().trim() || value().trim() === p.fact.text));
  const save = () => {
    if (disabled()) return;
    void job.run(
      () => (p.detach ? api.detachFact(p.fact.id) : api.correctFact(p.fact, value().trim())),
      () => {
        dismiss();
        changed(true);
      },
    );
  };
  return (
    <Modal
      title={p.detach ? l.detachTitle : l.wrong}
      id="fact-edit"
      busy={job.busy()}
      danger={p.detach}
      footer={
        <Footer disabled={job.busy()}>
          <Button
            label={p.detach ? l.detachAction : l.correct}
            disabled={disabled()}
            kind={p.detach ? "danger" : "primary"}
            onPress={save}
          />
        </Footer>
      }
    >
      <Label>{p.fact.text}</Label>
      {p.detach ? (
        <Hint>{l.detachPrompt(p.fact.evidence.length)}</Hint>
      ) : (
        <Stack>
          <Field
            label={l.replacement}
            composition={composing.set}
            value={value()}
            change={value.set}
            multiline
            autofocus
            disabled={job.busy()}
          />
          <Hint>{l.correctionExplanation}</Hint>
        </Stack>
      )}
      <Failure error={job.error()} />
    </Modal>
  );
}

function TaskRecords(p: { data: TaskEvidence; fact?: Fact }) {
  const l = projectWords(lang()),
    all = signal(false);
  const originals = computed(
    () => p.data.records?.filter((r) => readableEvidence(r) && (!p.fact || p.fact.evidence.includes(r.id))) ?? [],
  );
  const later = computed(() =>
    p.fact?.kind === "decision" && p.data.records ? laterRecords(p.fact.evidence, p.data.records) : undefined,
  );
  const ids = computed(() => [
    ...new Set(
      p.fact?.evidence ?? [
        ...(p.data.facts ?? []).filter((f) => !f.invalid_at && !f.superseded_by).flatMap((f) => f.evidence),
        ...(p.data.detail?.quotes ?? []).map((q) => q.record_id),
      ],
    ),
  ]);
  return (
    <Stack gap={5}>
      {!p.data.records ? <RecordList ids={ids()} draft /> : null}
      {p.data.records && !originals().length ? <Hint>{l.noEvidence}</Hint> : null}
      <Each of={originals()} key={(r) => r.id}>
        {(r) => <RecordRow record={r()} />}
      </Each>
      {later() ? (
        <Stack>
          <Hint>{later()!.length ? l.laterRecords : l.noLaterEvidence}</Hint>
          <Each of={later()!.slice(0, all() ? undefined : 3)} key={(r) => r.id}>
            {(r) => <RecordRow record={r()} />}
          </Each>
          {later()!.length > 3 && !all() ? (
            <Button label={l.moreRecords(later()!.length - 3)} onPress={() => all.set(true)} />
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

function TaskBody(p: { detail: NonNullable<TaskDetail["detail"]> }) {
  const l = projectWords(lang()),
    job = action();
  const pieces = computed(() =>
    [
      [l.goal, p.detail.goal],
      [l.progress, p.detail.progress],
      [l.people, p.detail.people?.join(t("、", ", "))],
    ].filter((row) => row[1]?.trim()),
  );
  const resources = computed(() =>
    (["urls", "files", "commands"] as const).flatMap((kind) => {
      const values = p.detail.artifacts?.[kind];
      return Array.isArray(values) ? values.flatMap((v) => (typeof v === "string" ? [{ kind, value: v }] : [])) : [];
    }),
  );
  return (
    <Stack>
      <Each of={pieces()}>
        {(row) => (
          <Stack gap={5}>
            <Label bold>{row()[0]}</Label>
            <Prose>{row()[1]}</Prose>
          </Stack>
        )}
      </Each>
      {resources().length ? <Label bold>{l.related}</Label> : null}
      <Each of={resources()}>
        {(entry) => (
          <Row>
            <Icon
              name={entry().kind === "commands" ? "terminal-window" : entry().kind === "files" ? "file" : "link"}
              color={c().muted}
              size={16}
            />
            <View style={{ flex: 1 }} selectable>
              <Prose>{entry().value}</Prose>
            </View>
            {entry().kind !== "commands" &&
            (/^https?:\/\//i.test(entry().value) || /^(?:[a-z]:[\\/]|~[\\/])/i.test(entry().value)) ? (
              <Button
                label={l.open}
                kind="link"
                disabled={job.busy()}
                onPress={() =>
                  void job.run(async () => {
                    const value = entry().value;
                    if (/^https?:\/\//i.test(value)) return invoke("open_link", { url: value });
                    if (!(await api.revealTaskPath(value))) throw new Error("not_available");
                  })
                }
              />
            ) : null}
            <Copy iconOnly label={entry().kind === "commands" ? l.copyCommand : undefined} value={entry().value} />
          </Row>
        )}
      </Each>
      <Failure error={job.error()} />
    </Stack>
  );
}
