import { computed, signal } from "nsh";
import { normalizeProjectName } from "../../../packages/record/project-name";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { canManage, changed, dismiss, generation, lang, present, primary, select } from "../session";
import { Button, Choose, Failure, Field, Footer, Hint, Label, Modal, type Items } from "../ui/Controls";
import { action } from "../useResource";
import { words } from "../words";
import { projectWords } from "./words";
type Edit = "rename" | "merge" | "remove";

export function projectMenu(project: Project, projects: Project[]): Items {
  if (!canManage()) return [];
  const copy = projectWords(lang());
  const open = (edit: Edit) => present(() => <ProjectDialog edit={edit} project={project} projects={projects} />);
  return [
    { label: copy.rename, onSelect: () => open("rename") },
    { label: copy.merge, disabled: projects.length < 2, onSelect: () => open("merge") },
    { type: "separator" },
    { label: copy.remove, destructive: true, onSelect: () => open("remove") },
  ];
}

export function ProjectDialog(p: { edit: Edit; project: Project; projects: Project[] }) {
  const copy = projectWords(lang()),
    common = words(lang()),
    job = action(),
    scope = generation();
  const id = p.project.id,
    name = signal(p.project.name),
    target = signal(""),
    confirmed = signal("");
  const valid = computed(() => normalizeProjectName(name()));
  const choices = p.projects.filter((q) => q.id !== id).map((q) => ({ value: q.id, title: q.name }));
  const destination = computed(() => choices.find((q) => q.value === target()));
  const merging = p.edit === "merge",
    removing = p.edit === "remove";
  const confirming = () => !!destination() && target() === confirmed();
  const composing = signal(false);
  const disabled = () =>
    composing() ||
    job.busy() ||
    !canManage() ||
    generation() !== scope ||
    (!removing && !(merging ? destination() : valid()));
  function submit() {
    if (disabled()) return;
    if (merging && !confirming()) {
      confirmed.set(target());
      return;
    }
    void job.run(
      async () => {
        if (merging) await api.mergeProject(id, target());
        else if (removing) await api.removeProject(id);
        else await api.renameProject(id, valid()!);
      },
      () => {
        dismiss();
        const page = primary();
        if ((merging || removing) && page.page === "project" && page.id === id)
          select(merging ? { page: "project", id: target() } : { page: "timeline" });
        changed();
      },
    );
  }
  return (
    <Modal
      busy={job.busy()}
      id="edit-project"
      danger={removing}
      title={removing ? copy.removeTitle(p.project.name) : merging ? copy.mergeTitle : copy.renameTitle}
      footer={
        <Footer disabled={job.busy()}>
          {confirming() ? (
            <Button
              label={common.back}
              disabled={job.busy()}
              onPress={() => {
                confirmed.set("");
                job.clear();
              }}
            />
          ) : null}
          <Button
            id="edit-project-confirm"
            disabled={disabled()}
            kind={removing ? "danger" : "primary"}
            onPress={submit}
            label={
              removing ? copy.removeConfirm : merging ? (confirming() ? copy.mergeConfirm : copy.continue) : common.save
            }
          />
        </Footer>
      }
    >
      {removing ? (
        <Label>{common.removeExplanation}</Label>
      ) : merging ? (
        confirming() ? (
          <Label>{copy.mergeExplanation(p.project.name, destination()!.title)}</Label>
        ) : (
          <Choose
            id="destination"
            label={copy.destination}
            items={choices}
            value={target()}
            change={target.set}
            searchable
          />
        )
      ) : (
        <Field
          id="project-name"
          composition={composing.set}
          label={copy.name}
          autofocus
          value={name()}
          disabled={job.busy()}
          change={name.set}
          submit={submit}
        />
      )}
      {!merging && !removing && !valid() ? <Hint>{copy.nameRule}</Hint> : null}
      <Failure error={job.error()} />
    </Modal>
  );
}
