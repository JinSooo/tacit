import { execFile, spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { windowsEnvKey, windowsEnvValue, windowsSystemPath } from "../windows-env.ts";

type SystemProxy = {
  http?: string;
  https?: string;
  socks?: string;
  pac?: boolean;
  bypassLocal?: boolean;
  platform?: "win32";
  exceptions: string[];
};

const DIRECT = [
  "localhost", "*.localhost", "0.0.0.0/8", "127.0.0.0/8", "::/128", "::1", "10.0.0.0/8", "172.16.0.0/12",
  "192.168.0.0/16", "169.254.0.0/16", "fe80::/10", "fc00::/7", "*.local",
];

export function parseScutilProxy(output: string): SystemProxy {
  const fields = new Map<string, string>(), exceptions: string[] = [];
  let readingExceptions = false;
  for (const line of output.split("\n")) {
    const field = /^\s*(\w+)\s*:\s*(.*?)\s*$/.exec(line);
    if (readingExceptions) {
      if (/^\s*}/.test(line)) readingExceptions = false;
      else if (field && /^\d+$/.test(field[1]!) && field[2]) exceptions.push(field[2]);
    } else if (field?.[1] === "ExceptionsList" && field[2] === "<array> {") readingExceptions = true;
    else if (field) fields.set(field[1]!, field[2]!);
  }
  const address = (type: string, scheme: string) => {
    const host = fields.get(type + "Proxy"), port = Number(fields.get(type + "Port"));
    if (fields.get(type + "Enable") !== "1" || !host || !Number.isInteger(port) || port < 1 || port > 65535) return;
    return scheme + "://" + (isIP(host) === 6 ? `[${host}]` : host) + ":" + port;
  };
  // HTTPSProxy 是 HTTPS 目标用的 HTTP CONNECT 代理。
  return { http: address("HTTP", "http"), https: address("HTTPS", "http"), socks: address("SOCKS", "socks5"),
    pac: fields.get("ProxyAutoConfigEnable") === "1", exceptions };
}

export function parseWindowsProxy(output: string): SystemProxy {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const field = /^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s+(.*?)\s*$/i.exec(line);
    if (field) fields.set(field[1]!.toLowerCase(), field[2]!);
  }
  if (Number(fields.get("proxyenable")) !== 1) return { platform: "win32", exceptions: [] };
  const rules = (fields.get("proxyoverride") ?? "").split(";").map(rule => rule.trim().toLowerCase()).filter(Boolean);
  const bypass = { platform: "win32", exceptions: rules.filter(rule => rule !== "<local>"), bypassLocal: rules.includes("<local>") } as const;
  const server = fields.get("proxyserver") ?? "";
  const address = (value: string) => {
    const entry = value.trim();
    const port = /^(?:https?:\/\/)?(?:\[[\da-f:]+\]|[^\s\\/:@?#=;]+):(\d{1,5})$/i.exec(entry)?.[1];
    if (!port || Number(port) === 0) return;
    const url = /^https?:\/\//i.test(entry) ? entry : "http://" + entry;
    if (URL.canParse(url)) return url;
  };
  if (!server.includes("=")) {
    const proxy = address(server);
    return { http: proxy, https: proxy, ...bypass };
  }
  const entries = new Map(server.split(";").map(pair => {
    const [scheme, value = ""] = pair.split("=", 2);
    return [scheme!.trim().toLowerCase(), address(value)] as const;
  }));
  return { http: entries.get("http"), https: entries.get("https"), ...bypass };
}

const INTERNET_SETTINGS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const SYSTEM_PROXY_OPTIONS = { encoding: "utf8", timeout: 1000, windowsHide: true } as const;
const SYSTEM_PROXY_TTL_MS = 30_000;
export function systemProxyReader(
  platform = process.platform,
  sync = (command: string, args: readonly string[]) => spawnSync(command, args, SYSTEM_PROXY_OPTIONS),
  refresh = (command: string, args: readonly string[], done: (error: Error | null, stdout: string) => void) =>
    execFile(command, args, SYSTEM_PROXY_OPTIONS, done),
  env = process.env,
) {
  const [command, args, parse] = platform === "win32"
    ? [windowsSystemPath("reg.exe", env), ["query", INTERNET_SETTINGS], parseWindowsProxy] as const
    : ["/usr/sbin/scutil", ["--proxy"], parseScutilProxy] as const;
  let cached: { until: number; value: SystemProxy } | undefined;
  let refreshing = false;
  return (): SystemProxy => {
    if (platform !== "darwin" && platform !== "win32") return { exceptions: [] };
    if (cached) {
      const { until, value } = cached;
      if (Date.now() >= until && !refreshing) {
        refreshing = true;
        refresh(command, args, (error, stdout) => {
          cached = { until: Date.now() + SYSTEM_PROXY_TTL_MS, value: error ? value : parse(stdout) };
          refreshing = false;
        });
      }
      return value;
    }
    let value: SystemProxy = platform === "win32" ? { platform, exceptions: [] } : { exceptions: [] };
    try {
      const result = sync(command, args);
      if (result.status === 0) value = parse(result.stdout);
    } catch { /* 系统设置读不到时仍可使用环境变量。 */ }
    cached = { until: Date.now() + SYSTEM_PROXY_TTL_MS, value };
    return value;
  };
}
const readSystemProxy = systemProxyReader();

const aliases = {
  http: ["http_proxy", "HTTP_PROXY"],
  https: ["https_proxy", "HTTPS_PROXY"],
  all: ["all_proxy", "ALL_PROXY"],
  no: ["no_proxy", "NO_PROXY"],
} as const;

const settingValue = (env: NodeJS.ProcessEnv, key: string, windows: boolean) =>
  windows ? windowsEnvValue(env, key) : env[key];

export function capturedCLIEnv(source: NodeJS.ProcessEnv, windows = false): NodeJS.ProcessEnv {
  try {
    const parsed: unknown = JSON.parse(settingValue(source, "TACIT_CLI_ENV", windows) ?? "{}");
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === "string"));
    }
  } catch { /* 读不懂就当没有。 */ }
  return {};
}

function proxySetting(layers: NodeJS.ProcessEnv[], keys: readonly string[],
  windows: boolean, supports = (_value: string) => true): [string, string] | undefined {
  for (const layer of layers) {
    for (const key of keys) {
      const envKey = windows ? windowsEnvKey(layer, key) : key;
      if (envKey === undefined) continue;
      const value = layer[envKey]?.trim();
      if (value && supports(value)) return [keys.includes(envKey) ? envKey : key, value];
    }
  }
}

function bypassList(...values: (string | undefined)[]): string[] {
  return [...new Set(values.flatMap(value => value?.split(",").map(rule => rule.trim()).filter(Boolean) ?? []))];
}

export function systemProxyEnv(system = readSystemProxy()): Record<string, string> {
  // 打包的 Bun 1.4.4 实测会拒绝 socks5://（UnsupportedProxyProtocol）；仅设置 PAC 时也直连。
  const http = system.http ?? system.https, https = system.https ?? system.http;
  return {
    ...(http ? { HTTP_PROXY: http } : {}),
    ...(https ? { HTTPS_PROXY: https } : {}),
    NO_PROXY: bypassList(...DIRECT, ...system.exceptions).join(","),
  };
}

export function cliProxyEnv(source: NodeJS.ProcessEnv, captured: NodeJS.ProcessEnv, defaults: Record<string, string>,
  windows = false): Record<string, string> {
  const layers = [source, captured, defaults];
  const all = proxySetting(layers, aliases.all, windows);
  const http = proxySetting(layers, [...aliases.http, ...aliases.all], windows);
  const https = proxySetting(layers, [...aliases.https, ...aliases.all], windows);
  const userLayers = [source, captured];
  const defaultBypass = bypassList(...aliases.no.map(key => defaults[key]));
  const no = bypassList(...userLayers.flatMap(layer => aliases.no.map(key => settingValue(layer, key, windows))), ...defaultBypass)
    .filter(rule => !windows || rule.toLowerCase() !== "<local>").join(",");
  // 大小写视为同一个设置。高层的 ALL_PROXY 也能覆盖低层的 HTTP(S)_PROXY。
  return {
    ...Object.fromEntries([all, http, https].filter(entry => entry !== undefined)),
    NO_PROXY: no,
    ...(!windows && (source.no_proxy !== undefined || captured.no_proxy !== undefined) ? { no_proxy: no } : {}),
  };
}

function ipv4Number(host: string): bigint {
  return host.split(".").reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function ipNumber(host: string, version: number): bigint {
  if (version === 4) return ipv4Number(host);
  const expanded = host.split("%", 1)[0]!.replace(/\d+\.\d+\.\d+\.\d+$/, ipv4 => {
    const value = ipv4Number(ipv4);
    return `${(value >> 16n).toString(16)}:${(value & 65535n).toString(16)}`;
  });
  const [left = "", right] = expanded.split("::");
  const groups = (side: string) => side ? side.split(":") : [];
  const head = groups(left), tail = groups(right ?? "");
  const full = right === undefined ? head : [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
  return full.reduce((value, part) => (value << 16n) | BigInt("0x" + part), 0n);
}

function matches(host: string, port: string, rule: string): boolean {
  const [network, width, extra] = rule.split("/");
  if (width !== undefined) {
    let ip = network!.replace(/^\[(.*)\]$/, "$1");
    if (/^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(ip)) {
      const parts = ip.split(".");
      ip = [...parts, ...Array<string>(4 - parts.length).fill("0")].join(".");
    }
    const version = isIP(ip), bits = version === 4 ? 32 : 128, prefix = Number(width);
    if (extra !== undefined || !version || isIP(host) !== version || !/^\d+$/.test(width) || prefix > bits) return false;
    const shift = BigInt(bits - prefix);
    return (ipNumber(host, version) >> shift) === (ipNumber(ip, version) >> shift);
  }
  const withPort = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
  if (withPort && withPort[2] !== port) return false;
  const pattern = (withPort?.[1] ?? rule).replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
  if (isIP(pattern) === 6) return isIP(host) === 6 && ipNumber(host, 6) === ipNumber(pattern, 6);
  if (pattern.startsWith(".")) return host === pattern.slice(1) || host.endsWith(pattern);
  if (!pattern.includes("*")) return host === pattern;
  const wildcard = pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + wildcard + "$").test(host);
}

export type ProxyRoute = { kind: "direct"; proxy?: undefined } |
  { kind: "env" | "login_shell" | "system"; proxy: string };

export function proxyRouteFor(url: string | URL, source = process.env, system = readSystemProxy()): ProxyRoute {
  const target = new URL(url);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  if (!secure && target.protocol !== "http:" && target.protocol !== "ws:") return { kind: "direct" };
  const host = target.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const port = target.port || (secure ? "443" : "80");
  const ipv6 = isIP(host) === 6 ? ipNumber(host, 6) : 0n;
  const mapped = ipv6 >> 32n === 0xffffn
    ? [24n, 16n, 8n, 0n].map(shift => Number((ipv6 >> shift) & 255n)).join(".")
    : undefined;
  const windows = system.platform === "win32";
  const userLayers = [source, capturedCLIEnv(source, windows)];
  if (system.bypassLocal && !host.includes(".") && !isIP(host)) return { kind: "direct" };
  if (bypassList(...userLayers.flatMap(layer => aliases.no.map(key => settingValue(layer, key, windows))),
    ...DIRECT, ...system.exceptions)
    .some(rule => matches(host, port, rule) || (mapped !== undefined && matches(mapped, port, rule)))) return { kind: "direct" };

  // The direct rules apply to both transports. Only Bun filters proxy URLs by protocol.
  const kinds = ["env", "login_shell", "system"] as const;
  const keys = [...aliases[secure ? "https" : "http"], ...aliases.all];
  const supports = (value: string) => /^https?:\/\//i.test(value) && URL.canParse(value);
  const layers = [...userLayers, systemProxyEnv(system)];
  for (const [index, layer] of layers.entries()) {
    const setting = proxySetting([layer], keys, windows, supports);
    if (setting) return { kind: kinds[index]!, proxy: setting[1] };
  }
  return { kind: "direct" };
}

export function proxyFor(url: string | URL, source = process.env, system = readSystemProxy()): string | undefined {
  return proxyRouteFor(url, source, system).proxy;
}

export function proxiedFetch(input: string | URL | Request, init?: RequestInit,
  proxy: string | false | undefined = proxyFor(input instanceof Request ? input.url : input)): Promise<Response> {
  // false 才能保证直连；undefined 会再次让 Bun 从环境变量选代理。
  return fetch(input, { ...init, proxy: proxy ? { url: proxy, respectNoProxy: false } : false });
}
