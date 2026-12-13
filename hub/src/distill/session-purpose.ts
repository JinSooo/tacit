import type { HubDB } from "../db.ts";
import { recordRoot } from "../record-catalog.ts";

/** 与 Agent 指标的默认排除集合共用；只识别机器协议，不能凭项目目录排除正常开发。 */
export const DEFAULT_EXCLUDED_TOOLS = new Set(["accuracy-eval", "release-check", "qa-readonly", "test"]);

// Legacy Codex approval sessions contain a copy of the parent conversation,
// including nested speaker markers. Check the envelope before parsing any turns.
const approvalHeaders = [
  "[我] The following is the Codex agent history whose request action you are assessing.",
  "[我] The following is the Codex agent history added since your last approval assessment.",
];
export const approvalReview = (body: string) => approvalHeaders.some(header => body.startsWith(header));
const hasHeader = (alias: string) => approvalHeaders.map(header =>
  `substr(${alias}.body,1,${header.length})='${header.replaceAll("'", "''")}'`).join(" OR ");
// frameKey groups plain IDs and their '#' suffixes. Restrict the indexed
// source_ref range before checking membership. '$' immediately follows '#'.
export function sessionPartsSql(row: string, key: string) {
  return `${row}.source_ref>=${key} AND ${row}.source_ref<${key}||'$'
    AND (${row}.source_ref=${key} OR ${row}.source_ref>=${key}||'#')`;
}

// A reply can be a separate hour or overflow part without the protocol header.
function notApprovalRoot(row: string) {
  const session = `substr(${row}.source_ref,1,instr(${row}.source_ref||'#','#')-1)`;
  return `(${row}.source<>'codex.session' OR (
    NOT (${hasHeader(row)}) AND NOT EXISTS (
      SELECT 1 FROM records review WHERE review.source='codex.session'
        AND ${sessionPartsSql("review", session)}
        AND review.id<>${row}.id AND (${hasHeader("review")})
    )))`;
}
export const notApprovalReviewSql = notApprovalRoot("r");
export const notApprovalVersionSql = `CASE WHEN r.source='manual.correction' THEN
  NOT EXISTS(SELECT 1 FROM records orig WHERE orig.id=(${recordRoot("r")}) AND NOT ${notApprovalRoot("orig")})
  ELSE ${notApprovalReviewSql} END`;
// A user fact can outlive the frame's assignment. Never let the fact or a
// correction of its source reattach a record the user removed from this task.
export const acceptedByThreadSql = (thread: "?" | "f.thread_id") => `NOT EXISTS(
  SELECT 1 FROM frame_records fr JOIN frame_rejections x ON x.frame_id=fr.frame_id
  WHERE fr.record_id=(${recordRoot("r")}) AND x.thread_id=${thread})`;
export const contextFactSql = `NOT EXISTS(SELECT 1 FROM json_each(f.evidence) cited
  JOIN records r ON r.id=cited.value
  WHERE NOT (${notApprovalVersionSql}) OR NOT (${acceptedByThreadSql("f.thread_id")}))`;

export function isApprovalRecord(hub: HubDB, root: string) {
  return !!hub.db.prepare(`SELECT 1 FROM records r WHERE r.id=? AND NOT ${notApprovalReviewSql}`).get(root);
}

export function excludedSession(body: string, context?: { extra?: Record<string, unknown> }) {
  if (approvalReview(body)) return true;
  const tool = context?.extra?.tool;
  if (typeof tool === "string" && DEFAULT_EXCLUDED_TOOLS.has(tool)) return true;
  if (/\[tacit-tool-session:(accuracy-eval|release-check|qa-readonly|test)\]/.test(body)) return true;
  // 旧评测记录没有显式来源；专用 MCP 名与脚本生成的答题协议必须同时出现。
  return /mcp__tacit_eval__/.test(body) && /答案字段为[\s\S]*evidence_ids/.test(body) ||
    /\[我\] <pasted_content\b[\s\S]*# MCP Server Instructions[\s\S]*^## tacit_eval\s*$/m.test(body);
}
export function requestOnly(text: string) {
  return /^(?:同意(?:现在)?(?:更新正式库)?|继续(?:吧)?|安装(?:吧)?|可以|好的?|OK|确认|执行吧|怎么又不跑了|咋又不跑了|又卡住了)[。！!？?\s]*$/i.test(text.trim())
    || /^(?:ok|okay|yes|sure|continue|go ahead|go on|proceed|sounds good|do it|lgtm|approved|install it)[\p{P}\s]*$/iu.test(text.trim());
}
