import { computed, effect, signal } from "nsh";
import { api, RequestError } from "../api";
import type { Project, SecurityEvent } from "../backendTypes";
import { formatDateTime } from "../dates";
import { canManage, failed, generation, lang, ready, remote, revision, settings, status, t } from "../session";
import { Button, Failure, Hint, Icon, Label, Row, Stack } from "../ui/Controls";
import { action, read } from "../useResource";
import { BackupReminder } from "./BackupReminder";
import { FirstRead } from "./FirstRead";
import { BackendWatch, noticeSlot, securityEventText, type BackendState } from "./notice";
import { PendingNotice } from "./PendingNotice";
import { SetupChecklist } from "./SetupChecklist";
import { UpdateNotice } from "./UpdateNotice";

const cli: Record<string, string> = { "claude-cli": "claude-code", "codex-cli": "codex" };
export function timelineNotices() {
  const options = { enabled: ready, interval: 30000, key: () => String(generation()), revision };
  const service = read(api.serviceStatus, options);
  const tools = read(api.agents, { ...options, enabled: () => ready() && !remote() });
  const models = read(api.models, options),
    pending = read(api.pending, { ...options, enabled: canManage });
  const events = read(api.securityEvents, options),
    update = read(api.updateNotice, { interval: 30000 });
  const acknowledged = signal(new Set<string>()),
    celebrating = signal(false);
  const event = computed(() => events.value()?.find((item) => !acknowledged().has(item.id)));
  const watch = new BackendWatch(),
    backend = signal<BackendState>("unknown");
  effect(() => {
    const error = service.error();
    const silent = failed() || (error instanceof RequestError && error.status === 0);
    const seen = remote()
      ? "ready"
      : status()?.hub.state === "failed" || silent
        ? "failed"
        : status()?.hub.state === "starting"
          ? "preparing"
          : service.value()
            ? "ready"
            : "unknown";
    const next = watch.update(seen, Date.now());
    backend.set(next);
    if (next !== seen) {
      const timer = setTimeout(() => backend.set(watch.update(seen, Date.now())), BackendWatch.grace);
      return () => clearTimeout(timer);
    }
  });
  const health = () => (backend() === "ready" ? service.value()?.distill : undefined);
  const model = () => models.value()?.tiers?.minute;
  const missing = () => {
    const provider = cli[model()?.provider ?? ""];
    return (
      !!health() &&
      !health()?.last_ok_at &&
      !remote() &&
      !!provider &&
      tools.value()?.find((tool) => tool.id === provider)?.installed === false
    );
  };
  const microphone = () =>
    !status()?.settings?.audio
      ? undefined
      : status()?.audio?.micIssue === "blocked"
        ? ("blocked" as const)
        : ("ok" as const);
  const slot = computed(() =>
    noticeSlot({
      backend: backend(),
      missingPermission: microphone() === "blocked",
      health: health(),
      modelMissing: missing(),
      pending: !!pending.value()?.length,
    }),
  );
  return {
    service,
    tools,
    models,
    pending,
    events,
    update,
    event,
    acknowledged,
    celebrating,
    backend,
    health,
    model,
    missing,
    microphone,
    slot,
  };
}
export function TimelineNotice(p: {
  data: ReturnType<typeof timelineNotices>;
  projects: Project[];
  today: boolean;
  atTop: boolean;
}) {
  const s = p.data,
    message = () => {
      const hub = status()?.hub;
      return hub?.state === "failed" ? hub.message : undefined;
    };
  return (
    <>
      {s.event() ? (
        <SecurityNotice event={s.event()!} done={(id) => s.acknowledged.update((ids) => new Set(ids).add(id))} />
      ) : null}
      <SetupChecklist
        slot={s.slot()}
        backend={{ state: s.backend(), message: message() }}
        microphone={s.microphone()}
        health={s.health()}
        modelMissing={s.missing()}
        model={canManage() ? s.model() : undefined}
        atTop={p.atTop}
        celebrate={s.celebrating.set}
        offersTools={
          !!s.tools.value()?.some((tool) => tool.installed) && !s.tools.value()?.some((tool) => tool.connected)
        }
      />
      {p.today ? (
        <FirstRead
          count={s.service.value()?.agent_reads_today}
          atTop={p.atTop}
          yields={s.slot() !== "none" || s.celebrating()}
        />
      ) : null}
      {!remote() ? <BackupReminder records={s.service.value()?.records?.total} /> : null}
      {s.update.value() ? <UpdateNotice version={s.update.value()!.version} /> : null}
      {s.slot() === "pending" ? <PendingNotice items={s.pending.value() ?? []} projects={p.projects} /> : null}
    </>
  );
}

function SecurityNotice(p: { event: SecurityEvent; done: (id: string) => void }) {
  const job = action();
  function acknowledge() {
    const id = p.event.id;
    void job.run(
      async () => {
        try {
          await api.ackSecurityEvent(id);
        } catch (error) {
          if (!(error instanceof RequestError && error.status === 404)) throw error;
        }
      },
      () => p.done(id),
    );
  }
  return (
    <Stack>
      <Row wrap>
        <Icon name="shield-check" />
        <Label flex={1}>{securityEventText(p.event.action, lang())}</Label>
        <Hint>{formatDateTime(p.event.at, lang())}</Hint>
        <Button kind="link" label={t("查看设备", "View devices")} onPress={() => settings("devices")} />
        <Button kind="link" id="ack-event" label={t("知道了", "Got it")} disabled={job.busy()} onPress={acknowledge} />
      </Row>
      <Failure error={job.error()} />
    </Stack>
  );
}
