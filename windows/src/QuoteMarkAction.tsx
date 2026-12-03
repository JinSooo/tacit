import { useCallback, useRef, useState } from "react";
import type { Lang } from "./i18n";
import { api } from "./api";
import type { QuoteSelection } from "./quoteMarks";
import { useResource } from "./useResource";

export function QuoteMarkAction({ selection, generation, lang }: {
  selection: QuoteSelection; generation: number; lang: Lang;
}) {
  const zh = lang === "zh";
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const load = useCallback(async (signal: AbortSignal) => {
    // Dragging through a sentence can emit many selection changes.
    await new Promise(resolve => window.setTimeout(resolve, 150));
    signal.throwIfAborted();
    return api.quoteMarkSelection(selection, generation);
  }, [selection, generation]);
  const { data, error } = useResource(String(revision), load, 30_000);
  const marked = data?.marked;
  const label = marked ? (zh ? "取消重点" : "Unmark as important") : (zh ? "标为重点" : "Mark as important");
  async function save() {
    if (saving.current || marked === undefined || error) return;
    saving.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await api.setQuoteMark(selection, !marked, generation);
    } catch {
      setFailed(true);
    } finally {
      saving.current = false;
      setBusy(false);
      setRevision(value => value + 1);
    }
  }
  if (data?.can_mark === false) return null;
  return <>
    <button type="button" className="text-button" disabled={busy || marked === undefined || Boolean(error)} onClick={() => void save()}>
      {label}
    </button>
    {(Boolean(error) || failed) && <span className="attention" role="status">
      {zh ? "暂时无法更新重点，请重试。" : "Quote marks are unavailable. Try again."}
      {Boolean(error) && <button type="button" className="text-button" onClick={() => setRevision(value => value + 1)}>{zh ? "重试" : "Retry"}</button>}
    </span>}
  </>;
}
