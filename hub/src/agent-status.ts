import { toLocalIso } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { publicRecord } from "./record-catalog.ts";
import { hubStatus } from "./status.ts";

/**
 * What an AI tool may know about Tacit's own health: times, counts and fixed categories. Device names, file paths,
 * model settings and anything about private records stay out.
 */
export function agentStatus(hub: HubDB, now = Date.now()) {
  const { distill, audio } = hubStatus(hub, { port: null, now });
  const newest = hub.db.prepare<[], { t_received: string }>(
    `SELECT r.t_received FROM records r WHERE ${publicRecord} ORDER BY r.rowid DESC LIMIT 1`).get();
  const failure = distill.last_error && !distill.last_error.recovered ? distill.last_error : null;
  return {
    checked_at: toLocalIso(now),
    last_record_received_at: newest?.t_received ?? null,
    recordings: audio.transcription && { waiting: audio.transcription.pending, failed: audio.transcription.failed },
    summaries: {
      last_run_at: distill.last_round_at,
      days_waiting: distill.needs_regen.days,
      model_ready: distill.config_error === null,
      paused: distill.cooldown && { reason: distill.cooldown.kind, until: distill.cooldown.until },
      last_error: failure && { code: failure.error, at: failure.at },
    },
  };
}
