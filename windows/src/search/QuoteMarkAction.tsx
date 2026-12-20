import { useCallback, useEffect, useRef, useState } from "react";
import type { Lang } from "../i18n";
import { api } from "../api";
import { rememberQuoteMarks, type QuoteSelection } from "./quoteMarks";
import { useResource } from "../useResource";

export function QuoteMarkAction({ selection, generation, lang, onExpired }: {
  selection: QuoteSelection; generation: number; lang: Lang; onExpired: () => void;
}) {
  const zh = lang === "zh";
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef<AbortController>(null);
  useEffect(() => () => saving.current?.abort(), []);
  const load = useCallback(async (signal: AbortSignal) => {
    // Dragging through a sentence can emit many selection changes.
    await new Promise(resolve => window.setTimeout(resolve, 150));
    signal.throwIfAborted();
    return api.quoteMarkSelection(selection, generation);
  }, [selection, generation]);
  const { data, error } = useResource(JSON.stringify([selection, generation, revision]), load);
  const [receipt, setReceipt] = useState<{ marked: boolean; before: typeof data }>();
  const marked = receipt && receipt.before === data ? receipt.marked : data?.marked;
  const expired = data && "body_expired" in data && data.body_expired === true;
  useEffect(() => { if (expired) onExpired(); }, [expired, onExpired]);

  async function save() {
    if (saving.current || !data?.can_mark || error || expired) return;
    const controller = new AbortController();
    saving.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const result = await api.setQuoteMark(selection, !marked, generation);
      if (controller.signal.aborted) return;
      if ("body_expired" in result && result.body_expired === true) onExpired();
      else {
        setReceipt({ marked: result.marked, before: data });
        if (!marked && result.marked) rememberQuoteMarks(generation, true);
      }
    } catch {
      if (!controller.signal.aborted) {
        setReceipt(undefined);
        setFailed(true);
        setRevision(value => value + 1);
      }
    } finally {
      saving.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <>
    {!error && !expired && data?.can_mark === true && <button type="button" className="quiet" disabled={busy} onClick={() => void save()}>
      {marked ? (zh ? "取消重点" : "Unmark as important") : (zh ? "标为重点" : "Mark as important")}
    </button>}
    {(Boolean(error) || failed) && <span className="attention" role="status">
      {zh ? "暂时无法更新重点。" : "Quote marks are unavailable."}
      <button type="button" className="link" onClick={() => {
        setFailed(false);
        setReceipt(undefined);
        setRevision(value => value + 1);
      }}>{zh ? "重试" : "Retry"}</button>
    </span>}
  </>;
}
