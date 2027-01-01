import { batch, computed, effect, signal, untracked } from "nsh";
import { api } from "../api";
import type { DistillRequest } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { modelErrorText } from "../modelStatus";
import { canManage, day, generation, lang, offline, ready, revision, t, todayKey } from "../session";
import { coveringRequest, isOrganizingNow } from "./organizeProgress";
import { Button, Failure, Hint, Row } from "../ui/Controls";
import { action, read } from "../useResource";
import { timelineWords } from "./words";

export interface Cooldown {
  kind?: string | null;
  until: string;
}
type Notice = { text: string; failed?: boolean; before?: number };

/** Why organizing waits, and when it goes on by itself (docs/rules/timeline.md). */
export function waitingText({ kind, until }: Cooldown, lang: Lang) {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  if (kind === "budget")
    return l("今天的用量到了上限，明天接着整理。", "Today’s usage limit is reached. Summarizing continues tomorrow.");
  const reasons: Record<string, string> = {
    server_error: l("模型服务这会儿太忙", "The model service is busy right now"),
    timeout: l("模型服务这会儿太忙", "The model service is busy right now"),
    network: l("暂时连不上模型服务", "The model service can’t be reached right now"),
    rate_limited: l("模型服务暂时限流", "The model service is limiting requests"),
    quota: l("模型服务的额度用完了", "The model service quota ran out"),
  };
  const reason = reasons[kind ?? ""],
    time = formatTime(until, lang);
  return reason && time
    ? l(`${reason}，${time} 自动接着整理。`, `${reason}. Tacit will continue at ${time}.`)
    : modelErrorText(kind ?? "", lang);
}
export function unfinishedText(count: number | null | undefined, lang: Lang) {
  if (!count) return undefined;
  return lang === "zh"
    ? `${count} 段没整理成，下一轮自动再试。`
    : count === 1
      ? "1 draft wasn’t organized. Tacit will try again soon."
      : `${count} drafts weren’t organized. Tacit will try again soon.`;
}
export function organizeTitle(lang: Lang, running: boolean, filtered: boolean) {
  const t = timelineWords(lang);
  return running ? t.organizing : filtered ? t.organizeAll : t.organizeNow;
}

/** One reader follows both requests already queued on another device and new
 * clicks. Timers pause in the background and resume immediately on focus. */
export function organization(p: {
  filtered: () => boolean;
  drafts: () => string[] | undefined;
  days: () => string[];
  refresh: () => void;
}) {
  const task = action(),
    message = signal<Notice>(),
    ticket = signal<DistillRequest>();
  const today = () => day() === todayKey();
  const enabled = () => today() && canManage() && !offline();
  const scope = computed(() => [generation(), day(), todayKey()].join("/"));
  let completed: string | undefined;
  effect(() => {
    scope();
    completed = undefined;
    ticket.set(undefined);
    message.set(undefined);
    task.clear();
  });
  const list = read(
    async () => {
      const id = ticket()?.id;
      const [rows, health] = await Promise.all([
        api.requests(),
        id ? api.serviceStatus().catch(() => undefined) : undefined,
      ]);
      return { rows, id, health };
    },
    {
      key: () => scope() + "/" + (ticket()?.id ?? ""),
      enabled: () => ready() && !offline() && (today() || !!p.drafts()?.length),
      interval: () => (ticket() ? 5000 : 10000),
      revision,
    },
  );
  const rows = () => list.value()?.rows ?? [];
  const resumed = computed(() => coveringRequest(rows(), p.days(), "organize_now"));
  const manual = () => ticket() ?? (resumed()?.id !== completed ? resumed() : undefined);
  const progress = computed(() => manual() ?? coveringRequest(rows(), p.days(), "regen_days"));
  const busy = () => task.busy() || !!manual();
  const title = () => organizeTitle(lang(), busy(), p.filtered());
  function finish(latest?: DistillRequest, created?: string) {
    completed = latest?.id ?? ticket()?.id;
    ticket.set(undefined);
    if (latest?.status === "failed") message.set({ text: modelErrorText(latest.error ?? "", lang()), failed: true });
    else {
      const text = unfinishedText(latest?.unfinished_drafts, lang());
      const before = Date.parse(latest?.created_at ?? created ?? "");
      message.set(text ? { text, before: Number.isFinite(before) ? before : undefined } : undefined);
    }
    p.refresh();
  }
  effect(() => {
    const current = ticket(),
      server = list.value();
    if (!enabled() || !server || server.id !== current?.id) return;
    if (!current) {
      const active = resumed();
      if (active && active.id !== completed) ticket.set(active);
      return;
    }
    const latest = server.rows.find((row) => row.id === current.id);
    if (!isOrganizingNow(latest)) {
      untracked(() => batch(() => finish(latest, current.created_at)));
      return;
    }
    const cooldown = server.health?.distill.cooldown;
    if (cooldown && Date.parse(cooldown.until) > Date.now()) message.set({ text: waitingText(cooldown, lang()) });
    else if (server.health || latest?.status === "running") message.set(undefined);
  });
  effect(() => {
    const before = message()?.before,
      drafts = p.drafts();
    if (before !== undefined && drafts && !drafts.some((start) => Date.parse(start) <= before)) message.set(undefined);
  });
  function run() {
    if (!enabled() || busy()) return;
    const at = scope();
    message.set(undefined);
    void task.run(api.organizeNow, ({ request, cooldown, already_organizing }) => {
      if (at !== scope() || !enabled()) return;
      batch(() => {
        if (request && isOrganizingNow(request)) ticket.set(request);
        else if (request) finish(request);
        else list.reload();
        if (cooldown && Date.parse(cooldown.until) > Date.now()) message.set({ text: waitingText(cooldown, lang()) });
        else if (!request && already_organizing) message.set({ text: t("已在整理", "Already organizing") });
      });
    });
  }
  return { enabled, busy, title, progress, message, run, error: task.error, manual };
}

type State = ReturnType<typeof organization>;
export function OrganizeButton(p: { state: State }) {
  return <Button id="organize" kind="plain" label={p.state.title()} disabled={p.state.busy()} onPress={p.state.run} />;
}
export function OrganizeNotice(p: { state: State }) {
  return (
    <Row wrap style={{ paddingHorizontal: 28 }}>
      {p.state.message() ? (
        <Hint id="organize-message" danger={p.state.message()?.failed}>
          {p.state.message()?.text}
        </Hint>
      ) : null}
      {p.state.error() ? (
        <Failure
          error={p.state.error()}
          retry={p.state.run}
          fallback={t("整理没能完成，请检查模型设置。", "Summarizing failed. Check your model settings.")}
        />
      ) : null}
    </Row>
  );
}
