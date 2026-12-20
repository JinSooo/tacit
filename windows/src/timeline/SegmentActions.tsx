import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, RequestError } from "../api";
import type { DayView, TimelineItem } from "../backendTypes";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { MenuItem, MenuSeparator } from "../ui/Menu";
import { requestErrorMessage, words } from "../words";
import { completeHint } from "../ui/hints";
import { timelineWords } from "./words";
import { noteDiagnosticButton } from "../report/actions";

/** What a confirmation is about. The backend checks all of it again before it changes anything. */
export interface SegmentTarget { date: string; id: string; title: string; description: string; t_start: string; record_ids: string[]; generation: number }
type Action = "rewrite" | "withdraw" | "delete";
interface Request { action: Action; target: SegmentTarget; changed?: boolean; key: number }

/** Only a segment with a start and distinct originals can be named without doubt. */
export function segmentTarget(item: TimelineItem, date: string, generation: number): SegmentTarget | undefined {
  const ids = item.record_ids ?? [];
  if (!ids.length || new Set(ids).size !== ids.length || !Number.isFinite(Date.parse(item.t_start)) || item.kind === "focus") return undefined;
  return { date, id: item.id, title: item.title, description: item.description ?? item.excerpt ?? "", t_start: item.t_start, record_ids: ids, generation };
}

/** The same segment after the day was read again. Undefined if it is gone, split, or exactly what was confirmed before. */
export function updatedTarget(target: SegmentTarget, page: DayView | null): SegmentTarget | undefined {
  if (!page || page.date !== target.date) return undefined;
  const drafts = page.drafts ?? [], draftIds = new Set(drafts.map(item => item.id));
  const current = [...drafts, ...(page.detail?.items ?? []).filter(item => !draftIds.has(item.id))];
  const originals = new Set(target.record_ids);
  const related = current.filter(item => item.record_ids?.some(id => originals.has(id)));
  if (related.length !== 1) return undefined;
  const next = segmentTarget(related[0], target.date, target.generation);
  if (!next || next.id !== target.id && !target.record_ids.every(id => next.record_ids.includes(id))) return undefined;
  const same = next.id === target.id && Date.parse(next.t_start) === Date.parse(target.t_start) && next.description === target.description
    && next.record_ids.length === originals.size && next.record_ids.every(id => originals.has(id));
  return same ? undefined : next;
}

const keyOf = (target: SegmentTarget) => JSON.stringify([target.date, target.id, target.t_start, target.record_ids]);

interface SegmentActions {
  /** Undefined where this segment cannot be changed from here. */
  offer: (item: TimelineItem, date: string) => SegmentTarget | undefined;
  open: (action: Action, target: SegmentTarget) => void;
  /** Deleted on screen at once. It only comes back if the backend refused. */
  hidden: (item: TimelineItem, date: string) => boolean;
}
const Context = createContext<SegmentActions>({ offer: () => undefined, open: () => {}, hidden: () => false });
export const useSegmentActions = () => useContext(Context);

export function SegmentActionsProvider({ generation, allowed, lang, changed, children }: {
  generation: number; allowed: boolean; lang: Lang; changed: () => void; children: ReactNode;
}) {
  const t = timelineWords(lang);
  const [request, setRequest] = useState<Request>();
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string>();
  const current = useRef(generation);
  const sequence = useRef(0);
  const opened = useRef(false);
  opened.current = !!request;

  const open = useCallback((action: Action, target: SegmentTarget, changed = false) => {
    setNotice(undefined);
    setRequest({ action, target, changed, key: ++sequence.current });
  }, []);

  useEffect(() => {
    if (current.current === generation) return;
    current.current = generation;
    setDeleting(new Set());
    setRequest(open => {
      if (open) setNotice(t.connectionChanged);
      return undefined;
    });
  }, [generation, t.connectionChanged]);

  const actions = useMemo<SegmentActions>(() => ({
    offer: (item, date) => allowed ? segmentTarget(item, date, generation) : undefined,
    open: (action, target) => {
      if (action !== "withdraw") noteDiagnosticButton(action === "rewrite" ? "segment.rewrite.open" : "segment.delete.open");
      open(action, target);
    },
    hidden: (item, date) => deleting.size > 0 && deleting.has(keyOf({
      date, id: item.id, t_start: item.t_start, record_ids: item.record_ids ?? [], title: "", description: "", generation,
    })),
  }), [allowed, generation, deleting, open]);

  /** The backend may spend seconds organizing before it can write, so the answer is not waited for. */
  async function remove(target: SegmentTarget) {
    const key = keyOf(target);
    setDeleting(previous => new Set([...previous, key]));
    setRequest(undefined);
    try {
      await api.deleteSegment(target);
      completeHint("timeline");
      changed();
    } catch (error) {
      setDeleting(previous => new Set([...previous].filter(value => value !== key)));
      if (current.current !== target.generation) return setNotice(t.connectionChanged);
      const status = error instanceof RequestError ? error.status : 0;
      if (status === 404) {
        changed();
        setNotice(t.gone);
      } else if (status === 409) {
        const result = await api.day(target.date).then(page => ({ page }), error => ({ error }));
        const page = "page" in result ? result.page : undefined;
        changed();
        const updated = page && updatedTarget(target, page);
        if (current.current !== target.generation) setNotice(t.connectionChanged);
        else if (updated && !opened.current) open("delete", updated, true);
        else setNotice("error" in result ? requestErrorMessage(result.error, lang) : t.changedAndGone);
      } else setNotice(status === 403 ? t.denied : status === 429 ? t.deleteLimit : requestErrorMessage(error, lang));
    }
  }

  return <Context.Provider value={actions}>
    {children}
    {request && <SegmentActionDialog key={request.key} request={request} lang={lang} close={notice => { setRequest(undefined); setNotice(notice); }}
      remove={target => void remove(target)} changedElsewhere={changed} />}
    {notice && <div className="toast" role="alert">{notice}
      <button type="button" className="link" onClick={() => setNotice(undefined)}>{words(lang).gotIt}</button></div>}
  </Context.Provider>;
}

function SegmentActionDialog({ request: { action, target: initial, changed: reopened }, lang, close, remove, changedElsewhere }: {
  request: Request; lang: Lang; close: (notice?: string) => void; remove: (target: SegmentTarget) => void; changedElsewhere: () => void;
}) {
  const t = timelineWords(lang), common = words(lang);
  const composition = useCompositionGuard();
  const [target, setTarget] = useState(initial);
  const [text, setText] = useState(initial.description);
  const [changed, setChanged] = useState(!!reopened);
  const [busy, setBusy] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const [failure, setFailure] = useState<string>();
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const description = text.trim();
  const invalidDescription = Array.from(description).length > 160 || /[\x00-\x1f\x7f]/u.test(description);
  const valid = action !== "rewrite" || !!description && description !== target.description;

  async function reload() {
    try {
      const page = await api.day(target.date);
      if (!alive.current) return;
      changedElsewhere();
      const updated = updatedTarget(target, page);
      if (!updated) return close(t.changedAndGone);
      setTarget(updated);
      setChanged(true);
      setNeedsReload(false);
    } catch (error) {
      if (!alive.current) return;
      changedElsewhere();
      // Keep the draft and require a fresh segment before retrying the write.
      setNeedsReload(true);
      setFailure(requestErrorMessage(error, lang));
    }
  }
  async function submit() {
    if (busy) return;
    setFailure(undefined);
    if (needsReload) {
      setBusy(true);
      await reload();
      if (alive.current) setBusy(false);
      return;
    }
    if (!valid) return;
    if (action === "delete") return remove(target);
    if (action === "rewrite" && invalidDescription) {
      setFailure(lang === "zh" ? "请写一句不超过 160 字的描述" : "Write a single-line description of up to 160 characters.");
      return;
    }
    setBusy(true);
    try {
      if (action === "rewrite") await api.correctSegment(target, description);
      else await api.excludeSegment(target);
      completeHint("timeline");
      changedElsewhere();
      if (alive.current) close();
    } catch (error) {
      if (!alive.current) return;
      const status = error instanceof RequestError ? error.status : 0;
      if (status === 409) await reload();
      else if (status === 404) { changedElsewhere(); close(t.gone); }
      else setFailure(status === 403 ? t.denied : requestErrorMessage(error, lang));
      if (alive.current) setBusy(false);
    }
  }
  const title = action === "rewrite" ? t.rewriteTitle : action === "withdraw" ? t.withdrawTitle : t.removeTitle;
  return <ConfirmDialog title={title} close={() => { if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); if (composition.canSubmit()) void submit(); }}>
      {changed && <p className="muted" role="status">{t.changed}</p>}
      <p><strong>{target.title}</strong></p>
      {(action !== "rewrite" || changed) && target.description && <p className="muted">{target.description}</p>}
      {action === "rewrite" ? <textarea {...composition.inputEvents} autoFocus rows={4} aria-label={t.description} value={text} disabled={busy} onChange={event => setText(event.target.value)} />
        : <p className={action === "withdraw" ? "muted" : undefined}>{action === "withdraw" ? t.withdrawExplanation : t.removeCount(target.record_ids.length)}</p>}
      {failure && <p role="alert" className="attention">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus={action !== "rewrite"} disabled={busy} onClick={() => close()}>{common.cancel}</button>
        <button type="submit" className={needsReload ? "button" : action === "delete" ? "button attention" : "button primary"} disabled={busy || composition.composing || !needsReload && !valid}>
          {needsReload ? common.retry : action === "rewrite" ? busy ? t.saving : common.save : action === "withdraw" ? t.withdrawConfirm : common.delete}</button>
      </div>
    </form>
  </ConfirmDialog>;
}

/** The same actions in the same order, in the right-click menu, under an opened segment and in the details pane. */
export function SegmentMenuItems({ target, story, lang }: { target?: SegmentTarget; story?: () => void; lang: Lang }) {
  const t = timelineWords(lang), { open } = useSegmentActions();
  return <>
    {story && <MenuItem onSelect={story}>{words(lang).taskHistory}</MenuItem>}
    {story && target && <MenuSeparator />}
    {target && <>
      <MenuItem onSelect={() => open("rewrite", target)}>{t.rewrite}</MenuItem>
      <MenuItem onSelect={() => open("withdraw", target)}>{t.withdraw}</MenuItem>
      <MenuSeparator />
      <MenuItem danger onSelect={() => open("delete", target)}>{t.remove}</MenuItem>
    </>}
  </>;
}

export function SegmentActionRow({ target, story, lang, children }: { target?: SegmentTarget; story?: () => void; lang: Lang; children?: ReactNode }) {
  const t = timelineWords(lang), { open } = useSegmentActions();
  if (!story && !target && !children) return null;
  return <div className="activity-actions">
    {story && <button type="button" className="link" onClick={story}>{words(lang).taskHistory}</button>}
    {children}
    {target && <>
      <button type="button" className="quiet" onClick={() => open("rewrite", target)}>{t.rewrite}</button>
      <button type="button" className="quiet" onClick={() => open("withdraw", target)}>{t.withdraw}</button>
      <button type="button" className="quiet attention delete-activity" onClick={() => open("delete", target)}>{t.remove}</button>
    </>}
  </div>;
}
