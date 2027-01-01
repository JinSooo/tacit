import type { RelaySettings } from "../settingsTypes";
export const OFFICIAL_SYNC_URL = "https://sync.tacit.jinso.top";
export type MailboxMode = "official-sync" | "custom-sync";

export function mailboxMode(settings?: Pick<RelaySettings, "sync" | "url">): MailboxMode {
  return settings?.sync && settings.url !== OFFICIAL_SYNC_URL ? "custom-sync" : "official-sync";
}
/** Without another device there is nothing to connect, unless a mailbox is set up already. */
export function showsRelayConnections(
  canManage: boolean,
  otherDevices: number,
  relay?: RelaySettings,
  problem = false,
) {
  return !canManage || otherDevices > 0 || problem || relay?.mode === "custom" || Boolean(relay?.retiring.length);
}

/** Only the same computer may be reached without encryption on the way to the mailbox. */
export function relayAddress(input: string) {
  const address = input.trim();
  if (/[\s\\]/.test(address) || !/^https?:\/\/[^/?#]/i.test(address)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return undefined;
  }
  const { protocol, hostname, username, password, search, hash } = parsed;
  const allowed = protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname));
  return allowed && !username && !password && !search && !hash ? address : undefined;
}
