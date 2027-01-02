import { quoteMarkReads, quoteMarkWrite } from "../quote-marks.ts";
import { relistenMembersOp, relistenSetOp } from "../conversation-relisten.ts";
import { agentActions, agentReads } from "../agent-operations.ts";

export const pairingRoles = ["collect", "view", "admin"] as const;
export type PairingRole = typeof pairingRoles[number];
export type DeviceRole = PairingRole | "agent";

export function isPairingRole(value: unknown): value is PairingRole {
  return pairingRoles.some(role => role === value);
}

export const projectionRoles = (role: DeviceRole) => role === "view" || role === "admin";
export const devicePermissionDenied = "当前设备权限不足";

const collectOps = new Set([
  relistenMembersOp, relistenSetOp,
  "ingest", "delete", "sync", "sync.ack", "audio.sync", "audio.sync.ack", "audio.embeddings",
  "audio.skipped", "audio.samples", "audio.lines", "conversations", "conversations.put", "conversation.alias.set", "collector.status", "relay", "operations.capabilities", "operations.publish", "leave",
]);
const projectionOps = new Set(["projection.pull", "projection.ack", "events.subscribe"]);
export const freshRecordReads = new Set([...quoteMarkReads, "records.quote", "records.agent-reads", "decision.history", "decision.history.get", "conversations.detail"]);
export const projectionReads = new Set(["history.shared", "records.get", "records.list", "records.sources", "history.segments", "timeline.query", "timeline.locate", "days.active", "project.evidence", "project.evidence.get", "wechat.forward.match", ...freshRecordReads]);
const agentOps = new Set([...agentReads, ...agentActions, "append", "import", "audit_sync"].map(kind => "agent." + kind));
const statusOps = new Set(["status.get", "diagnostics.get"]);
/** A view device may ask the hub to catch up or organize today's timeline, as the Mac window does; other distill requests stay admin-only. */
export const projectionRequests = new Set(["timeline.catch-up", "timeline.organize-now", "timeline.organize-status"]);
/** 问问只读非私密原文、不写记录，查看及以上权限可用。 */
const viewOps = new Set(["ask", "settings.copy", "backup.transfer"]);
export const historyImportOps = new Set([
  "history.import.begin", "history.import.batch", "history.import.status", "history.import.finish",
  "history.import.changes", "history.import.verify",
]);
const adminOps = new Set([
  "agent.enroll", quoteMarkWrite,
  ...historyImportOps,
  "devices.rename", "devices.role.update", "devices.remove", "devices.pairing.create", "devices.pairing.cancel", "devices.list",
  "privacy.forget.preview", "privacy.forget",
  "records.create", "segment.correct", "segment.delete", "segment.exclude", "project.remove", "distill.request", "audit.list",
  "wechat.chat-link.get", "wechat.chat-link.undo",
  "project.rename", "project.merge", "thread.status",
  "pending.list", "pending.resolve", "facts.create", "facts.detach",
  "distill.list", "audio.purge", "speakers.list", "audio.sample.get",
  "settings.security-events.list", "settings.security-events.ack",
  "settings.hub.get", "settings.hub.put", "settings.models.get", "settings.models.put", "settings.models.local", "settings.models.catalog", "settings.models.test",
  "settings.keys.put", "settings.keys.delete", "settings.general.get", "settings.general.put",
  "settings.relay.get", "settings.relay.put", "settings.relay.test", "audio.settings.get", "audio.settings.put",
  "runtime.models", "runtime.call", "runtime.background",
  "operations.list", "operations.trace", "diagnostic.case.create", "diagnostic.case.get",
]);

export function operationAccess(role: DeviceRole, op: string, manageShared = false): "allow" | "deny" | "unknown" {
  if (op === "shared.write") return role === "view" && manageShared ? "allow" : "deny";
  if (collectOps.has(op)) return role === "agent" ? "deny" : "allow";
  if (projectionOps.has(op)) return role === "collect" ? "deny" : "allow";
  if (op === "records.agent-reads") return role === "admin" ? "allow" : "deny";
  if (projectionReads.has(op) || projectionRequests.has(op) || viewOps.has(op) || op.startsWith("timeline.") || statusOps.has(op)) return projectionRoles(role) ? "allow" : "deny";
  // Only agent and admin identities can use agent.*. Both receive public records only.
  if (agentOps.has(op)) return role === "agent" || role === "admin" ? "allow" : "deny";
  if (adminOps.has(op) || /^(?:facts|pending|settings|devices|runtime|audio\.settings)\./.test(op)) {
    return role === "admin" ? "allow" : "deny";
  }
  return "unknown";
}

/** Request op names are untrusted. Only known protocol names may reach the audit log. */
export function auditOp(op: string) {
  if (op === "shared.write") return op;
  return [collectOps, projectionOps, projectionReads, projectionRequests, viewOps, agentOps, statusOps, adminOps].some(group => group.has(op)) ? op : "unknown_op";
}
