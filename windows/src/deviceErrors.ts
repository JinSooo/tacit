import { RequestError } from "./api";
import type { Lang } from "./i18n";
import { settingsWords } from "./words";

export function serviceActionMessage(message: string | undefined, lang: Lang) {
  // Settings actions can report a Hub sentence. Keep internal codes and diagnostics out of the UI.
  const internal = /中枢|线程|提炼|注入|档位|存储操作失败|\b(?:tier|token|bearer|schema|hello|sqlite|stack|ocr|hub(?:_id)?|thread|distill|inject|agent|DecodingError|codingPath|debugDescription|NSURLErrorDomain|WebSocket|HPKE|X25519)\b|Error Domain|models\.json|\bHTTP\s+[0-9]{3}\b|\b(?:traceback|exception|fatal error)\s*[:(]/i;
  if (!message || message.length > 120 || !/\p{Script=Han}/u.test(message) || /\p{Cc}|[（(]\s*\d+\s*[）)]/u.test(message) || internal.test(message)) {
    return undefined;
  }
  if (lang === "zh") return message;
  switch (message) {
    case "不能移除最后一台管理设备": return "Keep at least one device with management access.";
    case "手机只能使用采集权限": return "This phone supports collection access only.";
  }
}

export function deviceActionMessage(cause: unknown, fallback: string, lang: Lang) {
  if (!(cause instanceof RequestError)) return fallback;
  const message = serviceActionMessage(cause.serviceCode, lang);
  if (message) return message;
  const { l } = settingsWords(lang);
  if (cause.reason === "permission_denied") return l("当前设备权限不足", "This device lacks permission");
  if (cause.reason === "timed_out") return l("后台服务没有响应", "The background service didn't respond");
  if (cause.status >= 500) return l("后台服务出错了，请稍后重试。", "The background service encountered an error. Try again shortly.");
  switch (cause.status) {
    case 0: return l("连不上后台服务", "Can't reach background service");
    case 401:
    case 403: return l("访问权限不足或身份已失效，请检查连接设置。", "Access was denied or has expired. Check your connection settings.");
    case 404: return l("这个版本的后台服务暂不支持此功能。", "This feature is unavailable in this version of the background service.");
    case 409: return l("操作正在进行，请稍后再试。", "An operation is in progress. Try again shortly.");
    case 413: return l("响应过大，请缩小查询范围", "Response too large. Narrow the search.");
    default: return fallback;
  }
}
