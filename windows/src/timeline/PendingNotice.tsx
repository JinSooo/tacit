import { computed, signal } from "nsh";
import { api } from "../api";
import type { Pending, Project } from "../backendTypes";
import type { Lang } from "../i18n";
import { canManage, changed, dismiss, lang, present, ready, revision, t } from "../session";
import {
  Button,
  confirm,
  Failure,
  Field,
  Footer,
  Group,
  Hint,
  Icon,
  Label,
  Loading,
  Modal,
  Page,
  popup,
  Row,
  Stack,
  type Glyph,
} from "../ui/Controls";
import { action, read } from "../useResource";
import { words } from "../words";
import { VoiceQuestion } from "./VoiceQuestion";

interface ProjectPayload {
  project_id?: string;
  id?: string;
  name?: string;
  reason?: string;
  a?: string;
  b?: string;
  a_name?: string;
  b_name?: string;
  keys?: { repos?: string[]; hosts?: string[]; chats?: string[] };
  threads?: { title: string }[];
}

function pendingWords(lang: Lang) {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  return {
    count: (n: number) => l(`${n} 个问题待确认`, n === 1 ? "1 item to confirm" : `${n} items to confirm`),
    isProject: (name: string) => l(`“${name}”是个项目吗？`, `Is “${name}” a project?`),
    sameProject: (a: string, b: string) =>
      l(`“${a}”和“${b}”是同一个项目吗？`, `Are “${a}” and “${b}” the same project?`),
    confirm: l("是个项目", "Confirm project"),
    rename: l("改名…", "Rename…"),
    mergeInto: l("并入已有项目", "Merge into existing project"),
    notProject: l("不是项目", "Not a project"),
    merge: l("合并", "Merge"),
    keep: l("保持分开", "Keep separate"),
    unnamed: l("未命名项目", "Unnamed project"),
    whatName: l("项目叫什么？", "What’s the project called?"),
    name: l("项目名", "Project name"),
    remove: (name: string) => l(`移除“${name}”？`, `Remove “${name}”?`),
    removeConfirm: l("移除", "Remove"),
    confirmName: l("确定", "Confirm"),
  };
}

export function PendingPage(p: { projects: Project[] }) {
  const list = read(api.pending, { enabled: ready, interval: 30000, revision });
  return (
    <Page id="pending-page" title={t("待确认", "To confirm")}>
      <Failure error={list.error()} retry={list.reload} />
      {list.value() ? (
        list.value()!.length ? (
          <PendingNotice items={list.value()!} projects={p.projects} expanded />
        ) : (
          <Hint>{t("没有待确认的问题", "Nothing to confirm")}</Hint>
        )
      ) : !list.error() ? (
        <Loading />
      ) : null}
    </Page>
  );
}

export function PendingNotice(p: { items: Pending[]; projects: Project[]; expanded?: boolean }) {
  const w = pendingWords(lang()),
    open = signal(!!p.expanded),
    resolved = signal(new Set<string>());
  const left = computed(() => p.items.filter((item) => !resolved().has(item.id)));
  function done(id: string) {
    resolved.update((last) => new Set(last).add(id));
    changed();
  }
  return (
    <>
      {left().length && canManage() ? (
        <Stack id="pending">
          {!p.expanded ? (
            <Row>
              <Button
                id="pending-toggle"
                icon={open() ? "caret-down" : "caret-right"}
                kind="quiet"
                label={w.count(left().length)}
                onPress={() => open.update((v) => !v)}
              />
            </Row>
          ) : null}
          {open() ? (
            <Each of={left()} key={(item) => item.id}>
              {(item) =>
                item().kind === "voice" ? (
                  <VoiceQuestion item={item()} done={() => done(item().id)} />
                ) : (
                  <ProjectQuestion item={item()} projects={p.projects} done={() => done(item().id)} />
                )
              }
            </Each>
          ) : null}
        </Stack>
      ) : null}
    </>
  );
}

function ProjectQuestion(p: { item: Pending; projects: Project[]; done: () => void }) {
  const w = pendingWords(lang()),
    job = action(),
    payload = p.item.payload as ProjectPayload,
    id = payload.project_id ?? payload.id;
  const nameOf = (id?: string, name?: string) =>
    name ?? p.projects.find((project) => project.id === id)?.name ?? w.unnamed;
  const name = nameOf(id, payload.name);
  const others = () => p.projects.filter((project) => project.id !== id);
  const basis: { icon: Glyph; text: string }[] = [
    ...(payload.keys?.repos ?? []).slice(0, 4).map((text) => ({ icon: "folder" as const, text })),
    ...(payload.keys?.hosts ?? []).slice(0, 4).map((text) => ({ icon: "globe-simple" as const, text })),
    ...(payload.keys?.chats ?? []).slice(0, 3).map((text) => ({ icon: "chat-circle" as const, text })),
    ...(payload.threads ?? []).slice(0, 4).map((row) => ({ icon: "list-bullets" as const, text: row.title })),
  ];
  function resolve(choice: string, target?: string) {
    if (canManage()) void job.run(() => api.resolve(p.item.id, choice, target ? { target } : undefined), p.done);
  }
  function Rename() {
    const edit = signal(name),
      save = action(),
      composing = signal(false);
    const allowed = () => canManage() && !composing() && !save.busy() && !!edit().trim();
    function submit() {
      if (allowed())
        void save.run(
          () => api.resolve(p.item.id, "rename", { name: edit().trim() }),
          () => {
            dismiss();
            p.done();
          },
        );
    }
    return (
      <Modal
        title={w.whatName}
        busy={save.busy()}
        footer={
          <Footer disabled={save.busy()}>
            <Button kind="primary" id="rename-pending" label={w.confirmName} disabled={!allowed()} onPress={submit} />
          </Footer>
        }
      >
        <Field
          id="project-name"
          disabled={save.busy()}
          composition={composing.set}
          autofocus
          value={edit()}
          change={edit.set}
          label={w.name}
          submit={submit}
        />
        <Failure error={save.error()} />
      </Modal>
    );
  }
  const merge = p.item.kind === "merge";
  return (
    <Group
      id={"question-" + p.item.id}
      title={
        merge ? w.sameProject(nameOf(payload.a, payload.a_name), nameOf(payload.b, payload.b_name)) : w.isProject(name)
      }
    >
      {merge ? (
        payload.reason ? (
          <Hint>{payload.reason}</Hint>
        ) : null
      ) : (
        <Each of={basis}>
          {(item) => (
            <Row>
              <Icon name={item().icon} size={14} />
              <Label flex={1}>{item().text}</Label>
            </Row>
          )}
        </Each>
      )}
      {job.busy() ? <Loading writing /> : null}
      <Failure error={job.error()} />
      <Row wrap>
        <Button
          id={"confirm-" + p.item.id}
          kind="primary"
          label={merge ? w.merge : w.confirm}
          disabled={job.busy()}
          onPress={() => resolve(merge ? "merge" : "confirm")}
        />
        {merge ? (
          <Button label={w.keep} disabled={job.busy()} onPress={() => resolve("keep")} />
        ) : (
          <>
            <Button label={w.rename} disabled={job.busy()} onPress={() => present(() => <Rename />)} />
            {others().length ? (
              <Button
                icon="caret-down"
                label={w.mergeInto}
                disabled={job.busy()}
                onPress={(event) =>
                  popup(
                    others().map((project) => ({
                      label: project.name,
                      onSelect: () => resolve("merge_into", project.id),
                    })),
                    event,
                  )
                }
              />
            ) : null}
            <Button
              label={w.notProject}
              disabled={job.busy()}
              onPress={() =>
                confirm({
                  title: w.remove(name),
                  message: words(lang()).removeExplanation,
                  label: w.removeConfirm,
                  danger: true,
                  submit: () => api.resolve(p.item.id, "ignore"),
                  done: p.done,
                })
              }
            />
          </>
        )}
      </Row>
    </Group>
  );
}
