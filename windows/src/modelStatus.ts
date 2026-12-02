import type { Lang } from "./i18n";
import type { ServiceStatus } from "./settingsTypes";
import { settingsWords } from "./words";

const userErrors = new Set(["auth", "quota", "bad_request", "config_error", "cli_missing", "cli_failed",
  "cli_not_logged_in", "cli_outdated", "cli_model_unavailable", "cli_runtime_missing", "cli_command_too_long"]);

export function modelErrorText(error: string, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (error.split(":")[0]) {
    case "auth": return l("请检查 API key，或确认所选工具已经登录。", "Check your API key or sign in to the selected tool.");
    case "quota": return l("模型服务的额度用完了，恢复后会自动继续。", "The model service ran out of quota. Summarizing will resume when quota is available.");
    case "bad_request": return l("模型服务拒绝了请求，请检查模型名、地址和思考强度。", "The service rejected the request. Check the model name, address, and reasoning effort.");
    case "config_error": return l("模型设置有问题，请检查后重新保存。", "Check your model settings and save them again.");
    case "test_invalid": return l("模型名或地址无效，请检查后再测试。", "The model name or address is not valid. Check them and test again.");
    case "test_busy": return l("已有一次测试在运行，请等它结束后再试。", "A test is already running. Try again when it finishes.");
    case "cli_missing": return l("没找到所选的命令行工具，请安装并登录。", "Install and sign in to the selected command-line tool.");
    case "cli_not_logged_in": return l("命令行工具没登录，请在终端登录后再试。", "Sign in to the selected command-line tool in your terminal.");
    case "cli_outdated": return l("命令行工具版本太旧，请升级后再试。", "Update the selected command-line tool and try again.");
    case "cli_model_unavailable": return l("当前账号用不了所选的模型，请换个模型名再试。", "The selected model is unavailable to your account. Try a different model.");
    case "cli_runtime_missing": return l("命令行工具找不到 Node.js，请重新安装该工具或 Node.js。", "The command-line tool could not find Node.js. Reinstall the tool or Node.js.");
    case "cli_command_too_long": return l("这次整理的内容太多，用 npm 装的 Claude Code 传不过去，请改用 Claude Code 的原生安装版。", "This request is too large for the npm-installed Claude Code. Install the native Claude Code instead.");
    case "cli_failed": return l("命令行工具没能完成请求，请重新测试。", "The command-line tool could not complete the request. Test the connection again.");
    case "cli_network":
    case "network": return l("连不上模型服务，请检查地址、网络或代理。", "Can’t reach the model service. Check the service address, network, or proxy.");
    case "timeout": return l("模型服务一直没有回应，请检查网络或稍后再试。", "The model service did not respond. Check your network or try again later.");
    case "rate_limited": return l("模型服务暂时限制了请求，稍后会自动重试。", "The model service is limiting requests. Tacit will retry automatically.");
    case "server_error": return l("模型服务暂时出错，稍后会自动重试。", "The model service encountered an error. Tacit will retry automatically.");
    case "schema_mismatch":
    case "invalid_json": return l("模型返回的内容格式不对，可以换个模型试试。", "The model returned an unexpected format. Try a different model.");
    case "usage_record_failed": return l("整理记录没能保存，请检查磁盘空间。", "Tacit couldn’t save the summary. Check your disk space.");
    default: return l("请检查模型设置后再试。", "Check your model settings and try again.");
  }
}

export function visibleModelError(status: ServiceStatus["distill"] | undefined) {
  if (status?.config_error) return { error: "config_error", tier: null };
  const failure = status?.last_error;
  if (!failure || failure.recovered) return;
  if (userErrors.has(failure.error.split(":")[0])) return failure;
  const since = Date.parse(failure.tier_last_ok_at ?? status?.enabled_at ?? failure.at);
  if (Date.now() - since >= 3_600_000) return failure;
}
