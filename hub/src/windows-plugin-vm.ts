import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { parseArgs } from "node:util";
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { pluginReadAccess, type PluginSandbox } from "./plugin-sandbox.ts";
import { localPluginPath, windowsPluginBroker, windowsPluginFiles } from "./windows-plugin-files.ts";
import { globals, modules } from "./windows-plugin-abi.ts";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_READ = 128 * 1024 * 1024;
const MAX_FILE_REQUESTS = 4_000;

function contains(root: string, path: string) {
  return root === path || path.startsWith(root.endsWith("\\") ? root : root + "\\");
}

const denied = () => Object.assign(new Error("Permission denied"), { code: "EACCES" });
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const textOptions = {
  base: (root: string, value: string) => win32.basename(root, value),
  dirname: win32.dirname, extname: win32.extname, isAbsolute: win32.isAbsolute,
  join: win32.join, normalize: win32.normalize, relative: win32.relative,
};

async function main() {
  let initialized = false;
  try {
    if (process.platform !== "win32") throw denied();
    windowsPluginBroker();
    const options = JSON.parse(readFileSync(0, "utf8")) as {
      sandbox: PluginSandbox; dataDir: string; stateFile: string; entry: string; argv: string[];
    };
    const { sandbox, dataDir, stateFile, entry, argv } = options;
    initialized = true;
    const folder = windowsPluginFiles.stat(sandbox.code);
    const root = folder.path;
    if (!folder.directory || !contains(dataDir, root) || dataDir === root || !contains(dataDir, stateFile) || !contains(root, entry)) throw denied();
    const grants = pluginReadAccess(sandbox.manifest, sandbox.values, dataDir, true);
    const resolvePath = (path: string) => localPluginPath(win32.resolve(root, path));
    let requests = 0, totalRead = 0, output = 0;
    const authorize = (path: string) => {
      if (++requests > MAX_FILE_REQUESTS) throw denied();
      const candidate = resolvePath(path);
      if (candidate === stateFile || contains(root, candidate)) return candidate;
      // The broker subsequently enforces the candidate's exact canonical spelling.
      // Test protected paths case-insensitively as those also cover pre-existing settings.
      if (grants.protectedPaths.some(p => contains(p.toLowerCase(), candidate.toLowerCase()))) throw denied();
      if (grants.files.includes(candidate) || grants.directories.some(dir => contains(dir, candidate))) return candidate;
      throw denied();
    };
    const read = (path: string) => {
      const bytes = windowsPluginFiles.read(path);
      totalRead += bytes.length;
      if (totalRead > MAX_TOTAL_READ) throw denied();
      return bytes;
    };

    initialized = false;
    const wasm = await newQuickJSWASMModuleFromVariant(variant);
    using runtime = wasm.newRuntime();
    const deadline = Date.now() + 120_000;
    runtime.setInterruptHandler(() => Date.now() > deadline);
    runtime.setMemoryLimit(96 * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);
    using vm = runtime.newContext();
    initialized = true;
    runtime.setModuleLoader(name => {
      if (modules.has(name)) return modules.get(name)!;
      if (!contains(root, name) || !/\.(?:m?js|ts)$/.test(name)) return { error: denied() };
      try {
        const source = read(authorize(name)).toString("utf8");
        return name.endsWith(".ts") ? new Bun.Transpiler({ loader: "ts" }).transformSync(source) : source;
      } catch (error) {
        if ((error as Error)?.name === "SandboxUnavailableError") {
          process.stderr.write("TACIT_PLUGIN_SANDBOX\n");
          process.exit(1);
        }
        return { error: denied() };
      }
    }, (base, request) => {
      const name = request.startsWith("node:") ? request.slice(5) : request;
      if (modules.has(name)) return name;
      if (!/^\.\.?\//.test(request) || !contains(root, base)) return { error: denied() };
      const target = win32.resolve(win32.dirname(base), request);
      return contains(root, target) ? target : { error: denied() };
    });

    // QuickJS's C-string helpers stop at NUL. The bundled text plugin uses NUL
    // between the path and contents in its digest. Preserve all code units.
    using json = vm.getProp(vm.global, "JSON");
    using quote = vm.getProp(json, "stringify");
    using parse = vm.getProp(json, "parse");
    const str = (value: QuickJSHandle | undefined) => {
      if (!value || vm.typeof(value) !== "string") throw denied();
      using length = vm.getProp(value, "length");
      const size = vm.getNumber(length);
      if (size > MAX_BYTES) throw denied();
      const text = vm.getString(value);
      if (text.length === size) return text;
      using literal = vm.unwrapResult(vm.callFunction(quote, vm.undefined, value));
      return JSON.parse(vm.getString(literal)) as string;
    };
    const toGuestString = (value: string) => {
      if (!value.includes("\0")) return vm.newString(value);
      using literal = vm.newString(JSON.stringify(value));
      return vm.unwrapResult(vm.callFunction(parse, vm.undefined, literal));
    };
    using bridge = vm.newObject();
    const bind = (name: string, fn: (...args: QuickJSHandle[]) => QuickJSHandle | void) => {
      using handle = vm.newFunction(name, (...args) => {
        try { return fn(...args); } catch (error) {
          if ((error as Error)?.name === "SandboxUnavailableError") {
            // Do not allow guest code to catch a failure of the isolation infrastructure.
            process.stderr.write("TACIT_PLUGIN_SANDBOX\n");
            process.exit(1);
          }
          const code = errorCode(error) === "ENOENT" ? "ENOENT" : "EACCES";
          const vmError = vm.newError(code);
          using value = vm.newString(code);
          vm.setProp(vmError, "code", value);
          return { error: vmError };
        }
      });
      vm.setProp(bridge, name, handle);
    };
    bind("stat", path => vm.newString(JSON.stringify(windowsPluginFiles.stat(authorize(str(path))))));
    bind("read", path => vm.newArrayBuffer(Uint8Array.from(read(authorize(str(path)))).buffer));
    bind("list", path => vm.newString(JSON.stringify(windowsPluginFiles.list(authorize(str(path))))));
    bind("path", (method, args) => {
      const name = str(method);
      const values: unknown = JSON.parse(str(args));
      if (!Array.isArray(values) || values.length > 50 || !values.every(v => typeof v === "string" && v.length < 32_768)) throw denied();
      if (name === "resolve") return toGuestString(win32.resolve(root, ...values));
      const key = name === "basename" ? "base" : name;
      if (!Object.hasOwn(textOptions, key)) throw denied();
      const fn = textOptions[key as keyof typeof textOptions] as (...args: string[]) => string | boolean;
      return toGuestString(String(fn(...values)));
    });
    bind("parseArgs", options => {
      const input = JSON.parse(str(options));
      return vm.newString(JSON.stringify(parseArgs({ ...input, args: argv.slice(2) })));
    });
    bind("random", size => {
      const count = size && vm.typeof(size) === "number" ? vm.getNumber(size) : NaN;
      if (!Number.isInteger(count) || count < 0 || count > 4096) throw denied();
      return vm.newArrayBuffer(Uint8Array.from(randomBytes(count)).buffer);
    });
    bind("sha256", value => vm.newString(createHash("sha256").update(str(value)).digest("hex")));
    bind("encode", value => vm.newArrayBuffer(new TextEncoder().encode(str(value)).buffer));
    bind("decode", (value, flags) => {
      const mask = flags && vm.typeof(flags) === "number" ? vm.getNumber(flags) : 0;
      if (!value) throw denied();
      using bytes = vm.getArrayBuffer(value);
      return toGuestString(new TextDecoder("utf-8", { fatal: !!(mask & 1), ignoreBOM: !!(mask & 2) }).decode(bytes.value));
    });
    bind("output", value => {
      const line = str(value);
      const size = Buffer.byteLength(line);
      if (size > 2 * 1024 * 1024 || (output += size + 1) > MAX_BYTES) throw denied();
      process.stdout.write(line + "\n");
    });
    vm.setProp(vm.global, "__tacit", bridge);
    vm.unwrapResult(vm.evalCode(globals(JSON.stringify(sandbox.values), argv, root), "tacit-globals", { type: "global" })).dispose();
    process.stderr.write("TACIT_PLUGIN_READY\n");
    // Entry loading uses the same snapshot checks as every relative module.
    const result = vm.evalCode('import ' + JSON.stringify("./" + win32.relative(root, entry).replaceAll("\\", "/")), win32.join(root, ".tacit-entry.js"), { type: "module" });
    using completed = vm.unwrapResult(result);
    while (runtime.hasPendingJob()) vm.unwrapResult(runtime.executePendingJobs());
    const state = vm.getPromiseState(completed);
    if (state.type === "rejected") {
      using failure = state.error;
      // Extract only a string property. No guest object is surfaced to Bun.
      using code = vm.getProp(failure, "code");
      if (vm.typeof(code) === "string" && vm.getString(code) === "EACCES") throw denied();
      throw new Error("Plugin execution failed");
    }
    if (state.type === "fulfilled") {
      if (!state.notAPromise) state.value.dispose();
    } else throw new Error("Unfinished plugin work");
  } catch (error) {
    const diagnostic = !initialized || (error as Error)?.name === "SandboxUnavailableError"
      ? "TACIT_PLUGIN_SANDBOX" : errorCode(error) === "EACCES" ? "EACCES" : "Plugin execution failed";
    process.stderr.write(diagnostic + "\n");
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
