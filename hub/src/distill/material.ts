import { MAC_SCREEN_SOURCE } from "../../../packages/record/desktop-sources.ts";
import { isAgentSessionRecord, SKELETON_SOURCES } from "../record-sources.ts";
import type { RecordV1 } from "../../../packages/record/index.ts";
import { sessionMaterial } from "../../../packages/record/session-dialogue.ts";
import { spokenByUser } from "../../../packages/record/session-text.ts";
import { redactString } from "../redact.ts";
import { approvalReview } from "./session-purpose.ts";

export function skeletonMaterial(source: string, effectiveSource?: string) {
  return SKELETON_SOURCES.has(source) && (effectiveSource !== "manual.correction" || source === "android.usage");
}

/** 只清理明确的采集包装，不修改原始记录；引用仍须回原文逐字验证。 */
export function materialBody(record: Pick<RecordV1, "source" | "body" | "context">): string {
  let body = record.body;
  if (record.source === MAC_SCREEN_SOURCE && record.context?.app === "com.openai.codex" && body.startsWith("Skip to content\n")) {
    const conversation = /^(?:You said:|ChatGPT said:)\s*$/m.exec(body);
    if (conversation) body = body.slice(conversation.index);
  }
  if (isAgentSessionRecord(record.source, record.context)) {
    if (approvalReview(body)) return "";
    body = sessionMaterial(body, record.context?.extra?.session_turn_ms);
    body = body.replace(/(^|\n\n)\[我\] ([\s\S]*?)(?=\n\n\[(?:我|AI)\] |$)/g, (_all, prefix: string, value: string) => {
      const cleaned = spokenByUser(value);
      return cleaned ? `${prefix}[我] ${cleaned}` : "";
    });
  }
  // 存量原文可能来自旧版过滤器，生成新模型输入时同样走当前规则。
  return redactString(body).text;
}
