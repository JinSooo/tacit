import { createContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { native } from "../api";
import { noteReload } from "../report/pageReloads";
import { speakerDisplayName } from "../audioWords";
import { Loading } from "../ui/States";
import type { Lang } from "../i18n";
import type { TranscriptRow } from "../record/transcript";
import { SegmentCutFlow } from "./flow";
import { cutInterval, cutLineKey, deliveryLabel, overlaps, type CutSelection } from "./model";
import { clearCutResources, confirmCutWithdrawal, withdrawCutOwners, type CutWithdrawal } from "./withdrawal";
import { cutWords } from "./words";
import "./sheet.css";

export const CutAccess = createContext<{
  open?: (rows: TranscriptRow[], selection: CutSelection, dismiss: (roots: string[]) => void) => void;
} | null>(null);

export function SegmentCutProvider({ allowed, generation, lang, refresh, children }: {
  allowed: boolean; generation: number; lang: Lang; refresh: () => void; children: ReactNode;
}) {
  const [window, setWindow] = useState<{ flow: SegmentCutFlow; generation: number }>();
  const active = useRef<SegmentCutFlow>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useLayoutEffect(() => () => {
    active.current?.dispose();
    active.current = null;
  }, [generation]);
  useEffect(() => {
    if (!native) return;
    const subscription = listen<CutWithdrawal & { ticket?: string }>("segment-cut-withdraw", ({ payload }) => {
      void confirmCutWithdrawal(payload.ticket, () => {
        withdrawCutOwners(payload);
        if (payload.all) {
          noteReload("clear.sync_removed");
          refreshRef.current();
        }
      }).catch(error => console.error("Could not confirm viewer withdrawal", error));
    }).catch(error => { console.error("Could not listen for viewer withdrawal", error); });
    return () => { void subscription.then(stop => stop?.()); };
  }, []);

  function open(rows: TranscriptRow[], selection: CutSelection, dismissed: (roots: string[]) => void) {
    if (active.current) return;
    const flow = new SegmentCutFlow(rows, selection, generation, roots => {
      withdrawCutOwners({ all: false, roots, origins: [] });
      clearCutResources();
      noteReload("clear.own_edit");
      refreshRef.current();
    }, roots => {
      active.current = null;
      setWindow(undefined);
      dismissed(roots);
    });
    active.current = flow;
    setWindow({ flow, generation });
    void flow.start();
  }

  const current = window?.generation === generation ? window : undefined;
  // Keep the transcript focusable until showModal() remembers the opener. The
  // active-flow guard in open() rejects a second request while the sheet is up.
  return <CutAccess.Provider value={{ open: allowed ? open : undefined }}>
    {children}
    {current && <SegmentCutSheet flow={current.flow} lang={lang} />}
  </CutAccess.Provider>;
}

function SegmentCutSheet({ flow, lang }: { flow: SegmentCutFlow; lang: Lang }) {
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot);
  const t = cutWords(lang);
  const dialog = useRef<HTMLDialogElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const sheet = dialog.current!;
    const opener = document.activeElement;
    sheet.showModal();
    return () => {
      sheet.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    const target = actions.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? dialog.current;
    target?.focus({ preventScroll: true });
  }, [state.phase]);

  const plan = "plan" in state ? state.plan : undefined;
  const names = (target: string) => plan?.names?.[target]?.trim() || t.otherDevice;
  const canConfirm = Boolean(plan?.known && plan.ready);
  const title = state.phase === "receipt" ? t.withdrawn : state.phase === "rereading" ? t.rereading
    : "changes" in state && state.changes ? t.changed : t.check;
  const pair = (name: string, detail: string, problem = false) => <div className="cut-pair">
    <span>{name}</span><span className={problem ? "attention" : "muted"}>{detail}</span>
  </div>;
  const group = (title: string, devices: string[]) => devices.length > 0 && pair(title, devices.map(names).join(lang === "zh" ? "、" : ", "));
  return <dialog className="segment-cut-sheet" ref={dialog} aria-label={title}
    onCancel={event => { event.preventDefault(); flow.close(); }}>
    {plan && <div className="cut-content">
      <h2>{title}</h2>
      {plan.recordings.map((source, index) => <section key={index} className="cut-recording">
        {pair(names(source.device.target), cutInterval(plan.commit.cut))}
        {source.context.map(line => {
          const key = cutLineKey(line.id);
          return <div key={key} className="cut-line" data-removed={line.removed}>
            <span className="muted">{line.speaker && speakerDisplayName(line.speaker, lang)}</span>
            <span>{line.text}</span>
            {line.removed && overlaps(line, plan.removed) && <span className="muted">{t.overlap}</span>}
            {"changes" in state && state.changes?.has(key) && <span className="cut-changed">{t.rowChanged}</span>}
          </div>;
        })}
      </section>)}
      <div className="cut-devices">
        {group(t.cacheOnly, plan.copies.filter(copy => copy.role === "viewer").map(copy => copy.target))}
        {group(t.backup, plan.copies.filter(copy => copy.role === "backup").map(copy => copy.target))}
        {group(t.expired, plan.recordings.filter(source => source.expired).map(source => source.device.target))}
        {group(t.untouched, plan.copies.filter(copy => copy.role === "unverified").map(copy => copy.target))}
      </div>
      <div><p>{t.permanent}</p><p className="muted">{t.outside}</p></div>
    </div>}
    {state.phase === "receipt" && <div className="cut-content">
      <h2>{title}</h2>
      {state.items.map((item, index) => {
        const label = deliveryLabel(item);
        return <div key={index}>{pair(item.name?.trim() || t.otherDevice, t[label], label === "failed")}</div>;
      })}
      <p className="muted">{t.offline}</p>
      <div><strong>{t.irreversible}</strong><p className="muted">{t.irreversibleItems}</p></div>
    </div>}
    {state.phase === "loading" && <Loading lang={lang} />}
    {state.phase === "rereading" && <p role="status">{t.rereading}</p>}
    {state.phase === "failed" && <p role="alert" className="attention">{t[state.failure]}</p>}
    <div className="dialog-actions" ref={actions}>
      {plan ? <>
        {!canConfirm && <span className="cut-wait muted" role="status">{plan.ready ? t.review : t.waiting}</span>}
        <button className="button" disabled={state.phase !== "preview"} onClick={flow.close}>{t.cancel}</button>
        <button className="button attention" disabled={state.phase !== "preview" || !canConfirm} onClick={() => void flow.confirm(plan.commit)}>
          {state.phase === "confirming" ? t.confirming : t.delete(plan.removed.length)}
        </button>
      </> : <button className="button" onClick={flow.close}>{t.close}</button>}
    </div>
  </dialog>;
}
