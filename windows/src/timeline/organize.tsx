import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { DistillRequest } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { modelErrorText } from "../modelStatus";
import { requestErrorMessage } from "../words";
import { timelineWords } from "./words";

export interface Cooldown { kind?: string | null; until: string }
type Notice = { text: string; failed?: boolean; before?: number };

/** Why organizing waits, and when it goes on by itself (docs/rules/timeline.md). */
export function waitingText({ kind, until }: Cooldown, lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  if (kind === "budget") return l("今天的用量到了上限，明天接着整理。", "Today’s usage limit is reached. Summarizing continues tomorrow.");
  const reasons: Record<string, string> = {
    server_error: l("模型服务这会儿太忙", "The model service is busy right now"), timeout: l("模型服务这会儿太忙", "The model service is busy right now"),
    network: l("暂时连不上模型服务", "The model service can’t be reached right now"),
    rate_limited: l("模型服务暂时限流", "The model service is limiting requests"), quota: l("模型服务的额度用完了", "The model service quota ran out"),
  };
  const reason = reasons[kind ?? ""], time = formatTime(until, lang);
  return reason && time ? l(`${reason}，${time} 自动接着整理。`, `${reason}. Tacit will continue at ${time}.`) : modelErrorText(kind ?? "", lang);
}
export function unfinishedText(count: number | null | undefined, lang: Lang) {
  if (!count) return undefined;
  return lang === "zh" ? `${count} 段没整理成，下一轮自动再试。`
    : count === 1 ? "1 draft wasn’t organized. Tacit will try again soon." : `${count} drafts weren’t organized. Tacit will try again soon.`;
}
const isRunning = (request?: DistillRequest | null) => request?.status === "queued" || request?.status === "running";

export function isOrganizingNow(request?: DistillRequest | null) {
  return request?.kind === "organize_now" && isRunning(request);
}

export function coversDraft(request: DistillRequest | undefined, start: string, newest: boolean) {
  if (!request || !isRunning(request)) return false;
  if (request.kind !== "organize_now") return newest;
  const asked = Date.parse(request.created_at ?? ""), began = Date.parse(start);
  return Number.isFinite(asked) && Number.isFinite(began) ? began <= asked : newest;
}

export function organizeTitle(lang: Lang, running: boolean, filtered: boolean) {
  const t = timelineWords(lang);
  return running ? t.organizing : filtered ? t.organizeAll : t.organizeNow;
}

/** "Organize now": asks for all of today's drafts, then follows the request until it is done. */
export function useOrganize({ lang, enabled, changed, activeRequest, drafts }: {
  lang: Lang; enabled: boolean; changed: () => void; activeRequest?: DistillRequest; drafts?: number[];
}) {
  const [request, setRequest] = useState<DistillRequest>();
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const reread = useRef(changed);
  reread.current = changed;
  // The list is polled less often than the request we are following. A stale list must
  // neither hide a new click nor resurrect a request we have already seen finish.
  const manual = isOrganizingNow(request) ? request
    : isOrganizingNow(activeRequest) && activeRequest?.id !== request?.id ? activeRequest : undefined;
  useEffect(() => {
    if (drafts && notice?.before !== undefined && !drafts.some(start => start < notice.before!)) setNotice(undefined);
  }, [drafts, notice]);

  const id = manual?.id;
  useEffect(() => {
    if (!enabled || !id) return;
    let active = true, reading = false;
    async function follow() {
      if (reading || !active) return;
      reading = true;
      const [requests, status] = await Promise.all([api.requests(), api.serviceStatus().catch(() => undefined)]).catch(() => []);
      reading = false;
      if (!active || !requests) return;
      const latest = requests.find(request => request.id === id), cooldown = status?.distill.cooldown;
      if (cooldown && Date.parse(cooldown.until) > Date.now()) setNotice({ text: waitingText(cooldown, lang) });
      else if (latest?.status === "failed") setNotice({ text: modelErrorText(latest.error ?? "", lang), failed: true });
      else if (latest?.status === "done") {
        const text = unfinishedText(latest.unfinished_drafts, lang);
        const before = Date.parse(latest.created_at ?? manual?.created_at ?? "");
        setNotice(text ? { text, before: Number.isFinite(before) ? before : undefined } : undefined);
      } else if (latest?.status === "running") setNotice(undefined);
      setRequest(latest ?? { ...manual!, status: "done" });
      if (!isRunning(latest)) { active = false; reread.current(); }
    }
    void follow();
    const timer = window.setInterval(() => void follow(), 5_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [enabled, id, lang]);

  const start = useCallback(async () => {
    setAsking(true);
    setNotice(undefined);
    try {
      const { request, already_organizing, cooldown } = await api.organizeNow();
      if (request && isOrganizingNow(request)) setRequest(request);
      if (cooldown) setNotice({ text: waitingText(cooldown, lang) });
      else if (already_organizing) setNotice({ text: lang === "zh" ? "已在整理" : "Already organizing" });
      reread.current();
    } catch (error) {
      const fallback = lang === "zh" ? "整理没能完成，请检查模型设置。" : "Summarizing failed. Check your model settings.";
      setNotice({ text: requestErrorMessage(error, lang, fallback), failed: true });
    } finally {
      setAsking(false);
    }
  }, [lang]);
  return { running: asking || enabled && !!manual, manual: enabled ? manual : activeRequest, notice, start: () => void start() };
}

export function OrganizeButton({ state, filtered, lang }: { state: ReturnType<typeof useOrganize>; filtered: boolean; lang: Lang }) {
  // A filter only changes what is shown. Organizing always covers all of today's drafts, so the button says so.
  return <button type="button" className="button" disabled={state.running} onClick={state.start}>{organizeTitle(lang, state.running, filtered)}</button>;
}
