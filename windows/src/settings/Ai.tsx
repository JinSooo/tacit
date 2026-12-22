import { VisualSettings } from "./Visual";
import { useState } from "react";
import { CaretRightIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { tiers } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { AgentTools } from "./AgentTools";
import { dateTime, LinkRow, Message, Section } from "./controls";
import { DirectNotice, savedKey } from "./Models";
import { modelWords, taskName } from "./ModelWords";
import { ScheduleLink } from "./Schedule";
import { ServiceIcon } from "../ui/ServiceIcon";
import { configPreset, keyAddress, serviceName } from "./ServicePicker";
import { useSettings } from "./pages";

export function Ai() {
  const { lang, ready, generation, canManage, open, remote } = useSettings();
  const t = settingsWords(lang);
  const { l } = t;
  const w = modelWords(lang);
  const models = useResource(`models-overview:${generation}`, api.models, 30_000, ready && canManage);
  const health = useResource(`models-health:${generation}`, api.serviceStatus, 30_000, ready && canManage);
  const schedule = useResource(`models-usage:${generation}`, api.generalSettings, 30_000, ready && canManage);
  const [expanded, setExpanded] = useState(false);
  const info = models.data;
  const configs = info?.tiers;
  const current = configs?.minute;
  const distill = health.data?.distill;
  const failure = visibleModelError(distill);
  const cooldown = distill?.cooldown;
  return <>
    <Section title={w.summarize}>
      {!ready ? <Message attention>{t.unavailable}</Message>
        : !canManage ? <DirectNotice button={false} />
        : info?.model_keys && info.revision == null && info.config_error ? <Message attention>{w.recovery}</Message>
        : current && info && configs ? (() => {
          const names = [...new Set(tiers.map(tier => serviceName(configs[tier], info, lang)))];
          const missing = info.model_keys && tiers.find(tier => keyAddress(configs[tier]) && savedKey(info, configs[tier])?.set !== true);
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
              {info.model_keys && <button type="button" className="button" aria-label={l("更换全部任务的服务", "Change the service for all tasks")} onClick={() => open({ page: "changeModel" })}>{w.change}</button>}
            </LinkRow>
            <div className="row link-row">
              <button type="button" className="row-link" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                <span className="row-text">{w.tasks}</span>
                <span className="row-value">{l("3 项任务", "3 tasks")}</span>
                <CaretRightIcon className="row-caret" size={14} aria-hidden />
              </button>
            </div>
            {expanded && tiers.map(tier => <LinkRow key={tier} title={taskName(tier, lang, info)}
              value={`${serviceName(configs[tier], info, lang)} · ${configs[tier].model}`} open={() => open({ page: "modelTask", id: tier })} />)}
          </>;
        })() : <LinkRow title={info ? l("选择整理模型", "Choose a summary model") : w.models}
          detail={info ? l("不设置也可以记录、搜索和查看原文。", "Recording, search, and original records work without a model.")
            : models.error || !ready ? t.unavailable : undefined} open={() => open({ page: info ? "changeModel" : "models" })} />}
      {canManage && <ScheduleLink usage={schedule.data?.model_usage} />}
    </Section>
    {!remote && <VisualSettings key={info?.revision ?? generation} model lang={lang} />}
    <AgentTools key={generation} />
  </>;
}
