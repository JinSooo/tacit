import buttonSchema from "../../packages/diagnostics/button-ids.json";
import eventSchema from "../../packages/diagnostics/operation-event.schema.json";

export const recentRetentionMs = 7 * 86_400_000;
export const recentOperations = ["audio.recording.state", "audio.recording.read_failure", "sync.result", "ui.button"] as const;
export const recentOperationCapabilities = { recent_events: 1 };
export const isRecentOperation = (name: string) => recentOperations.some(operation => operation === name);
export const isObservation = (name: string) => name === "capture.state" || isRecentOperation(name);

// SQL values are the fixed protocol vocabulary above, independent of the request.
export const recentOperationSQL = "(" + recentOperations.map(name => `'${name}'`).join(",") + ")";
export const recentCutoffSQL = (alias = "") => `(${alias}operation NOT IN ${recentOperationSQL} OR ${alias}started_ms>?)`;

const attrs = eventSchema.properties.attrs.properties;
const buttonIDs = new Set(buttonSchema.oneOf.map(button => button.const));
const readErrors = new Set(["read_failed", "device_lost", "permission", "unknown"]);
const syncOutcomes: Record<string, string> = {
  succeeded:"succeeded", waiting:"unknown", skipped:"cancelled", revoked:"cancelled", failed:"failed",
};

export function readRecentAttributes(operation: string, outcome: unknown, raw: Record<string, unknown>): Record<string, string> | null {
  if (Object.keys(raw).length !== 1) return null;
  const [field, value] = Object.entries(raw)[0]!;
  if (typeof value !== "string") return null;
  switch (operation) {
    case "audio.recording.state":
      return field === "recording_state" && attrs.recording_state.enum.includes(value) && outcome === "succeeded" ? { [field]: value } : null;
    case "audio.recording.read_failure":
      return field === "error_code" && readErrors.has(value) && outcome === "failed" ? { [field]: value } : null;
    case "sync.result":
      return field === "sync_result" && Object.hasOwn(syncOutcomes, value) && outcome === syncOutcomes[value] ? { [field]: value } : null;
    case "ui.button":
      return field === "button_id" && buttonIDs.has(value) && outcome === "succeeded" ? { [field]: value } : null;
    default:
      return null;
  }
}
