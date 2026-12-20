import type { StatusSnapshot } from "../backendTypes";

export function canDeleteRecentRecords(snapshot?: StatusSnapshot): boolean {
  const remote = snapshot?.remote;
  return snapshot?.hub.state === "running" && !snapshot.initialHistoryChoice && !remote?.binding_error && !remote?.frozen
    && !remote?.recovery && !remote?.switching && (remote?.mode !== "remote"
      // The preview and confirmed deletion are direct-only operations.
      || remote.role === "admin" && remote.channel?.kind === "direct");
}
