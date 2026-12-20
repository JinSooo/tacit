import { useState } from "react";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { CaretRightIcon, ChatCircleIcon, FolderIcon, GlobeSimpleIcon, ListBulletsIcon, TrayIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { Pending, Project } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { MenuButton, MenuItem } from "../ui/Menu";
import { Loading } from "../ui/States";
import { requestErrorMessage, words } from "../words";
import { VoiceQuestion } from "./VoiceQuestion";

interface ProjectPayload {
  project_id?: string; id?: string; name?: string; reason?: string; a?: string; b?: string; a_name?: string; b_name?: string;
  keys?: { repos?: string[]; hosts?: string[]; chats?: string[] }; threads?: { title: string }[];
}

function pendingWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    count: (n: number) => l(`${n} 个问题待确认`, n === 1 ? "1 item to confirm" : `${n} items to confirm`),
    isProject: (name: string) => l(`“${name}”是个项目吗？`, `Is “${name}” a project?`),
    sameProject: (a: string, b: string) => l(`“${a}”和“${b}”是同一个项目吗？`, `Are “${a}” and “${b}” the same project?`),
    confirm: l("是个项目", "Confirm project"), rename: l("改名…", "Rename…"), mergeInto: l("并入已有项目", "Merge into existing project"),
    notProject: l("不是项目", "Not a project"), merge: l("合并", "Merge"), keep: l("保持分开", "Keep separate"),
    unnamed: l("未命名项目", "Unnamed project"), whatName: l("项目叫什么？", "What’s the project called?"), name: l("项目名", "Project name"),
    remove: (name: string) => l(`移除“${name}”？`, `Remove “${name}”?`), removeConfirm: l("移除", "Remove"), confirmName: l("确定", "Confirm"),
  };
}

/** Questions only the user can answer, folded into one line until it is opened. */
export function PendingNotice({ items, projects, lang, changed }: { items: Pending[]; projects: Project[]; lang: Lang; changed: () => void }) {
  const t = pendingWords(lang);
  const [open, setOpen] = useState(false);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(new Set());
  const left = items.filter(item => !resolved.has(item.id));
  if (!left.length) return null;
  return <div className="pending">
    <button type="button" className="notice notice-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <TrayIcon size={14} aria-hidden /><span>{t.count(left.length)}</span><CaretRightIcon className="notice-caret" size={12} aria-hidden />
    </button>
    {open && left.map(item => {
      const done = () => {
        setResolved(previous => new Set([...previous, item.id]));
        changed();
      };
      return item.kind === "voice" ? <VoiceQuestion key={item.id} item={item} lang={lang} done={done} />
        : <ProjectQuestion key={item.id} item={item} projects={projects} lang={lang} done={done} />;
    })}
  </div>;
}

function ProjectQuestion({ item, projects, lang, done }: { item: Pending; projects: Project[]; lang: Lang; done: () => void }) {
  const t = pendingWords(lang), common = words(lang);
  const payload = item.payload as ProjectPayload, id = payload.project_id ?? payload.id;
  const nameOf = (id?: string, name?: string) => name ?? projects.find(project => project.id === id)?.name ?? t.unnamed;
  const name = nameOf(id, payload.name);
  const [asking, ask] = useState<"name" | "remove">();
  const composition = useCompositionGuard();
  const [newName, setNewName] = useState(name);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  async function resolve(action: string, values?: { name?: string; target?: string }) {
    if (busy) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await api.resolve(item.id, action, values);
      done();
    } catch (error) {
      setFailed(requestErrorMessage(error, lang));
      setBusy(false);
    }
  }
  const close = () => { if (!busy) ask(undefined); };
  const others = projects.filter(project => project.id !== id);
  const basis = [
    ...(payload.keys?.repos ?? []).slice(0, 4).map(text => ({ icon: FolderIcon, text })),
    ...(payload.keys?.hosts ?? []).slice(0, 4).map(text => ({ icon: GlobeSimpleIcon, text })),
    ...(payload.keys?.chats ?? []).slice(0, 3).map(text => ({ icon: ChatCircleIcon, text })),
    ...(payload.threads ?? []).slice(0, 4).map(({ title }) => ({ icon: ListBulletsIcon, text: title })),
  ];
  const problem = failed && <p className="attention" role="alert">{failed}</p>;
  return <section className="question-card">
    {item.kind === "merge" ? <>
      <h3>{t.sameProject(nameOf(payload.a, payload.a_name), nameOf(payload.b, payload.b_name))}</h3>
      {payload.reason && <p className="muted">{payload.reason}</p>}
      {problem}
      <div className="question-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => void resolve("merge")}>{t.merge}</button>
        <button type="button" className="button" disabled={busy} onClick={() => void resolve("keep")}>{t.keep}</button>
      </div>
    </> : <>
      <h3>{t.isProject(name)}</h3>
      {basis.length > 0 && <ul className="question-basis">{basis.map(({ icon: Icon, text }, index) => <li key={index} title={text}><Icon size={14} aria-hidden /><span>{text}</span></li>)}</ul>}
      {!asking && problem}
      <div className="question-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => void resolve("confirm")}>{t.confirm}</button>
        <button type="button" className="button" disabled={busy} onClick={() => { setNewName(name); ask("name"); }}>{t.rename}</button>
        {others.length > 0 && <MenuButton label={t.mergeInto} icon={<>{t.mergeInto}<CaretRightIcon className="menu-caret" size={12} aria-hidden /></>} align="start" className="button" disabled={busy}>
          {others.map(project => <MenuItem key={project.id} onSelect={() => void resolve("merge_into", { target: project.id })}>{project.name}</MenuItem>)}
        </MenuButton>}
        <button type="button" className="button" disabled={busy} onClick={() => ask("remove")}>{t.notProject}</button>
      </div>
    </>}
    {busy && !asking && <Loading lang={lang} label={lang === "zh" ? "正在读取" : "Loading…"} />}
    {asking === "name" && <ConfirmDialog title={t.whatName} close={close}>
      <form onSubmit={event => { event.preventDefault(); if (composition.canSubmit() && newName.trim()) void resolve("rename", { name: newName.trim() }); }}>
        <input {...composition.inputEvents} autoFocus disabled={busy} aria-label={t.name} value={newName} onChange={event => setNewName(event.target.value)} />
        {problem}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={close}>{common.cancel}</button>
          <button type="submit" className="button primary" disabled={busy || !newName.trim() || composition.composing}>{t.confirmName}</button>
        </div>
        {busy && <Loading lang={lang} label={lang === "zh" ? "正在读取" : "Loading…"} />}
      </form>
    </ConfirmDialog>}
    {asking === "remove" && <ConfirmDialog title={t.remove(name)} close={close}>
      <p>{common.removeExplanation}</p>
      {problem}
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus disabled={busy} onClick={close}>{common.cancel}</button>
        <button type="button" className="button attention" disabled={busy} onClick={() => void resolve("ignore")}>{t.removeConfirm}</button>
      </div>
      {busy && <Loading lang={lang} label={lang === "zh" ? "正在读取" : "Loading…"} />}
    </ConfirmDialog>}
  </section>;
}
