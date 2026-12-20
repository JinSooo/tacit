import { useRef, useState, type ReactNode } from "react";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { normalizeProjectName } from "../../../packages/record/project-name";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { MenuItem, MenuSeparator } from "../ui/Menu";
import { requestErrorMessage, words } from "../words";
import { projectWords } from "./words";

type Action = "rename" | "merge" | "remove";

/** Renaming, moving and removing a project, from its menu in the sidebar or on its page. */
export function useProjectActions({ lang, projects, enabled, changed, gone }: {
  lang: Lang; projects: Project[]; enabled: boolean; changed: () => void;
  /** It left the list: removed, or moved into another project. */ gone: (id: string, into?: string) => void;
}) {
  const [request, setRequest] = useState<{ action: Action; project: Project }>();
  const t = projectWords(lang);
  const menu = enabled ? (project: Project) => <>
    <MenuItem onSelect={() => setRequest({ action: "rename", project })}>{t.rename}</MenuItem>
    <MenuItem disabled={projects.length < 2} onSelect={() => setRequest({ action: "merge", project })}>{t.merge}</MenuItem>
    <MenuSeparator />
    <MenuItem danger onSelect={() => setRequest({ action: "remove", project })}>{t.remove}</MenuItem>
  </> : undefined;
  return {
    menu,
    dialog: request && <ProjectDialog key={request.action + request.project.id} {...request} projects={projects} lang={lang} close={() => setRequest(undefined)} changed={changed} gone={gone} /> as ReactNode,
  };
}

function ProjectDialog({ action, project, projects, lang, close, changed, gone }: {
  action: Action; project: Project; projects: Project[]; lang: Lang; close: () => void; changed: () => void; gone: (id: string, into?: string) => void;
}) {
  const t = projectWords(lang), common = words(lang);
  const [name, setName] = useState(project.name);
  const [target, setTarget] = useState("");
  const [confirmedTarget, setConfirmedTarget] = useState("");
  const submitting = useRef(false);
  const composition = useCompositionGuard();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const validatedName = normalizeProjectName(name);
  const destination = projects.find(other => other.id !== project.id && other.id === target);
  const confirming = Boolean(destination && confirmedTarget === destination.id);
  const ready = action === "remove" || (action === "rename" ? Boolean(validatedName) : !!destination);
  async function submit() {
    if (submitting.current || !ready) return;
    if (action === "merge" && !confirming) {
      setConfirmedTarget(target);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setFailed(undefined);
    try {
      if (action === "rename") await api.renameProject(project.id, validatedName!);
      else if (action === "merge") await api.mergeProject(project.id, target);
      else await api.removeProject(project.id);
      if (action !== "rename") gone(project.id, action === "merge" ? target : undefined);
      changed();
      close();
    } catch (error) {
      setFailed(requestErrorMessage(error, lang));
      submitting.current = false;
      setBusy(false);
    }
  }
  return <ConfirmDialog title={action === "rename" ? t.renameTitle : action === "merge" ? t.mergeTitle : t.removeTitle(project.name)} close={() => { if (!submitting.current) close(); }}>
    <form onSubmit={event => { event.preventDefault(); if (composition.canSubmit()) void submit(); }}>
      {action === "rename" && <>
        <input autoFocus className="dialog-field" aria-label={t.name} value={name} disabled={busy}
          {...composition.inputEvents} onChange={event => setName(event.target.value)} />
        {!validatedName && <p className="muted">{t.nameRule}</p>}
      </>}
      {action === "merge" && (confirming && destination
        ? <p>{t.mergeExplanation(project.name, destination.name)}</p>
        : <select key="destination" autoFocus className="dialog-field" aria-label={t.destination} value={target}
          onChange={event => { setTarget(event.target.value); setConfirmedTarget(""); setFailed(undefined); }}>
          <option value="" disabled>{t.destination}</option>
          {projects.filter(other => other.id !== project.id).map(other => <option key={other.id} value={other.id}>{other.name}</option>)}
        </select>)}
      {action === "remove" && <p>{common.removeExplanation}</p>}
      {failed && <p role="alert" className="attention">{failed}</p>}
      <div className="dialog-actions">
        {confirming && <button type="button" className="button project-dialog-back" disabled={busy}
          onClick={() => { setConfirmedTarget(""); setFailed(undefined); }}>{common.back}</button>}
        <button type="button" className="button" autoFocus={action === "remove"} disabled={busy} onClick={close}>{common.cancel}</button>
        <button type="submit" className={action === "remove" ? "button attention" : "button primary"} disabled={busy || !ready || composition.composing}>
          {action === "rename" ? common.save : action === "merge" ? confirming ? t.mergeConfirm : t.continue : t.removeConfirm}</button>
      </div>
    </form>
  </ConfirmDialog>;
}
