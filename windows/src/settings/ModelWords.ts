import type { Lang } from "../i18n";
import type { ModelSettings, ModelTask } from "../settingsTypes";
import { settingsWords } from "../words";

export function modelWords(lang: Lang) {
  const { l } = settingsWords(lang);
  return {
    summarize: l("AI 处理", "AI processing"),
    models: l("AI 模型", "AI models"),
    change: l("更换服务…", "Change service…"),
    tasks: l("按任务设置模型", "Models by task"),
    schedule: l("处理时间与用量", "Schedule and usage"),
    model: l("模型", "Model"),
    modelDirect: l("修改远端后台的模型设置需要直连。", "Connect directly to change model settings on the remote background service."),
    agentDirect: l("连接 AI 工具需要直连远端后台。", "Connect directly to the remote background service to manage AI tools."),
    backend: l("前往后台服务", "Open Background service"),
    latest: l("最近整理", "Last summary"),
    waiting: l("等待首次完成", "Waiting for the first summary"),
    recovery: l("无法读取模型设置。请先修复或从备份恢复后台的 models.json，再重新打开此页。原来的密钥已保留。",
      "Couldn’t read your model settings. Repair or restore models.json on the host, then reopen this page. Your keys are intact."),
    modelRequired: l("请填写远端后台使用的 API 模型。", "Choose an API model for the remote background service."),
    invalid: l("模型设置有问题，整理会失败，检查后保存一次就能修好。", "Check and save your model settings to resume summaries."),
    revert: l("撤销修改", "Revert changes"),
    apply: l("测试并使用", "Test and apply"),
    test: l("测试连接", "Test connection"),
    set: l("设置…", "Set…"),
    replace: l("更换…", "Replace…"),
    deleteKey: l("删除 API key？", "Delete API key?"),
    configured: l("已设置", "Set"),
    pending: l("待测试", "Pending test"),
    authorized: l("用 OpenRouter 账号授权", "Authorize with OpenRouter"),
    authorizationWaiting: l("等待浏览器授权…", "Waiting for authorization…"),
    authorizationFailed: l("授权未完成。请重试，或直接填写 API key。", "Authorization did not finish. Try again or enter an API key."),
    otherTools: l("其他 AI 工具", "Other AI tools"),
    toolInstructions: l("在其他 AI 工具里连接 Tacit", "Connect Tacit in other AI tools"),
  };
}

export function taskName(tier: ModelTask, lang: Lang, info?: ModelSettings) {
  return lang === "zh" ? info?.tier_info?.[tier]?.label ?? { minute: "实时整理", hour: "每小时汇总", day: "每日时间线", vision: "图片理解" }[tier]
    : { minute: "Live", hour: "Hourly roundup", day: "Daily timeline", vision: "Image understanding" }[tier];
}

export function taskDescription(tier: ModelTask, lang: Lang, info: ModelSettings) {
  return lang === "zh" ? info.tier_info?.[tier]?.description : {
    minute: "Groups new records into tasks and projects every 15 minutes. A faster model works well here.",
    hour: "Updates task details and summarizes progress for each project every hour.",
    vision: "Describes charts, options and errors in window screenshots. Requires your consent before sending images.",
    day: "Writes daily timelines and day overviews, and summarizes earlier history.",
  }[tier];
}
