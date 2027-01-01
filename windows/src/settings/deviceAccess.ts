import type { DeviceInfo, DeviceRole } from "../settingsTypes";
export type DisplayRole = DeviceRole | "manageShared";
export function displayedRole(device: DeviceInfo): DisplayRole {
  return device.platform === "android" && device.role === "view" && device.manage_shared === true
    ? "manageShared"
    : device.role;
}

export function offeredRoles(device: DeviceInfo): DisplayRole[] {
  if (device.platform === "watch") return [];
  const role = displayedRole(device);
  if (device.platform === "android") {
    switch (role) {
      case "collect":
        return device.manage_shared == null ? ["view"] : ["view", "manageShared"];
      case "view":
        return device.manage_shared == null ? ["collect"] : ["manageShared", "collect"];
      case "manageShared":
        return ["view", "collect"];
      default:
        return [];
    }
  }
  switch (role) {
    case "admin":
      return ["view", "collect"];
    case "view":
      return ["collect"];
    case "collect":
      return ["view"];
    default:
      return [];
  }
}

export function roleChange(device: DeviceInfo, role: DisplayRole) {
  if (role === "manageShared") return { role: "view" as const, manage_shared: true };
  if (role === "view" && displayedRole(device) === "manageShared") return { role, manage_shared: false };
  return { role };
}
