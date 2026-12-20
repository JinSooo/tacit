import { useEffect, useRef, useState } from "react";
import { actOnWeChatImport, nextWeChatImport, watchWeChatImport } from "../api";
import type { Lang } from "../i18n";
import type { ImportAction, ImportView } from "./types";
import { importTimeRange, importWords } from "./words";

export function WeChatImport({ lang }: { lang: Lang }) {
  const [view, setView] = useState<ImportView | null>(null);
  const [saving, setSaving] = useState(false);
  const request = useRef(Promise.resolve());
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    const refresh = () => {
      request.current = request.current.then(async () => {
        if (!active.current) return;
        const next = await nextWeChatImport();
        if (active.current) setView(next);
      }).catch(() => {});
    };
    const subscription = watchWeChatImport(refresh);
    void subscription.then(refresh, refresh);
    return () => {
      active.current = false;
      void subscription.then(stop => stop(), () => {});
    };
  }, []);

  if (!view) return null;
  const act = (action: ImportAction) => {
    if (action.type === "save" || action.type === "retry") setSaving(true);
    request.current = request.current.then(async () => {
      if (!active.current) return;
      const next = await actOnWeChatImport(view.ticket, action);
      if (active.current) setView(next);
    }).catch(() => {}).finally(() => { if (active.current) setSaving(false); });
  };
  return <WeChatImportDialog key={view.ticket} lang={lang} view={view} saving={saving} act={act} />;
}

export function WeChatImportDialog({ lang, view, act, saving = false }: {
  lang: Lang; view: ImportView; act: (action: ImportAction) => void; saving?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const doAct = useRef(act);
  const [name, setName] = useState<string>();
  const words = importWords(lang);
  doAct.current = act;

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>("[data-import-focus]")?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (saving) {
      dialog.current?.querySelector<HTMLElement>("[data-import-progress]")?.focus();
      return;
    }
    if (view.state === "saved") {
      dialog.current?.querySelector<HTMLElement>("h2")?.focus();
      const timer = window.setTimeout(() => doAct.current({ type: "close" }), 1200);
      return () => window.clearTimeout(timer);
    }
    if (view.state === "retry") dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [view.state, saving]);

  return <dialog className="wechat-import" aria-label={words.title} ref={dialog}
    onCancel={event => { event.preventDefault(); act({ type: "close" }); }}>
    {saving ? <div role="status" aria-label={words.save} tabIndex={-1} data-import-progress><progress /></div> :
      view.state === "form" ? <form onSubmit={event => {
        event.preventDefault();
        if (view.canSave) act({ type: "save", name });
      }}>
        <h2>{words.formTitle(view.count, importTimeRange(view.first, view.last, lang))}</h2>
        {view.speakers && <fieldset>
          <legend>{words.who}</legend>
          <div className="wechat-import-speakers">
            {[...view.speakers, words.neither].map((speaker, index) => <label key={index}>
              <input type="radio" name="wechat-owner" checked={view.choice === index}
                data-import-focus={!view.canSave && index === 0 ? "" : undefined}
                onChange={() => act({ type: "choose", choice: index })}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || view.choice === index) return;
                  event.preventDefault();
                  act({ type: "choose", choice: index });
                }} />
              <span>{speaker}</span>
            </label>)}
          </div>
        </fieldset>}
        {view.suggested !== null && <label className="wechat-import-name">
          {words.name}
          <input type="text" value={name ?? view.suggested} onChange={event => setName(event.target.value)} />
        </label>}
        <footer className="dialog-actions">
          <button className="button" type="button" onClick={() => act({ type: "close" })}>{words.cancel}</button>
          <button className="button primary" type="submit" data-import-focus={view.canSave ? "" : undefined} disabled={!view.canSave}>{words.save}</button>
        </footer>
      </form> :
      view.state === "saved" ? <div role="status" className="wechat-import-result">
        <h2 tabIndex={-1}>{view.saved ? words.saved(view.saved) : words.previous(view.previous)}</h2>
        {view.saved > 0 && view.skipped > 0 && <div>{words.skipped(view.skipped)}</div>}
        {view.saved > 0 && view.previous > 0 && <div>{words.previous(view.previous)}</div>}
      </div> :
      view.state === "retry" ? <>
        <div className="attention" role="alert">{words.remaining(view.remaining)}</div>
        <footer className="dialog-actions">
          <button className="button primary" onClick={() => act({ type: "retry" })}>{words.retry}</button>
        </footer>
      </> : <>
        <h2>{words[view.state]}</h2>
        <footer className="dialog-actions">
          <button className="button" data-import-focus onClick={() => act({ type: "close" })}>{words.close}</button>
        </footer>
      </>}
  </dialog>;
}
