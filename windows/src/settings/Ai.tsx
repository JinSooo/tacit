import { useVisual, visionConfig } from "./Visual";
import { useState } from "react";
import { CaretRightIcon, SlidersHorizontalIcon, SparkleIcon, SquaresFourIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { tiers as textTasks, type ModelTask } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { AgentTools } from "./AgentTools";
import { dateTime, LinkRow, Message, Section } from "./controls";
import { ManagementNotice, savedKey } from "./Models";
import { managementRestriction } from "./remoteWords";
import { modelWords, taskName } from "./ModelWords";
import { ScheduleLink } from "./Schedule";
import { ServiceIcon } from "../ui/ServiceIcon";
import { keyAddress } from "./keyAddress";
import { configPreset, serviceName } from "./ServicePicker";
import { useSettings } from "./pages";

export function Ai() {
  const { lang, ready, generation, canManage, open, remote, snapshot } = useSettings();
  const t = settingsWords(lang);
  const { l } = t;
  const w = modelWords(lang);
  const models = useResource(`models-overview:${generation}`, api.models, 30_000, ready && canManage);
  const health = useResource(`models-health:${generation}`, api.serviceStatus, 30_000, ready && canManage);
  const schedule = useResource(`models-usage:${generation}`, api.generalSettings, 30_000, ready && canManage);
  const [expanded, setExpanded] = useState(false);
  const info = models.data;
  const hasVision = !remote && !!info?.tier_info?.vision;
  const visual = useVisual(hasVision);
  const tiers: ModelTask[] = hasVision ? [...textTasks, "vision"] : [...textTasks];
  const configs = info?.tiers && { ...info.tiers, vision: visionConfig(info.tiers, visual.data) };
  const current = configs?.minute;
  const distill = health.data?.distill;
  const failure = visibleModelError(distill);
  const cooldown = distill?.cooldown;
  // Only relay has separate instructions for models and AI tools.
  if (ready && !canManage && managementRestriction(snapshot?.remote) !== "relay") return <Section><ManagementNotice /></Section>;
  return <>
    <Section title={w.summarize}>
      {!ready ? <Message attention>{t.unavailable}</Message>
        : !canManage ? <ManagementNotice button={false} />
        : info?.model_keys && info.revision == null && info.config_error ? <Message attention>{w.recovery}</Message>
        : current && info && configs ? (() => {
          const names = [...new Set(tiers.map(tier => serviceName(configs[tier], info, lang)))];
          const missing = info.model_keys && textTasks.find(tier => keyAddress(configs[tier]) && savedKey(info, configs[tier])?.set !== true);
          const problem = info.config_error ? (remote ? w.modelRequired : w.invalid)
            : missing ? l(`${serviceName(configs[missing], info, lang)} 需要设置密钥`, `Enter a key for ${serviceName(configs[missing], info, lang)}`)
            : failure && modelErrorText(failure.error, lang);
          const last = dateTime(distill?.last_ok_at, lang);
          const pause = cooldown && Date.parse(cooldown.until) > Date.now() && (cooldown.kind === "budget"
            ? l("已到今日用量上限，明天 0 点恢复整理。", "Daily limit reached. Summaries resume at midnight.")
            : l(`暂停整理，${dateTime(cooldown.until, lang)} 后重试。`, `Summaries paused. Retrying after ${dateTime(cooldown.until, lang)}.`));
          const status = [tiers.every(tier => configs[tier].model === current.model) ? current.model : undefined,
            pause || problem || (last ? `${w.latest} ${last}` : health.error ? t.unavailable : w.waiting)].filter(Boolean).join(" · ");
          return <>
            <LinkRow icon={names.length > 1 ? <SlidersHorizontalIcon size={26} /> : <ServiceIcon id={configPreset(current, info)?.id ?? current.provider} size={30} />}
              title={names.join(l("、", ", "))} detail={status} attention={problem || pause ? "detail" : undefined} open={() => open({ page: "models" })}>
              {info.model_keys && <button type="button" className="button" aria-label={l("更换服务，应用于全部任务", "Change service for all tasks")}
                onClick={() => open({ page: "changeModel" })}>{w.change}</button>}
            </LinkRow>
            <div className="row link-row">
              <button type="button" className="row-link" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                <span className="row-icon" aria-hidden><SquaresFourIcon size={19} /></span>
                <span className="row-text">{w.tasks}</span>
                <span className="row-value">{l(`${tiers.length} 项任务`, `${tiers.length} tasks`)}</span>
                <CaretRightIcon className="row-caret" size={14} aria-hidden />
              </button>
            </div>
            {expanded && tiers.map(tier => <LinkRow key={tier} title={taskName(tier, lang, info)}
              value={`${serviceName(configs[tier], info, lang)} · ${configs[tier].model}` +
                (tier === "vision" && ["off", "paused"].includes(visual.data?.selected ?? "") ? l(" · 待确认", " · Pending") : "")} open={() => open({ page: "modelTask", id: tier })} />)}
          </>;
        })() : <LinkRow icon={<SparkleIcon size={19} />} title={info ? l("选择 AI 模型", "Choose an AI model") : w.models}
          detail={info ? l("不设置也可以记录、搜索和查看原文。", "Recording, search, and original records work without a model.")
            : models.error || !ready ? t.unavailable : undefined} open={() => open({ page: info ? "changeModel" : "models" })} />}
      {canManage && <ScheduleLink usage={schedule.data?.model_usage} />}
    </Section>
    <AgentTools key={generation} />
  </>;
}
