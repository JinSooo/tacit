import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CaretRightIcon } from "@phosphor-icons/react";
import { hubRequest } from "../api";
import { dayTitle, localDay, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import { SettingsError } from "../settings/controls";
import { EmptyPage, Loading } from "../ui/States";
import { useResource } from "../useResource";
import { requestErrorMessage } from "../words";
import { reportWords } from "./words";

export type LogPage<T> = { entries: T[]; next: string | null };

export function useLogPage<T extends { id: string }>(load: (cursor?: string) => Promise<LogPage<T>>, poll = 0) {
  const first = useCallback(() => load(), [load]);
  const [revision, setRevision] = useState(0);
  const { data, error } = useResource(`log:${revision}`, first, poll);
  const [held, hold] = useState<LogPage<T>>();
  const [older, setOlder] = useState<LogPage<T>>();
  const [busy, setBusy] = useState(false);
  const paging = useRef(false);
  const [moreError, setMoreError] = useState<unknown>();
  const page = older ?? held ?? data;
  async function more() {
    if (paging.current || !page?.next) return;
    paging.current = true;
    setBusy(true);
    setMoreError(undefined);
    try {
      const added = await load(page.next);
      const existing = new Set(page.entries.map(row => row.id));
      setOlder({ entries: page.entries.concat(added.entries.filter(row => !existing.has(row.id))), next: added.next });
    } catch (error) { setMoreError(() => error); }
    finally { paging.current = false; setBusy(false); }
  }
  const retry = () => setRevision(n => n + 1);
  return { page, error: moreError ?? error, busy, more, retry, hold: (on: boolean) => hold(on ? page : undefined) };
}

export function LogHeader({ note, children }: { note: string; children?: ReactNode }) {
  return <div className="settings-log-header"><p className="muted">{note}</p>{children}</div>;
}

export function LogDays<T extends { at?: string }>({ entries, lang, renderDay }: {
  entries: T[]; lang: Lang; renderDay: (rows: T[]) => ReactNode;
}) {
  const { l } = reportWords(lang);
  const days = new Map<string, T[]>();
  for (const entry of entries) {
    const date = new Date(entry.at ?? ""), day = Number.isFinite(+date) ? toDayKey(date) : "";
    const existing = days.get(day);
    if (existing) existing.push(entry);
    else days.set(day, [entry]);
  }
  return <>{[...days].sort(([a], [b]) => b.localeCompare(a)).map(([day, rows]) => {
    const title = day ? dayTitle(localDay(day), lang) : l("时间未知", "Unknown date");
    return <section className="section log-day" aria-label={title} key={day}>
      <h2 className="section-label">{title}</h2>
      <div className="card">{renderDay(rows)}</div>
    </section>;
  })}</>;
}

export function LogRow({ title, description, icon, count, at, lang, open, toggle, children }: {
  title: ReactNode; description?: ReactNode; icon?: ReactNode; count?: ReactNode; at?: string; lang: Lang; open: boolean; toggle: () => void;
  children?: ReactNode;
}) {
  const date = new Date(at ?? "");
  return <div className="settings-log-entry">
    <button type="button" aria-expanded={open} className="settings-log-summary" onClick={toggle}>
      {icon}
      <span className="settings-log-text"><span>{title}</span>{description && <span className="row-sub">{description}</span>}</span>
      {count && <span className="row-sub">{count}</span>}
      {Number.isFinite(+date) && <time className="row-sub" dateTime={at}>
        {formatTime(at, lang)}
      </time>}
      <CaretRightIcon className="settings-log-caret" size={12} aria-hidden />
    </button>
    {open && <div className="settings-log-detail">{children}</div>}
  </div>;
}

export function LogFooter({ lang, error, pending, empty, next, busy, more, auto, retry, fallback }: {
  lang: Lang; error: unknown; pending: boolean; empty?: string; next?: string | null; busy?: boolean; more?: () => void;
  auto?: boolean; retry?: () => void; fallback?: string;
}) {
  const end = useRef<HTMLDivElement>(null);
  const request = useRef(more);
  request.current = more;
  const failed = Boolean(error);
  const autoPage = auto && typeof IntersectionObserver !== "undefined";
  useEffect(() => {
    if (!autoPage || busy || failed || !next || !end.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        request.current?.();
      }
    });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [autoPage, busy, failed, next]);
  const { l } = reportWords(lang);
  return <>
    {failed && <SettingsError lang={lang} message={requestErrorMessage(error, lang, fallback)} />}
    {failed && !next && retry && <div className="footer"><button type="button" className="button" onClick={retry}>{l("重试", "Retry")}</button></div>}
    {(pending || busy && !autoPage) && <Loading lang={lang} />}
    {empty && !error && !pending && <EmptyPage>{empty}</EmptyPage>}
    {next && <div className="footer" ref={end}>
      {autoPage && !failed ? <Loading lang={lang} /> : <button type="button" className="quiet" disabled={busy} onClick={more}>
        {auto && failed ? l("重试", "Retry") : l("加载更多", "Load more")}
      </button>}
    </div>}
  </>;
}

export function missingSnapshot(state: string | undefined, lang: Lang) {
  const { l } = reportWords(lang);
  switch (state) {
    case "deleted": return l("删除历史记录时，调用正文已一并清空。", "The call content was cleared when its history records were deleted.");
    case "expired": return l("已超过 7 天，正文已清除。", "The call content was cleared after 7 days.");
    case "not_recorded": return l("这次调用发生时没有保存正文，无法还原当时发送的内容。", "This call has no saved content.");
    case "unavailable": return l("当时未能保存正文。", "The call content couldn't be saved.");
    default: return l("找不到当时保存的正文。", "The saved call content is unavailable.");
  }
}

interface Snapshot {
  content_state: string; transport: string; kind: string; request: unknown; response: string | null;
  redactions?: number; response_truncated?: boolean | 0 | 1;
}
export function RunSnapshot({ id, lang }: { id: string; lang: Lang }) {
  const { l } = reportWords(lang);
  const load = useCallback(() => hubRequest<Snapshot | null>("/v1/runtime/calls/" + encodeURIComponent(id), { missing: null }), [id]);
  const { data, error } = useResource(id, load, 5_000);
  if (error) return <SettingsError lang={lang} />;
  if (data === undefined) return <Loading lang={lang} />;
  if (data?.content_state !== "available") return <p className="row-sub">{missingSnapshot(data?.content_state, lang)}</p>;
  const context = data.kind === "context";
  const input = context && data.request && typeof data.request === "object" && "text" in data.request
    ? String(data.request.text) : data.request == null ? "" : JSON.stringify(data.request, null, 2);
  return <>
    {!context && <p className="muted">{data.transport === "cli"
      ? l("这是交给命令行工具的内容；工具内部附加的说明和网络请求不可见。",
        "This is what Tacit sent to the command-line tool. Instructions and requests added by that tool are hidden.")
      : l("这是交给模型服务的请求正文，认证凭据不在其中。", "This is the request body sent to the model service, with credentials excluded.")}</p>}
    {!!data.redactions && <p className="muted">{l(`已隐藏 ${data.redactions} 处可能的密钥。`, `${data.redactions} possible secrets hidden.`)}</p>}
    <details open><summary>{context ? l("当时给出的内容", "Saved content") : l("发送内容", "Request")}</summary>
      <pre className="settings-code">{input}</pre></details>
    {!context && <details><summary>{data.response_truncated ? l("返回内容（仅保留前 128,000 字符）", "First 128,000 characters of the response") : l("返回内容", "Response")}</summary>
      {data.response ? <pre className="settings-code">{data.response}</pre>
        : <p className="muted">{l("尚无可展示的返回内容。", "No response to show yet.")}</p>}</details>}
  </>;
}
