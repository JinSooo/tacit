import { useState } from "react";
import type { api } from "../api";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";

export type FirewallState = Awaited<ReturnType<typeof api.deviceFirewall>>;

// A firewall that cannot be read, for example because another program took over, is no reason to refuse.
export const keepsDevicesOut = (state?: FirewallState) => state === "blocked" || state === "public";

/** Says that Windows keeps other devices out, with the one button that changes it. Windows then asks for an administrator. */
export function FirewallLine({ lang, state, allow }: { lang: Lang; state: FirewallState; allow: () => Promise<void> }) {
  const { l } = settingsWords(lang);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const message = failed ? l("没有开放成功，其他设备还连不进来。", "That didn't work. Other devices still can't connect.")
    : state === "public" ? l("Windows 把当前网络当成公用网络，其他设备连不进来。允许后，只有配对过的设备能连上。",
      "Windows treats this network as public, so other devices can't connect. If you allow it, only paired devices can.")
      : l("Windows 防火墙挡住了其他设备的连接。", "Windows Firewall blocks connections from other devices.");
  async function open() {
    setBusy(true);
    setFailed(false);
    try { await allow(); } catch { setFailed(true); } finally { setBusy(false); }
  }
  return <div className="device-firewall" role="status">
    <span>{message}</span>
    <button type="button" className="button" disabled={busy} onClick={() => void open()}>{l("允许连接", "Allow connections")}</button>
  </div>;
}
