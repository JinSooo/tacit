import { useRef, useState } from "react";
import { CaretDownIcon, CircleDashedIcon, DotsThreeIcon } from "@phosphor-icons/react";
import type { TaskSummary } from "../backendTypes";
import { dayTitle } from "../dates";
import type { Lang } from "../i18n";
import { MenuButton, MenuItem, useContextMenu } from "../ui/Menu";
import { LoadFailed } from "../ui/States";
import { requestErrorMessage, words } from "../words";
import type { ReactNode } from "react";
import { projectWords } from "./words";

export type ProjectTaskStatus = "active" | "done" | "abandoned";

export function ProjectTask({ task, status, open, toggle, update, lang, canManage, children }: {
  task: TaskSummary; status?: ProjectTaskStatus; open: boolean; toggle: () => void;
  update: (status: ProjectTaskStatus) => Promise<void>; lang: Lang; canManage: boolean; children: ReactNode;
}) {
  const t = projectWords(lang), common = words(lang);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<string>();
  const toggleButton = useRef<HTMLButtonElement>(null), undoButton = useRef<HTMLButtonElement>(null);
  const context = useContextMenu(common.more);
  const closed = status === "done" || status === "abandoned";
  async function submit(next: ProjectTaskStatus) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(undefined);
    try { await update(next); } catch (error) { setFailed(requestErrorMessage(error, lang)); } finally {
      pending.current = false;
      setBusy(false);
      // In-place status changes replace the focused control.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) (undoButton.current ?? toggleButton.current)?.focus({ preventScroll: true });
      });
    }
  }

  const actions = <>
    <MenuItem disabled={busy} onSelect={() => void submit("done")}>{t.done}</MenuItem>
    <MenuItem disabled={busy} onSelect={() => void submit("abandoned")}>{t.abandon}</MenuItem>
  </>;

  return <div className="project-task">
    {closed ? <div className="project-task-closed">
      <strong>{task.title}</strong>
      <span className="muted" role="status">{status === "done" ? t.done : t.abandoned}</span>
      <button ref={undoButton} type="button" className="link" disabled={busy || !canManage} onClick={() => void submit("active")}>{t.undo}</button>
    </div> : <div className="project-task-row">
      <button ref={toggleButton} type="button" className="project-task-button" aria-expanded={open} aria-description={open ? t.collapseHistory : t.expandHistory} onClick={toggle}
        onContextMenu={canManage ? event => context.open(event, actions) : undefined}>
        <span className="project-task-summary">
          <strong>{task.title}</strong>
          {(task.needs_regen || task.last_ms != null) && <span className="project-task-date muted">{task.needs_regen
            ? t.pendingSummary : t.lastActivity(dayTitle(new Date(task.last_ms!), lang))}</span>}
          {task.brief?.trim() && <span>{task.brief.trim()}</span>}
          {!!task.open?.length && <span className="project-open-questions">
            {task.open.slice(0, 2).map((question, index) => <span className="project-open-question" key={index}>
              <CircleDashedIcon size={12} aria-hidden />{question}
            </span>)}
          </span>}
        </span>
        <CaretDownIcon className="record-caret" size={14} aria-hidden />
      </button>
      {canManage && <MenuButton className="icon-button project-task-menu" label={`${common.more} · ${task.title}`} disabled={busy}
        icon={<DotsThreeIcon size={18} weight="bold" aria-hidden />}>{actions}</MenuButton>}
      {context.menu}
    </div>}
    {failed && <LoadFailed lang={lang}>{failed}</LoadFailed>}
    {!closed && open && children}
  </div>;
}
