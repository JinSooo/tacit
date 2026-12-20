import type { Lang } from "./i18n";
import type { ServiceStatus } from "./settingsTypes";
import { settingsWords } from "./words";

const userErrors = new Set(["auth", "key_unbound", "quota", "bad_request", "config_error", "cli_missing", "cli_failed",
  "cli_not_logged_in", "cli_outdated", "cli_model_unavailable", "cli_runtime_missing"]);

export const isModelErrorCode = (text: string) => /^[a-z_]+(?::[1-5][0-9]{2})?$(?![\s\S])/.test(text);

export function modelErrorText(error: string, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (error.split(":")[0]) {
    case "key_unbound": return l("这个服务地址还没有对应的密钥。请到「设置 › AI」里填写。", "This service address has no matching key. Enter one in Settings › AI.");
    case "content_refused": return l("模型服务的内容审核没让这段内容通过，已跳过。", "The model service's content review declined this content, so it was skipped.");
    case "auth": return l("API key 没设置或无效；用账号登录的，请确认已登录。", "Check your API key or sign in if you connect with an account.");
    case "quota": return l("模型服务的额度用完了，充值或额度恢复后会自动继续。", "The model service quota ran out. Summarizing will resume when quota is available.");
    case "bad_request": return l("模型服务拒绝了请求，请检查模型名、地址和思考强度。", "The model service rejected the request. Check the model name, address, and reasoning effort.");
    case "config_error": return l("模型设置有问题，请检查后重新保存。", "Check your model settings and save them again.");
    case "test_invalid": return l("模型名或地址无效。地址要是完整的 http 或 https 链接，不能带用户名、密码或问号后的参数。", "The model name or address is invalid. Enter a full HTTP or HTTPS URL without a username, password, or query parameters.");
    case "test_busy": return l("上一次测试还没结束", "A test is already running.");
    case "cli_missing": return l("没找到所选的命令行工具，请安装并登录，或改用 API。", "Install and sign in to the selected command-line tool, or switch to an API provider.");
    case "cli_not_logged_in": return l("所选的命令行工具没登录，请在终端登录后再测试。", "Sign in to the selected command-line tool in Terminal, then test again.");
    case "cli_outdated": return l("命令行工具不支持所需的参数，请升级后再试。", "The command-line tool doesn't support a required option. Update it and try again.");
    case "cli_model_unavailable": return l("当前账号用不了所选的模型，请换个模型名再试。", "The selected model is unavailable to your account. Try a different model name.");
    case "cli_runtime_missing": return l("找不到命令行工具需要的 Node.js，请重新安装该工具或 Node.js。", "The command-line tool couldn't find Node.js. Reinstall the tool or Node.js.");
    case "cli_command_too_long": return l("这次整理的内容太多，用 npm 装的 Claude Code 传不过去，请改用 Claude Code 的原生安装版。", "This request is too large for the npm-installed Claude Code. Install the native Claude Code instead.");
    case "cli_failed": return l("命令行工具没能完成请求，可以展开查看原因或重新测试。", "The command-line tool couldn't complete the request. View the reason or test again.");
    case "cli_network": return l("命令行工具连不上模型服务，请检查网络或代理。", "The command-line tool couldn't reach the model service. Check your network or proxy.");
    case "network": return l("连不上模型服务，请检查地址、网络或代理。", "Can't reach the model service. Check the service address, network, or proxy.");
    case "timeout": return l("模型服务一直没有回应，请检查网络或稍后再试。", "The model service didn't respond. Check your network or try again later.");
    case "rate_limited": return l("请求太频繁，模型服务暂时限流，稍后会自动重试。", "The model service is limiting requests. Tacit will retry automatically.");
    case "server_error": return l("模型服务暂时出错，稍后会自动重试。", "The model service encountered an error. Tacit will retry automatically.");
    case "schema_mismatch":
    case "invalid_json": return l("模型返回的内容不合格式，可以换个模型试试。", "The model returned an unexpected format. Try a different model.");
    case "usage_record_failed": return l("整理记录没能保存，请检查磁盘空间。", "The summary couldn't be saved. Check your disk space.");
    default: return l("整理没能完成，请检查模型设置。", "Summarizing failed. Check your model settings.");
  }
}

export function visibleModelError(status: ServiceStatus["distill"] | undefined) {
  if (status?.config_error) return { error: "config_error", tier: null };
  const failure = status?.last_error;
  if (!failure || failure.recovered) return;
  if (userErrors.has(failure.error.split(":")[0])) return failure;
  const lastOk = failure.tier_last_ok_at === undefined ? status.last_ok_at : failure.tier_last_ok_at;
  const since = Date.parse(lastOk ?? "");
  if (!Number.isFinite(since) || Date.now() - since >= 3_600_000) return failure;
}
