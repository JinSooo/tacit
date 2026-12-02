// These modules run inside QuickJS. Built-ins expose only the file-source ABI,
// never Bun/Node objects or a host module loader.
export const modules = new Map<string, string>([
  ["fs", `
    const host = globalThis.__tacit;
    const info = path => {
      const value = JSON.parse(host.stat(path));
      return { size: value.size, mtimeMs: value.mtimeMs, mtime: new Date(value.mtimeMs),
        isFile: () => !value.directory, isDirectory: () => value.directory, isSymbolicLink: () => false };
    };
    export const statSync = info;
    export const lstatSync = info;
    export const existsSync = path => { try { info(path); return true; } catch { return false; } };
    export function readFileSync(path, options) {
      const bytes = new Uint8Array(host.read(path));
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (encoding == null) return bytes;
      if (!["utf8", "utf-8"].includes(encoding)) throw new Error("Only UTF-8 text is supported");
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    }
    export function readdirSync(path, options) {
      if (options?.recursive) throw new Error("Walk subdirectories explicitly");
      const names = JSON.parse(host.list(path));
      if (!options?.withFileTypes) return names;
      return names.map(name => ({ name, ...info(host.path("join", JSON.stringify([path, name]))) }));
    }
    export const promises = { readFile: async (...args) => readFileSync(...args),
      readdir: async (...args) => readdirSync(...args), stat: async path => statSync(path) };
    export default { statSync, lstatSync, existsSync, readFileSync, readdirSync, promises };
  `],
  ["fs/promises", `
    import { promises } from "node:fs";
    export const { readFile, readdir, stat } = promises;
    export default promises;
  `],
  ["path", `
    const call = name => (...args) => globalThis.__tacit.path(name, JSON.stringify(args));
    export const basename = call("basename"), dirname = call("dirname"), extname = call("extname");
    export const isAbsolute = path => call("isAbsolute")(path) === "true";
    export const join = call("join"), normalize = call("normalize"), relative = call("relative"), resolve = call("resolve");
    export const sep = "\\\\", delimiter = ";";
    export const win32 = { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep, delimiter };
    export default win32;
  `],
  ["crypto", `
    export const randomBytes = length => new Uint8Array(globalThis.__tacit.random(length));
    export function createHash(algorithm) {
      if (algorithm !== "sha256") throw new Error("Only SHA-256 is supported");
      const chunks = [];
      let bytes = 0, finished = false;
      const hash = {
        update(value) {
          if (finished || typeof value !== "string" || (bytes += value.length) > 32 * 1024 * 1024) throw new Error("Expected bounded UTF-8 text");
          chunks.push(value); return hash;
        },
        digest(encoding) {
          if (finished || encoding !== "hex") throw new Error("Expected a hex digest");
          finished = true; return globalThis.__tacit.sha256(chunks.join(""));
        },
      };
      return hash;
    }
    export default { randomBytes, createHash };
  `],
  ["util", `
    export const parseArgs = options => JSON.parse(globalThis.__tacit.parseArgs(JSON.stringify(options ?? {})));
    export const { TextDecoder, TextEncoder } = globalThis;
    export default { parseArgs, TextDecoder, TextEncoder };
  `],
  ["process", `
    export const { argv, env, cwd, platform } = globalThis.process;
    export default globalThis.process;
  `],
]);

export function globals(config: string, argv: string[], code: string) {
  return `
    const bridge = globalThis.__tacit;
    globalThis.process = Object.freeze({
      argv: Object.freeze(${JSON.stringify(argv)}),
      env: Object.freeze({ RA_PLUGIN_CONFIG: ${JSON.stringify(config)} }),
      cwd: () => ${JSON.stringify(code)},
      platform: "win32",
    });
    globalThis.console = Object.freeze({
      log: (...values) => bridge.output(values.map(value => String(value)).join(" ")),
      error() {}, warn() {},
    });
    globalThis.TextDecoder = class TextDecoder {
      constructor(encoding = "utf-8", options = {}) {
        if (!["utf8", "utf-8"].includes(encoding.toLowerCase())) throw new Error("Only UTF-8 is supported");
        this.options = (options?.fatal ? 1 : 0) + (options?.ignoreBOM ? 2 : 0);
      }
      decode(value = new ArrayBuffer(0)) {
        if (ArrayBuffer.isView(value)) value = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        if (!(value instanceof ArrayBuffer)) throw new TypeError("Expected bytes");
        return bridge.decode(value, this.options);
      }
    };
    globalThis.TextEncoder = class TextEncoder {
      encode(value = "") { return new Uint8Array(bridge.encode(String(value))); }
    };
    globalThis.Bun = Object.freeze({
      file(path) {
        return Object.freeze({
          get size() { return JSON.parse(bridge.stat(path)).size; },
          exists: async () => { try { bridge.stat(path); return true; } catch { return false; } },
          arrayBuffer: async () => bridge.read(path),
          text: async () => new TextDecoder().decode(bridge.read(path)),
          json: async () => JSON.parse(new TextDecoder().decode(bridge.read(path))),
        });
      },
    });
  `;
}
