import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

type Platform = "Mac" | "Windows" | "Hub" | "Android";
type Registry = { gaps: Record<string, string>; exceptions: Record<string, string> };
type Token = { value: string; literal: boolean; at: number; end: number };
const http = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const parameter = "{}";

function files(root: string, pattern: string) {
  return [...new Bun.Glob(pattern).scanSync(root)].map(file => file.split(sep).join("/")).sort();
}
const read = (root: string, file: string) => readFileSync(join(root, file), "utf8");

// Keep literals intact when removing comments or looking for balanced arguments.
function lex(source: string): Token[] {
  const pattern = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\br(#*)"[\s\S]*?"\1|"""[\s\S]*?"""|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|=>|::|\.\.|[^\s]/g;
  return [...source.matchAll(pattern)].flatMap(match => {
    const raw = match[0], at = match.index;
    if (raw.startsWith("//") || raw.startsWith("/*")) return [];
    const literal = /^(?:["'`]|r#*")/.test(raw);
    const value = literal ? raw.replace(/^r#*"|^"""|^["'`]/, "").replace(/"""$|["'`]#*$/, "") : raw;
    return [{ value, literal, at, end: at + raw.length }];
  });
}

function groups(tokens: Token[]) {
  const ends = new Map<number, number>();
  const stack: number[] = [];
  const closing: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (const [i, token] of tokens.entries()) {
    if (token.literal) continue;
    if (["(", "[", "{"].includes(token.value)) stack.push(i);
    if (closing[token.value] && tokens[stack.at(-1) ?? -1]?.value === closing[token.value]) ends.set(stack.pop()!, i);
  }
  return ends;
}

function argumentsOf(tokens: Token[], start: number, end: number, ends: Map<number, number>) {
  const args: Token[][] = [];
  let from = start + 1;
  for (let i = from; i < end; i++) {
    if (ends.has(i)) i = ends.get(i)!;
    else if (!tokens[i]!.literal && tokens[i]!.value === ",") {
      args.push(tokens.slice(from, i));
      from = i + 1;
    }
  }
  args.push(tokens.slice(from, end));
  return args;
}

function enabledSource(source: string, language: "js" | "swift" | "rs" | "kt", platform: Platform) {
  // Discard skipped test registrations and their entire callbacks/suites, including nested tests.
  const disabled = {
    js: /\b(?:test|it|describe)\s*\.\s*(?:skip|todo|skipIf|runIf)\s*(?:\.\s*each\s*)?\(/g,
    swift: /@(?:Test|Suite)\s*\(/g,
    rs: /#\s*\[\s*ignore\b[^\]]*\]/g,
    kt: /@(?:Ignore|Disabled)\b/g,
  }[language];
  const tokens = lex(source), ends = groups(tokens);
  // Mask string and comment contents without moving offsets.
  const structural = source.replace(/[^\n]/g, " ").split("");
  for (const token of tokens) if (!token.literal) {
    for (let i = token.at; i < token.end; i++) structural[i] = source[i]!;
  }
  const ranges: [number, number][] = [];
  for (const match of structural.join("").matchAll(disabled)) {
    let i = tokens.findIndex(token => token.at >= match.index);
    let removalStart = match.index;
    if (language === "js") {
      i += 3;
      const modifier = tokens[i - 1]?.value;
      if (modifier === "skipIf" || modifier === "runIf") {
        const conditionEnd = ends.get(i);
        if (conditionEnd === undefined) continue;
        const condition = tokens.slice(i + 1, conditionEnd).map(token => token.literal ? JSON.stringify(token.value) : token.value).join("");
        const os = platform === "Windows" ? "win32" : platform === "Mac" ? "darwin" : undefined;
        const comparison = /^process\.platform(===|!==)"(\w+)"$/.exec(condition);
        const value = condition === "true" ? true : condition === "false" ? false :
          comparison && os ? (comparison[2] === os) === (comparison[1] === "===") : undefined;
        if (value !== (modifier === "skipIf")) continue;
        i = conditionEnd + 1;
      }
      if (tokens[i]?.value === "." && tokens[i + 1]?.value === "each" && ends.has(i + 2)) i = ends.get(i + 2)! + 1;
    } else {
      if (language === "rs") {
        const previous = [...ends].find(([start, end]) => end === i - 1 && tokens[start - 1]?.value === "#");
        if (previous) removalStart = tokens[previous[0] - 1]!.at;
      }
      if (language === "swift") {
        const end = ends.get(i + 2);
        if (end === undefined || !/\. (?:disabled\b|enabled \( if : false\b)/.test(
          tokens.slice(i + 3, end).filter(token => !token.literal).map(token => token.value).join(" "),
        )) continue;
        i = end + 1;
      }
      while (i >= 0 && i < tokens.length) {
        const token = tokens[i]!;
        if (!token.literal && token.at >= match.index + match[0].length && token.value === "{") break;
        i = (ends.get(i) ?? i) + 1;
      }
    }
    const end = ends.get(i);
    if (end !== undefined) ranges.push([removalStart, tokens[end]!.end]);
  }
  return tokens.filter(token => !ranges.some(([start, end]) => start <= token.at && token.at < end));
}

function fixtureUses(root: string, platform: Platform, fixtures: string[]) {
  const patterns = {
    Mac: ["collector/Tests/**/*.swift"],
    Windows: ["windows/{src,tests}/**/*.test.{ts,tsx,js,mjs}", "windows/src-tauri/{src,tests}/**/*.rs"],
    Hub: ["hub/test/**/*.test.ts", "{packages,plugins}/**/*.test.{ts,tsx,js,mjs}"],
    Android: ["android/**/src/{test,androidTest,unitTest}/**/*.{kt,java}"],
  };
  const used = new Set<string>();
  for (const pattern of patterns[platform]) for (const file of files(root, pattern)) {
    const language = file.endsWith(".rs") ? "rs" : file.endsWith(".swift") ? "swift" : platform === "Android" ? "kt" : "js";
    if (language === "js" && !/\.test\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = read(root, file);
    if (!fixtures.some(fixture => source.includes(basename(fixture)) || source.includes("schema/fixtures"))) continue;
    let tokens = enabledSource(source, language, platform);
    if (language === "rs" && !file.startsWith("windows/src-tauri/tests/") && !/(?:^|\/)tests(?:\/|\.rs$)/.test(file)) {
      const ends = groups(tokens);
      const testCode: Token[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i]?.value !== "#" || tokens[i + 1]?.value !== "[") continue;
        const end = ends.get(i + 1);
        if (end === undefined) continue;
        const attribute = text(tokens.slice(i + 2, end));
        if (!/^(?:cfg\(test\)|(?:\w+::)?test)$/.test(attribute)) continue;
        let start = end + 1;
        while (start < tokens.length && !["{", ";"].includes(tokens[start]!.value)) {
          start = (ends.get(start) ?? start) + 1;
        }
        const finish = ends.get(start);
        if (finish !== undefined) {
          testCode.push(...tokens.slice(i, finish + 1));
          i = finish;
        }
      }
      tokens = testCode;
    }
    const code = tokens.map(token => token.literal ? '""' : token.value).join(" ");
    const active = {
      js: /\b(?:test|it) (?:\(|\. (?:each|skipIf|runIf|concurrent|only)\b)/,
      swift: /@ Test\b|\bfunc test\w+ \(/,
      rs: /# \[ (?:\w+ :: )?test \]/,
      kt: /@ Test\b/,
    }[language];
    if (!active.test(code)) continue;
    for (const [index, token] of tokens.entries()) {
      if (!token.literal) continue;
      const path = token.value.replaceAll("\\", "/");
      const marker = path.indexOf("schema/fixtures/");
      const relative = marker < 0 ? "" : path.slice(marker + "schema/fixtures/".length).replace(/\/$/, "");
      // An import used only in removed tests is not evidence of coverage.
      if (language === "js" && tokens[index - 1]?.value === "from" && tokens[index - 2]?.value !== "}") {
        const name = tokens[index - 2]?.value;
        if (!tokens.some((other, i) => i !== index - 2 && !other.literal && other.value === name)) continue;
      }
      for (const fixture of fixtures) {
        if (relative === fixture || relative && fixture.startsWith(relative + "/") ||
            !relative && (path === fixture || path === "fixtures/" + fixture)) used.add(fixture);
      }
    }
  }
  return used;
}

function routeText(value: string) {
  return value.replace(/\\\([^)]*\)|\$\{[^}]*\}|\{[^}]*\}/g, parameter).split("?")[0]!;
}
function routeKeys(method: string, raw: string) {
  const route = routeText(raw);
  const start = route.indexOf("/v1/");
  if (start < 0 || !http.test(method)) return [];
  return [method + " " + route.slice(start)];
}

function calls(source: string, pattern: RegExp) {
  const tokens = lex(source), ends = groups(tokens);
  return tokens.flatMap((token, index) => {
    if (token.literal || !pattern.test(token.value)) return [];
    let start = index + 1;
    if (tokens[start]?.value === "<") {
      let depth = 0;
      do {
        const item = tokens[start++]!;
        if (item.value === "<") depth++;
        if (item.value === ">") depth--;
      } while (depth && start < tokens.length);
    }
    const end = ends.get(start);
    if (tokens[start]?.value !== "(" || end === undefined) return [];
    return [{ args: argumentsOf(tokens, start, end, ends), at: token.at }];
  });
}
const text = (tokens: Token[] | undefined) => tokens?.map(token => token.value).join("") ?? "";

function windowsWebRoutes(source: string) {
  return calls(source, /^hubRequest$/).flatMap(({ args }) => {
    const [path, options] = args;
    if (!path?.length) return [];
    const method = options?.findIndex((token, i) => token.value === "method" && options[i + 1]?.value === ":") ?? -1;
    // entry(path, id), concatenation and template literals are the web client's route builders.
    const ends = groups(path);
    function evaluate(from: number, until: number): string {
      let route = "", part: string[] = [];
      for (let i = from; i < until; i++) {
        const token = path![i]!;
        if (token.literal) part.push(token.value);
        else if (token.value === "entry" && path![i + 1]?.value === "(") {
          const end = ends.get(i + 1);
          if (end === undefined) break;
          const [base] = argumentsOf(path!, i + 1, end, ends);
          part.push(evaluate(i + 2, i + 2 + base!.length) + "/" + parameter);
          i = end;
        } else if (token.value === "+") {
          route += part.join("") || parameter;
          part = [];
        } else {
          i = ends.get(i) ?? i;
        }
      }
      return route + (part.join("") || parameter);
    }
    const route = evaluate(0, path.length);
    return routeKeys(method < 0 ? "GET" : options![method + 2]!.value, route);
  });
}

function macRoutes(source: string, memberPath: string) {
  const literals = lex(source).filter(token => token.literal && token.value.startsWith("/v1/"));
  const lookup = (name: string, at: number) =>
    literals.findLast(token => token.at < at && new RegExp("\\b(?:let|var)\\s+" + name + "\\s*=\\s*$").test(source.slice(Math.max(0, token.at - 120), token.at)))?.value;
  return calls(source, /^(get|send|call|request)$/).flatMap(({ args, at }) => {
    const kind = /\w+/.exec(source.slice(at))?.[0];
    const path = args[kind === "get" || kind === "send" ? 1 : kind === "call" ? 2 : 0];
    const namedMethod = args.find(arg => arg[0]?.value === "method" && arg[1]?.value === ":")?.[2]?.value;
    const method = kind === "call" ? text(args[1]) : kind === "send" ? text(args[0]) :
      namedMethod ?? (args[0]?.[0]?.value === "path" && args.some(arg => arg[0]?.value === "body") ? "POST" : "GET");
    const expression = text(path);
    let route = path?.find(token => token.literal && token.value.startsWith("/v1/"))?.value;
    route ??= expression === "target.path" ? memberPath : /^\w+$/.test(expression) ? lookup(expression, at) : undefined;
    if (!route) return [];
    if (path?.some(token => token.value === "+") && route.endsWith("/")) route += parameter;
    const suffix = /\\\((\w+)\)$/.exec(route);
    if (suffix && new RegExp("let " + suffix[1] + " = [^\\n]+\\.map \\{ \"/").test(source.slice(0, at))) {
      return [...routeKeys(method, route.slice(0, suffix.index)), ...routeKeys(method, route.slice(0, suffix.index) + "/" + parameter)];
    }
    return routeKeys(method, route);
  });
}

function rustProduction(source: string) {
  return source.split(/^\s*#\[cfg\(test\)\]\s*(?:pub\s+)?mod\s+tests\b/m)[0]!;
}

function rustRoutes(source: string) {
  const routes: string[] = [];
  // Tests contain simulated HTTP requests. Rust's inline test modules are at the end of source files.
  const production = rustProduction(source);
  for (const { args, at } of calls(production, /^(request|local_request|get|post|put|patch|delete)$/)) {
    const kind = /^\w+/.exec(production.slice(at))![0];
    const method = ["request", "local_request"].includes(kind) ? args[1]?.[2]?.value ?? "" : kind.toUpperCase();
    const arg = args[kind === "request" || kind === "local_request" ? 2 : 0];
    let url = arg?.find(token => token.literal && token.value.includes("/v1/"))?.value;
    if (!url && arg) {
      const name = text(arg).replace(/^&/, "");
      if (/^\w+$/.test(name)) {
        url = [...production.slice(0, at).matchAll(new RegExp(
          "\\blet\\s+" + name + "\\s*=\\s*(?:format!\\(\\s*)?\"([^\"]*/v1/[^\"]*)\"", "g"))].at(-1)?.[1];
      }
    }
    if (url) routes.push(...routeKeys(method, url));
  }
  for (const { args } of calls(production, /^send$/)) {
    if (args[0]?.[0]?.literal && args[1]?.[0]?.literal) routes.push(...routeKeys("POST", args[1][0].value));
  }
  // send_once(state, binding, op, Method::POST, "/v1/...", ...) reaches whichever backend is in use.
  for (const { args } of calls(production, /^send_once$/)) {
    const method = args[3]?.at(-1)?.value, url = args[4]?.find(token => token.literal && token.value.includes("/v1/"))?.value;
    if (method && url) routes.push(...routeKeys(method, url));
  }
  return routes;
}

function remoteMappings(source: string) {
  const tokens = lex(source), ends = groups(tokens);
  const routes = new Set<string>(), ops = new Set<string>();
  const values = tokens.map(token => token.literal ? JSON.stringify(token.value) : token.value);
  for (let i = 0; i < tokens.length; i++) {
    if (!values.slice(i, i + 4).join(" ").startsWith("match ( method ,")) continue;
    const endTuple = ends.get(i + 1);
    if (endTuple === undefined || tokens[endTuple + 1]?.value !== "{") continue;
    const end = ends.get(endTuple + 1);
    if (end === undefined) continue;
    const dispatch = values.slice(endTuple + 2, end).join(" ");
    for (const arm of dispatch.matchAll(/\( Method :: (\w+) , \[ ([^\]]+)\] \)(?: if (.*?))? =>/g)) {
      const parts = arm[2]!.split(",").map(part => part.trim()).filter(Boolean);
      const rest = parts.at(-1)?.endsWith("..");
      if (rest) parts.pop();
      let paths = ["/v1"];
      for (const part of parts) {
        const alternatives = part.includes("|") || part.startsWith('"')
          ? lex(part).filter(token => token.literal).map(token => token.value) : [parameter];
        paths = paths.flatMap(path => alternatives.map(value => path + "/" + value));
      }
      for (const path of paths) {
        routes.add(arm[1] + " " + path);
        if (rest && /\. len \( \) < = 1/.test(arm[3] ?? "")) routes.add(arm[1] + " " + path + "/" + parameter);
      }
    }
  }
  for (const { args, at } of calls(source, /^(op|send_op|send|read_records)$/)) {
    const index = source.startsWith("read_records", at) ? 3 : source.startsWith("send_op", at) ? 1 : 0;
    const argument = args[index]?.[0];
    if (argument?.literal) ops.add(argument.value);
  }
  // These sends choose an operation in an if expression returning (op, fields).
  for (const match of values.join(" ").matchAll(/let \( op , mut \w+ \) = if .*? ;/g)) {
    for (const candidate of match[0].matchAll(/\{ \( "([^"]*)" ,/g)) ops.add(candidate[1]!);
  }
  return { routes, ops };
}


// These Rust callers use the paired session directly instead of forwarding through hub_api.rs.
// Match the local HTTP leaf to the operation at its alternate transport call site.
function nativeMappings(sources: Map<string, string>, remote: ReturnType<typeof remoteMappings>) {
  const launcher = sources.get("transcribe/launcher.rs") ?? "";
  const destination = sources.get("operation_trace.rs") ?? "";
  const getOp = /if op == "([^"]+)" \{\s*client\.get/.exec(destination)?.[1];
  const arms = launcher.slice(launcher.indexOf("let path = match op {")).split(/^\s*_ =>/m)[0]!;
  for (const arm of arms.matchAll(/"([a-z.]+)"\s*=>((?:(?!"[a-z.]+?"\s*=>)[\s\S])*)/g)) {
    const path = lex(arm[2]!).find(token => token.literal && token.value.startsWith("/v1/"))?.value;
    if (!path || !launcher.includes(".send(op, &path") || !getOp) continue;
    for (const route of routeKeys(arm[1] === getOp ? "GET" : "POST", path)) remote.routes.add(route);
    remote.ops.add(arm[1]!);
  }
  const voice = sources.get("transcribe/mod.rs") ?? "";
  const sampleCommand = voice.slice(voice.indexOf("fn audio_voice_sample"));
  const sampleOp = calls(sampleCommand, /^send$/).find(({ args }) => args[0]?.[0]?.literal)?.args[0]?.[0]?.value;
  if (sampleOp && /\bfetch_sample\(/.test(sampleCommand)) {
    for (const route of rustRoutes(voice.slice(0, voice.indexOf("fn audio_voice_sample")))) remote.routes.add(route);
    remote.ops.add(sampleOp);
  }
  for (const [file, source] of sources) {
    const requests = rustRoutes(source);
    for (const { args } of calls(source, /^send$/)) {
      const op = args[0]?.[0];
      if (!op?.literal) continue;
      const path = args[1]?.[0];
      if (path?.literal && path.value.startsWith("/v1/")) {
        for (const route of routeKeys("POST", path.value)) remote.routes.add(route);
        remote.ops.add(op.value);
        continue;
      }
      const sameLeaf = requests.find(route => route.split(" ")[1]?.slice(4).replaceAll("/", ".") === op.value);
      if (sameLeaf && file !== "hub_api.rs") {
        remote.routes.add(sameLeaf);
        remote.ops.add(op.value);
      }
    }
  }
}

export async function inspectParity(root: string) {
  const fixtures = files(root, "schema/fixtures/**/*").map(file => file.slice("schema/fixtures/".length));
  const usage = {
    Mac: fixtureUses(root, "Mac", fixtures), Windows: fixtureUses(root, "Windows", fixtures),
    Hub: fixtureUses(root, "Hub", fixtures), Android: fixtureUses(root, "Android", fixtures),
  };
  const macFiles = files(root, "collector/Sources/Collector/**/*.swift");
  const segment = "collector/Sources/Collector/Viewer/TimelineSegmentActions.swift";
  const segmentSource = existsSync(join(root, segment)) ? read(root, segment) : "";
  const segmentPath = lex(segmentSource).find(token => token.literal && token.value.startsWith("/v1/"))?.value ?? "";
  const mac = new Set(macFiles.flatMap(file => macRoutes(read(root, file), segmentPath)));
  const web = files(root, "windows/src/**/*.{ts,tsx}").filter(file => !/\.test\.tsx?$/.test(file));
  const rust = files(root, "windows/src-tauri/src/**/*.rs").filter(file => !/(?:^|\/)tests(?:\/|\.rs$)/.test(file));
  const rustSources = new Map(rust.map(file => [file.slice("windows/src-tauri/src/".length), rustProduction(read(root, file))]));
  const win = new Set([...web.flatMap(file => windowsWebRoutes(read(root, file))), ...[...rustSources.values()].flatMap(rustRoutes)]);
  const remote = remoteMappings(["hub_api.rs", "remote_ops.rs"].map(file => rustSources.get(file) ?? "").join("\n"));
  nativeMappings(rustSources, remote);
  const permissionsPath = join(root, "hub/src/devices/permissions.ts");
  const permissionsSource = readFileSync(permissionsPath, "utf8");
  const { auditOp } = await import(pathToFileURL(permissionsPath).href);
  // Use the permission function to classify names, including constants imported into its sets.
  const imported = [...permissionsSource.matchAll(/from "(\.[^"]+)"/g)]
    .map(([, file]) => resolve(dirname(permissionsPath), file!))
    .filter(existsSync);
  const candidates = [permissionsSource, ...imported.map(file => readFileSync(file, "utf8"))]
    .flatMap(source => lex(source).filter(token => token.literal).map(token => token.value));
  const declared = new Set(candidates.flatMap(value => [value, "agent." + value])
    .filter(op => /^[a-z][a-z0-9_.-]*$/.test(op) && auditOp(op) === op && op !== "unknown_op"));
  // Segment cut is dispatched separately from the role registry.
  const cut = join(root, "hub/src/devices/segment-delete-sync.ts");
  const cutNames = existsSync(cut) ? /const operations = new Set\(\[([^\]]+)\]\.map/.exec(readFileSync(cut, "utf8"))?.[1] : undefined;
  const separate = new Set(cutNames ? lex(cutNames).filter(token => token.literal).map(token => "audio.cut." + token.value) : []);
  const unknown = [...remote.ops].filter(op => auditOp(op) !== op && !separate.has(op));
  const native = new Set<string>();
  for (const source of rustSources.values()) {
    for (const { args } of calls(source, /^(send|send_viewer)$/)) {
      const name = args[0]?.[0];
      if (name?.literal && declared.has(name.value)) native.add(name.value);
    }
    const tokens = lex(source);
    for (let i = 0; i < tokens.length; i++) {
      const name = tokens[i + 2];
      if (tokens[i]?.value === "op" && tokens[i + 1]?.value === ":" && name?.literal && declared.has(name.value)
        && tokens[i + 3]?.value === "." && tokens[i + 4]?.value === "into") native.add(name.value);
    }
  }
  const observed = [
    ...[...usage.Mac].filter(file => !usage.Windows.has(file)).map(file => "fixture " + file),
    ...[...mac].filter(route => !win.has(route)).map(route => "hub " + route),
    ...[...win].filter(route => !remote.routes.has(route)).map(route => "remote " + route),
    ...[...declared].filter(op => !remote.ops.has(op) && !native.has(op)).map(op => "device " + op),
  ].sort();
  return { fixtures, usage, mac, win, remote, observed, unknown: unknown.sort() };
}

export function reconcile(observed: string[], registry: Registry) {
  const registered = new Set([...Object.keys(registry.gaps), ...Object.keys(registry.exceptions)]);
  const actual = new Set(observed);
  return {
    missing: observed.filter(key => !registered.has(key)),
    stale: [...registered].filter(key => !actual.has(key)).sort(),
    invalid: [...registered].filter(key => {
      const gap = Object.hasOwn(registry.gaps, key), exception = Object.hasOwn(registry.exceptions, key);
      const note = gap ? registry.gaps[key] : registry.exceptions[key];
      return (gap && exception) || typeof note !== "string" || !note.trim();
    }).sort(),
  };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const registry: Registry = JSON.parse(read(root, "scripts/windows-parity.json"));
  const facts = await inspectParity(root);
  const { missing, stale, invalid } = reconcile(facts.observed, registry);
  console.log(`Shared fixtures (${facts.fixtures.length}): ${Object.entries(facts.usage).map(([name, set]) => `${name} ${set.size}`).join(", ")}`);
  console.log(`Hub requests: Mac ${facts.mac.size}, Windows ${facts.win.size}; remote mappings ${facts.remote.routes.size}`);
  for (const kind of ["fixture", "hub", "remote", "device"]) {
    const keys = facts.observed.filter(key => key.startsWith(kind + " "));
    const gaps = keys.filter(key => Object.hasOwn(registry.gaps, key));
    const exceptions = keys.filter(key => Object.hasOwn(registry.exceptions, key));
    console.log(`${kind}: ${gaps.length} registered gap(s), ${exceptions.length} exception(s)`);
    if (!process.argv.includes("--check")) for (const key of [...gaps, ...exceptions]) {
      console.log(`  ${key.slice(kind.length + 1)} — ${registry.gaps[key] ?? registry.exceptions[key]}`);
    }
  }
  for (const key of missing) console.log(`Unregistered: ${key}`);
  for (const key of stale) console.log(`Stale registry entry: ${key}`);
  for (const key of invalid) console.log(`Invalid registry entry: ${key}`);
  for (const op of facts.unknown) console.log(`Unknown remote device operation: ${op}`);
  if (process.argv.includes("--check") && (missing.length || stale.length || invalid.length || facts.unknown.length)) process.exitCode = 1;
}
