import type { CloudBackup } from "../api";

export const backupPresets = {
  r2: { provider: "s3", endpoint: "https://{account}.r2.cloudflarestorage.com", region: "auto", storageBytes: 10_000_000_000, monthlyUploadBytes: 0 },
  b2: { provider: "s3", endpoint: "https://s3.{region}.backblazeb2.com", region: "{region}", storageBytes: 10_000_000_000, monthlyUploadBytes: 0 },
  infinicloud: { provider: "webdav", endpoint: "", region: "", storageBytes: 20_000_000_000, monthlyUploadBytes: 0 },
  jianguoyun: { provider: "webdav", endpoint: "https://dav.jianguoyun.com/dav/", region: "", storageBytes: 0, monthlyUploadBytes: 1_000_000_000 },
  pan123: { provider: "webdav", endpoint: "https://webdav.123pan.cn/webdav/", region: "", storageBytes: 0, monthlyUploadBytes: 0 },
  s3: { provider: "s3", endpoint: "", region: "us-east-1", storageBytes: 0, monthlyUploadBytes: 0 },
  webdav: { provider: "webdav", endpoint: "", region: "", storageBytes: 0, monthlyUploadBytes: 0 },
} as const;

export type BackupPreset = keyof typeof backupPresets;
export type BackupFields = Omit<CloudBackup, "provider"> & { account: string };

export function emptyBackupFields(preset: BackupPreset): BackupFields {
  const { endpoint, region } = backupPresets[preset];
  return {
    endpoint: endpoint.includes("{") ? "" : endpoint,
    region: region === "{region}" ? "" : region,
    username: "", password: "", bucket: "", account: "",
  };
}

type InvalidField = "account" | "region" | "endpoint" | "bucket" | "credentials";

function valid(value: string, max: number) {
  return !!value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

function pan123Folder(endpoint: string) {
  // Inspect the original authority and segments before URL normalization can hide them.
  const [host, root, ...folders] = endpoint.slice("https://".length).split("/");
  if (!/^webdav\.123pan\.cn(?::443)?$/i.test(host) || root !== "webdav") return false;
  if (folders.at(-1) === "") folders.pop();
  try {
    return folders.every((folder) => {
      const name = decodeURIComponent(folder);
      return valid(name, 2048) && name !== "." && name !== ".." && !/[\\/]/.test(name);
    });
  } catch {
    return false;
  }
}

export function buildCloudBackup(preset: BackupPreset, fields: BackupFields): CloudBackup | InvalidField {
  const { provider, endpoint: template } = backupPresets[preset];
  const { username, password } = fields;
  const bucket = fields.bucket.trim();
  let region = fields.region.trim();
  let endpoint = fields.endpoint.trim();
  if (preset === "r2") {
    const account = fields.account.trim().toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(account)) return "account";
    endpoint = template.replace("{account}", account);
    region = backupPresets.r2.region;
  } else if (preset === "b2") {
    if (region.length > 63 || !/^[a-z]{2}(?:-[a-z]+)+-\d{3}$/.test(region)) return "region";
    endpoint = template.replace("{region}", region);
  }

  if (!valid(endpoint, 2048) || !/^https?:\/\//i.test(endpoint) || /[?#\\]/.test(endpoint)) return "endpoint";
  let url: URL;
  try { url = new URL(endpoint); } catch { return "endpoint"; }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  const custom = preset === "s3" || preset === "webdav";
  if (!url.hostname || url.username || url.password ||
      !(url.protocol === "https:" || (custom && loopback && url.protocol === "http:"))) return "endpoint";
  if (preset === "jianguoyun" && (url.origin !== new URL(template).origin ||
      !(url.pathname === "/dav" || url.pathname.startsWith("/dav/")))) return "endpoint";
  if (preset === "pan123" && (url.origin !== new URL(template).origin || !pan123Folder(endpoint))) return "endpoint";
  if (preset === "infinicloud" && (url.port || url.pathname === "/" ||
      !/^[a-z0-9-]+\.(teracloud\.jp|infini-cloud\.net)$/.test(url.hostname))) return "endpoint";

  if (!valid(username, 512) || !valid(password, 2048) || (provider === "webdav" && username.includes(":"))) {
    return "credentials";
  }
  if (provider === "s3") {
    if (url.pathname !== "/") return "endpoint";
    if (bucket.length > 63 || !/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(bucket) || bucket.includes("..")) return "bucket";
    if (region.length > 63 || !/^[a-z0-9-]+$/.test(region)) return "region";
    return { provider, endpoint: url.origin, username, password, bucket, region };
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return { provider, endpoint: url.href, username, password, bucket: "", region: "" };
}
