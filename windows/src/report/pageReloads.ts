import { invoke, isTauri } from "@tauri-apps/api/core";

export const reloadReasons = [
  "clear.own_edit", "clear.sync_removed", "clear.sync_reset", "clear.backend",
  "refresh.sync", "refresh.content", "timeline.load", "timeline.changed", "position.restore",
] as const;

export function noteReload(reason: typeof reloadReasons[number]) {
  if (isTauri()) void invoke("note_page_reload", { reason }).catch(() => {});
}
