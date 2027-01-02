import { dlopen } from "bun:ffi";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { promisify } from "node:util";
import { object } from "./devices/envelope.ts";
import { windowsEnvValue, windowsSystemPath } from "./windows-env.ts";

export function windowsServiceCLI(imagePath: string) {
  const command = /^(?:"([^"]+)"|(\S+))(?:\s|$)/.exec(imagePath.trim());
  const path = command?.[1] ?? command?.[2] ?? "";
  if (/^[a-z]:\\[^%:"\0/]+\\tailscaled\.exe$/i.test(path) && win32.normalize(path) === path) {
    return win32.join(win32.dirname(path), "tailscale.exe");
  }
}

// The MSI can install outside Program Files. Read the machine service's Unicode
// path directly, without starting a shell or expanding user environment values.
function registryAPI() {
  return dlopen(windowsSystemPath("advapi32.dll"), {
    RegGetValueW: { args: ["i64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
  });
}
let registry: ReturnType<typeof registryAPI> | undefined;
function windowsCLI() {
  try {
    const { RegGetValueW } = (registry ??= registryAPI()).symbols;
    const service = Buffer.from("SYSTEM\\CurrentControlSet\\Services\\Tailscale\0", "utf16le");
    const field = Buffer.from("ImagePath\0", "utf16le");
    const data = Buffer.alloc(65536), size = new Uint32Array([data.length]);
    const localMachine = -2147483646n, stringsWithoutExpansion = 0x10000006;
    if (RegGetValueW(localMachine, service, field, stringsWithoutExpansion, null, data, size) === 0) {
      const cli = windowsServiceCLI(data.toString("utf16le", 0, size[0]! - 2));
      if (cli && existsSync(cli)) return cli;
    }
  } catch { /* A restricted registry must not disable the standard installation. */ }
  const root = windowsEnvValue(process.env, "ProgramFiles");
  const cli = win32.join(root && /^[a-z]:\\/i.test(root) ? root : "C:\\Program Files", "Tailscale", "tailscale.exe");
  return existsSync(cli) ? cli : undefined;
}

// Never launch a binary from an open project or the invoking tool's PATH.
function installedCLI() {
  if (process.platform === "win32") return windowsCLI();
  const paths = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"];
  return paths.find(path => existsSync(path));
}

function routes(config: Record<string, unknown>) {
  return [config, ...Object.values(object(config.Foreground) ?? {}).map(object).filter(row => !!row)];
}

function occupied(config: Record<string, unknown>, port: number) {
  return routes(config).some(route => Object.hasOwn(object(route.TCP) ?? {}, String(port)) ||
    [route.Web, route.AllowFunnel].some(part => Object.keys(object(part) ?? {}).some(key => key.endsWith(":" + port))));
}

/** One foreground Serve session. Closing our process must not reset anyone else's routes. */
export class McpShare {
  private process?: ChildProcess;
  private starting?: AbortController;
  private stopping?: Promise<void>;
  private address?: URL;
  private interrupted = false;
  onInterrupted?: () => void;

  constructor(private readonly binary = installedCLI) {}

  get host() { return this.address?.host; }
  status() {
    return { available: !!this.binary(), starting: !!this.starting, url: this.address?.href, interrupted: this.interrupted };
  }

  async stop() {
    this.starting?.abort();
    this.starting = undefined;
    this.address = undefined;
    this.interrupted = false;
    const child = this.process;
    if (!child) return this.stopping;
    this.process = undefined;
    // Invalidate the host immediately, but let our foreground CLI release its
    // own route before checking the port again. Never reset Serve globally.
    this.stopping = new Promise<void>(resolve => {
      const hardStop = setTimeout(() => child.kill("SIGKILL"), 1500);
      const done = () => {
        clearTimeout(hardStop);
        clearTimeout(timeout);
        child.off("exit", done).off("error", done);
        resolve();
      };
      const timeout = setTimeout(done, 2500);
      child.once("exit", done).once("error", done);
      child.kill();
    });
    try { await this.stopping; }
    finally { this.stopping = undefined; }
  }

  async start(port: number, expectedHost?: string): Promise<string | null> {
    const cli = this.binary();
    if (!cli) return "tailscale_missing";
    if (this.address) return null;
    if (this.starting) return "share_starting";
    const controller = this.starting = new AbortController();
    this.interrupted = false;
    const signal = controller.signal, target = "http://127.0.0.1:" + port;
    // Do not pass the Hub's environment (which can contain provider credentials) to the CLI.
    const env: NodeJS.ProcessEnv = {};
    // The macOS app shares one executable with its CLI. The desktop Hub has
    // no terminal, so request CLI mode for both status checks and Serve.
    if (process.platform === "darwin") env.TAILSCALE_BE_CLI = "1";
    for (const key of ["HOME", "USER", "TMPDIR", "SystemRoot", "USERPROFILE", "LOCALAPPDATA", "ProgramData", "TEMP", "TMP"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const options = { cwd: dirname(cli), windowsHide: true, env };
    const status = async (args: string[]) => {
      const { stdout } = await promisify(execFile)(cli, args,
        { ...options, signal, timeout: 2500, maxBuffer: 256 * 1024 });
      // A stock installation without any Serve config prints JSON null.
      const config = object(JSON.parse(stdout) ?? {});
      if (!config) throw new Error("invalid_serve_status");
      return config;
    };
    try {
      if (this.stopping) await this.stopping;
      signal.throwIfAborted();
      // Check the device before Serve can request a public certificate. A
      // changed account or machine name needs a fresh, explicit opt-in.
      const node = await status(["status", "--json", "--peers=false"]);
      const version = /^(\d+)\.(\d+)\./.exec(String(node.Version));
      if (version && (+version[1]! < 1 || (+version[1]! === 1 && +version[2]! < 52))) return "tailscale_outdated";
      const dns = object(node.Self)?.DNSName;
      if (node.BackendState !== "Running" || typeof dns !== "string" || !dns) return "share_offline";
      const host = dns.replace(/\.$/, "").toLowerCase() + ":" + port;
      if (expectedHost && host !== expectedHost) return "share_host_changed";
      const serveStatus = () => status(["serve", "status", "--json"]);
      if (occupied(await serveStatus(), port)) return "share_port_busy";
      signal.throwIfAborted();
      // No --bg, --yes, reset, or Funnel. Provide no input to an interactive
      // setup prompt. A user who needs to enable HTTPS does so in Tailscale.
      const child = this.process = spawn(cli, ["serve", "--https=" + port, target],
        { ...options, stdio: ["ignore", "pipe", "pipe"] });
      child.stderr.resume();
      const shutdown = () => { child.kill(); };
      process.once("exit", shutdown);
      const ended = () => {
        process.off("exit", shutdown);
        if (this.process !== child) return;
        this.interrupted = !!this.address;
        this.address = undefined;
        this.process = undefined;
        if (this.interrupted) this.onInterrupted?.();
      };
      child.once("exit", ended);
      child.once("error", ended);
      const url = await new Promise<URL>((resolve, reject) => {
        const failed = () => {
          cleanup();
          reject(new Error("share_unavailable"));
        };
        const timer = setTimeout(failed, 5000);
        let output = "";
        const read = (part: string) => {
          output += part;
          if (output.length > 8192) return failed();
          const match = /(?:^|\s)(https:\/\/[a-z0-9.-]+\.ts\.net:\d+)\/?\s/i.exec(output);
          if (!match) return;
          const address = URL.parse(match[1]! + "/mcp");
          if (!address || address.port !== String(port)) return failed();
          cleanup();
          resolve(address);
        };
        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off("data", read).resume();
          child.off("exit", failed).off("error", failed);
          signal.removeEventListener("abort", failed);
        };
        child.stdout.setEncoding("utf8").on("data", read);
        child.once("exit", failed).once("error", failed);
        signal.addEventListener("abort", failed, { once: true });
      });
      // The banner alone is not evidence that forwarding goes to this port.
      if (url.host !== host) return "share_host_changed";
      const config = await serveStatus();
      const verified = routes(config).slice(1).some(row => {
        const web = object(object(row.Web)?.[url.host]);
        const proxy = object(object(web?.Handlers)?.["/"])?.Proxy;
        return object(object(row.TCP)?.[String(port)])?.HTTPS === true && (proxy === target || proxy === target + "/");
      });
      if (!verified || routes(config).some(row => object(row.AllowFunnel)?.[url.host]) ||
          signal.aborted || this.process !== child) return "share_unavailable";
      this.address = url;
      return null;
    } catch { return "share_unavailable"; }
    finally {
      if (this.starting === controller) {
        this.starting = undefined;
        if (!this.address) await this.stop();
      }
    }
  }
}
