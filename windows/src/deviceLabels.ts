import { normalizeDeviceName } from "../../packages/record/device-name";
import type { Lang } from "./i18n";
import type { DeviceInfo } from "./settingsTypes";

function fallback(id: string, lang: Lang) {
  const kind = id.split("-")[0];
  if (kind === "mac") return "Mac";
  if (kind === "watch") return "Apple Watch";
  if (kind === "win") return lang === "zh" ? "Windows 电脑" : "Windows PC";
  if (kind === "android") return lang === "zh" ? "手机" : "Phone";
  return lang === "zh" ? "其他设备" : "Other device";
}

/** Number namesakes in ID order. Keep the same label on every computer and every day. */
function distinct(names: Map<string, string>, reserved = new Set<string>()) {
  const groups = new Map<string, string[]>();
  for (const [id, name] of names) {
    const group = groups.get(name);
    if (group) group.push(id);
    else groups.set(name, [id]);
  }
  const used = new Set([...reserved, ...groups.keys()]);
  for (const [name, ids] of groups) {
    if (ids.length === 1 && !reserved.has(name)) continue;
    let number = 1;
    for (const id of ids.sort()) {
      let label: string;
      do {
        label = `${number++} · ${name}`;
      } while (used.has(label));
      used.add(label);
      names.set(id, label);
    }
  }
  return names;
}

export function deviceLabels(
  registered: Pick<DeviceInfo, "id" | "name" | "platform">[],
  lang: Lang,
  history: string[] = [],
) {
  const names = distinct(
    new Map(
      registered
        .filter((d) => d.platform !== "agent")
        .map((d) => [d.id, normalizeDeviceName(d.name)?.normalize() ?? fallback(d.id, lang)]),
    ),
  );
  const missing = history.filter((id) => !names.has(id));
  if (missing.length) {
    const extra = distinct(new Map(missing.map((id) => [id, fallback(id, lang)])), new Set(names.values()));
    for (const [id, label] of extra) names.set(id, label);
  }
  return (device: string) => names.get(device) ?? fallback(device, lang);
}

/** A legacy "mac" record has no paired ID. Never infer its owner from today's directory. */
export function deviceDirectory(ids: string[], registered: Pick<DeviceInfo, "id" | "name" | "platform">[], lang: Lang) {
  const devices = [...new Set(ids)].sort();
  return { devices, name: deviceLabels(registered, lang, devices) };
}
