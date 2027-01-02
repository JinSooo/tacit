import { computed, signal } from "nsh";
import { api } from "../api";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { canEdit, generation, lang as language, ready, remote as isRemote, status, subpage } from "../session";
import { tiers as textTasks, type ModelTask } from "../settingsTypes";
import { Button, Group, Hint, Icon, ServiceIcon, Setting } from "../ui/Controls";
import { read } from "../useResource";
import { settingsWords } from "../words";
import { AgentTools } from "./AgentTools";
import { dateTime, Link } from "./controls";
import { ManagementNotice } from "./ManagementNotice";
import { savedKey } from "./modelEditor";
import { managementRestriction } from "./remoteWords";
import { modelWords, taskName } from "./ModelWords";
import { ScheduleLink } from "./Schedule";
import { keyAddress } from "./keyAddress";
import { configPreset, serviceName } from "./ServicePicker";
import { readVisual, visionConfig } from "./Visual";

export function Ai() {
  const lang = language(),
    w = modelWords(lang),
    t = settingsWords(lang),
    { l } = t;
  const options = { enabled: canEdit, key: () => String(generation()), interval: 30000 };
  const models = read(api.models, options),
    service = read(api.serviceStatus, options),
    schedule = read(api.generalSettings, options);
  const expanded = signal(false),
    hasVision = () => !isRemote() && !!models.value()?.tier_info?.vision;
  const visual = readVisual(hasVision);
  const summary = computed(() => {
    const remote = isRemote(),
      info = models.value(),
      health = { error: service.error() };
    if (!info?.tiers) return;
    const tiers: ModelTask[] = hasVision() ? [...textTasks, "vision"] : [...textTasks];
    const configs = { ...info.tiers, vision: visionConfig(info.tiers, visual.data()) },
      current = configs.minute;
    const distill = service.value()?.distill,
      failure = visibleModelError(distill),
      cooldown = distill?.cooldown;
    const names = [...new Set(tiers.map((tier) => serviceName(configs[tier], info, lang)))];
    const missing =
      info.model_keys &&
      textTasks.find((tier) => keyAddress(configs[tier]) && savedKey(info, configs[tier])?.set !== true);
    const problem = info.config_error
      ? remote
        ? w.modelRequired
        : w.invalid
      : missing
        ? l(
            `${serviceName(configs[missing], info, lang)} 需要设置密钥`,
            `Enter a key for ${serviceName(configs[missing], info, lang)}`,
          )
        : failure && modelErrorText(failure.error, lang);
    const last = dateTime(distill?.last_ok_at, lang);
    const pause =
      cooldown &&
      Date.parse(cooldown.until) > Date.now() &&
      (cooldown.kind === "budget"
        ? l("已到今日用量上限，明天 0 点恢复整理。", "Daily limit reached. Summaries resume at midnight.")
        : l(
            `暂停整理，${dateTime(cooldown.until, lang)} 后重试。`,
            `Summaries paused. Retrying after ${dateTime(cooldown.until, lang)}.`,
          ));
    const status = [
      tiers.every((tier) => configs[tier].model === current.model) ? current.model : undefined,
      pause || problem || (last ? `${w.latest} ${last}` : health.error ? t.unavailable : w.waiting),
    ]
      .filter(Boolean)
      .join(" · ");

    return { names, tiers, configs, current, status, attention: !!(problem || pause), info };
  });
  return (
    <>
      {ready() && !canEdit() && managementRestriction(status()?.remote) !== "relay" ? (
        <ManagementNotice />
      ) : (
        <>
          <Group rows title={w.summarize}>
            {!ready() ? (
              <Hint danger>{t.unavailable}</Hint>
            ) : !canEdit() ? (
              <ManagementNotice button={false} />
            ) : models.value()?.model_keys && models.value()?.revision == null && models.value()?.config_error ? (
              <Hint danger>{w.recovery}</Hint>
            ) : summary() ? (
              <>
                <Link
                  to={{ page: "models" }}
                  leading={
                    summary()!.names.length > 1 ? (
                      <Icon name="sliders-horizontal" size={24} />
                    ) : (
                      <ServiceIcon
                        id={configPreset(summary()!.current, summary()!.info)?.id ?? summary()!.current.provider}
                        size={28}
                      />
                    )
                  }
                  title={summary()!.names.join(l("、", ", "))}
                  detail={summary()!.status}
                  attention={summary()!.attention}
                  trailing={
                    summary()?.info.model_keys ? (
                      <Button label={w.change} id="change-service" onPress={() => subpage({ page: "changeModel" })} />
                    ) : undefined
                  }
                />
                <Setting
                  expanded={expanded()}
                  id="ai-tasks"
                  icon="sliders-horizontal"
                  title={w.tasks}
                  onPress={() => expanded.update((v) => !v)}
                >
                  <Hint>{l(summary()!.tiers.length + " 项任务", summary()!.tiers.length + " tasks")}</Hint>
                </Setting>
                {expanded() ? (
                  <Each of={summary()!.tiers} key={(v) => v}>
                    {(tier) => (
                      <Link
                        to={{ page: "modelTask", id: tier() }}
                        title={taskName(tier(), lang, summary()!.info)}
                        value={
                          serviceName(summary()!.configs[tier()], summary()!.info, lang) +
                          " · " +
                          summary()!.configs[tier()].model +
                          (tier() === "vision" && ["off", "paused"].includes(visual.data()?.selected ?? "")
                            ? l(" · 待确认", " · Pending")
                            : "")
                        }
                      />
                    )}
                  </Each>
                ) : null}
              </>
            ) : (
              <Link
                icon="sparkle"
                title={models.value() ? l("选择 AI 模型", "Choose an AI model") : w.models}
                detail={
                  models.value()
                    ? l(
                        "不设置也可以记录、搜索和查看原文。",
                        "Recording, search, and original records work without a model.",
                      )
                    : models.error()
                      ? t.unavailable
                      : undefined
                }
                to={{ page: models.value() ? "changeModel" : "models" }}
              />
            )}
            {canEdit() ? <ScheduleLink usage={schedule.value()?.model_usage} /> : null}
          </Group>
          <AgentTools />
        </>
      )}
    </>
  );
}
