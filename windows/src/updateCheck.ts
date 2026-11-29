import type { UpdateCheck } from "./settingsTypes";

export type RawUpdateCheck = { configured: boolean; currentVersion: string; available: boolean; version: string | null };

/** "Not configured" is answered before any network call, so a rejection means the update
 *  source is set but could not be reached (offline, service down). */
export async function updateCheck(check: () => Promise<RawUpdateCheck>): Promise<UpdateCheck> {
  let result: RawUpdateCheck;
  try { result = await check(); }
  catch { return { status: "unreachable" }; }
  if (!result.configured) return { status: "not_configured" };
  return result.available && result.version ? { status: "available", version: result.version } : { status: "current" };
}
