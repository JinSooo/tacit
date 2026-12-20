import { existsSync, statSync } from "node:fs";
import { win32 } from "node:path";
import { findWindowsCommand } from "./llm/windows-command.ts";
import { windowsEnvValue } from "./windows-env.ts";

const isFile = (file: string) => {
  try { return statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
};

export function windowsAgentExecutable(command: string, home: string, env: NodeJS.ProcessEnv, file = isFile) {
  if (command === "claude" || command === "codex") {
    const found = findWindowsCommand(command, env, file);
    if (found) return found;
  }
  const directories = (windowsEnvValue(env, "PATH") ?? "").split(";").map(dir => dir.trim().replace(/^"(.*)"$/, "$1"));
  const roaming = windowsEnvValue(env, "APPDATA") || win32.join(home, "AppData", "Roaming");
  directories.push(win32.join(roaming, "npm"), win32.join(home, ".local", "bin"));
  const extensions = [".exe", ".com", ".cmd", ".bat", ".ps1"];
  for (const dir of directories.filter(dir => win32.isAbsolute(dir))) {
    for (const extension of extensions) {
      const candidate = win32.join(dir, command + extension);
      if (file(candidate)) return candidate;
    }
  }
  return null;
}

export function windowsAntigravityInstalled(home: string, env: NodeJS.ProcessEnv, file: (path: string) => boolean = existsSync) {
  const local = windowsEnvValue(env, "LOCALAPPDATA") || win32.join(home, "AppData", "Local");
  return [win32.join(local, "Programs"), windowsEnvValue(env, "ProgramFiles"), windowsEnvValue(env, "ProgramFiles(x86)")]
    .some(base => base && file(win32.join(base, "Antigravity", "Antigravity.exe")));
}

export const withoutBom = (text: string) => text.replace(/^\uFEFF/, "");
export const configEol = (text: string) => text.match(/\r?\n/)?.[0] ?? "\n";

type JsonObject = Record<string, unknown>;
type JsonNode = { start: number; end: number; properties?: Property[]; items?: Item[] };
type Item = { start: number; value: JsonNode; comma?: number };
type Property = Item & { key: string };
type Edit = { start: number; end: number; text: string };
const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

/** Input was already validated by JSON.parse. Locate changed values without re-encoding their neighbors. */
export function patchJsonConfig(before: string, original: JsonObject, updated: JsonObject) {
  if (!before) return JSON.stringify(updated, null, 2) + "\n";
  const tokens = Array.from(withoutBom(before).matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g));
  const offset = before.startsWith("\uFEFF") ? 1 : 0;
  let cursor = 0;
  const position = () => tokens[cursor]!.index + offset;
  const token = () => tokens[cursor]?.[0];
  const value = (): JsonNode => {
    const start = position(), first = tokens[cursor++]![0];
    if (first === "{") {
      const properties: Property[] = [];
      while (token() !== "}") {
        const keyStart = position(), key = JSON.parse(tokens[cursor]![0]) as string;
        cursor += 2;
        const child = value();
        const comma = token() === "," ? position() : undefined;
        if (comma !== undefined) cursor++;
        properties.push({ key, start: keyStart, value: child, comma });
      }
      return { start, end: tokens[cursor++]!.index + offset + 1, properties };
    }
    if (first === "[") {
      const items: Item[] = [];
      while (token() !== "]") {
        const child = value();
        const comma = token() === "," ? position() : undefined;
        if (comma !== undefined) cursor++;
        items.push({ start: child.start, value: child, comma });
      }
      return { start, end: tokens[cursor++]!.index + offset + 1, items };
    }
    return { start, end: start + first.length };
  };
  const edits: Edit[] = [];
  const put = (start: number, end: number, text = "") => edits.push({ start, end, text });
  const deleteItems = (items: Item[], keep: (index: number) => boolean) => {
    const lastKept = items.findLastIndex((_, index) => keep(index));
    for (const [i, item] of items.entries()) {
      if (keep(i)) continue;
      put(item.start, item.value.end);
      const comma = i < lastKept ? item.comma : items[i - 1]?.comma;
      if (comma !== undefined) put(comma, comma + 1);
    }
    return lastKept;
  };
  // Hook cleanup only removes entries or nested fields. Match surviving items
  // in order so their original spacing, escapes and literal spellings survive.
  const survivors = (old: unknown[], next: unknown[]) => {
    const kept = new Map<number, number>();
    let i = 0;
    for (const [j, item] of next.entries()) {
      while (i < old.length && !subset(old[i], item)) i++;
      if (i === old.length) return null;
      kept.set(i++, j);
    }
    return kept;
  };
  const subset = (old: unknown, next: unknown): boolean => {
    if (Object.is(old, next)) return true;
    if (object(old) && object(next)) {
      return Object.entries(next).every(([key, item]) => Object.hasOwn(old, key) && subset(old[key], item));
    }
    return Array.isArray(old) && Array.isArray(next) && survivors(old, next) !== null;
  };
  const patch = (node: JsonNode, old: unknown, next: unknown) => {
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    if (node.properties && object(old) && object(next)) {
      const lastKept = deleteItems(node.properties, i => Object.hasOwn(next, node.properties![i]!.key));
      for (const prop of node.properties) {
        if (Object.hasOwn(next, prop.key)) patch(prop.value, old[prop.key], next[prop.key]);
      }
      const added = Object.keys(next).filter(key => !Object.hasOwn(old, key));
      if (added.length) {
        const entries = added.map(key => JSON.stringify(key) + ": " + JSON.stringify(next[key])).join(",");
        put(node.start + 1, node.start + 1, entries + (lastKept >= 0 ? "," : ""));
      }
      return;
    }
    if (node.items && Array.isArray(old) && Array.isArray(next)) {
      if (old.length === next.length) {
        for (const [i, item] of node.items.entries()) patch(item.value, old[i], next[i]);
        return;
      }
      if (old.length > next.length) {
        const kept = survivors(old, next);
        if (kept) {
          deleteItems(node.items, i => kept.has(i));
          for (const [i, j] of kept) patch(node.items[i]!.value, old[i], next[j]);
          return;
        }
      }
    }
    put(node.start, node.end, JSON.stringify(next));
  };
  patch(value(), original, updated);
  let after = before;
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    after = after.slice(0, edit.start) + edit.text + after.slice(edit.end);
  }
  const parsed = JSON.parse(withoutBom(after));
  if (!Bun.deepEquals(parsed, updated)) throw new Error("Could not safely update the JSON configuration");
  return after;
}

export function tomlSections(before: string) {
  const sections: { start: number; end: number; path: string[] }[] = [];
  let offset = 0, multiline = "";
  for (const line of before.split(/(?<=\n)/)) {
    const header = !multiline && withoutBom(line).match(/^\s*(\[(?!\[).*?\])\s*(?:#.*)?(?:\r?\n)?$/);
    if (!multiline && /^\s*\[\[/.test(line)) {
      if (sections.length) sections[sections.length - 1]!.end = offset;
      sections.push({ start: offset, end: before.length, path: [] });
    }
    if (header) {
      const parsed = Bun.TOML.parse(`${header[1]}\n__ra_marker = true`);
      const keys: string[] = [];
      let node = parsed as Record<string, any>;
      while (!("__ra_marker" in node)) { const key = Object.keys(node)[0]!; keys.push(key); node = node[key]; }
      if (sections.length) sections[sections.length - 1]!.end = offset;
      sections.push({ start: offset, end: before.length, path: keys });
    }
    // 多行字符串里的表头是用户数据，不能作为配置段处理。
    const tokens = line.match(/"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|#.*$/g) ?? [];
    for (const token of tokens) {
      if (multiline) { if (token === multiline) multiline = ""; }
      else if (token.startsWith("#")) break;
      else if (token === "'''" || token === '"""') multiline = token;
    }
    offset += line.length;
  }
  return sections;
}

// A managed block appended to a file without a terminator also has no final
// terminator. That lets disconnect remove the separator it inserted.
function appendBlock(before: string, block: string) {
  const eol = configEol(before);
  const needsSeparator = withoutBom(before).length > 0 && !before.endsWith("\n");
  const managed = block.replace(/\r?\n/g, eol);
  return needsSeparator ? before + eol + managed.trimEnd() : before + managed;
}

function removeBlock(before: string, start: number, end: number) {
  if (end === before.length && !before.endsWith("\n")) {
    const separator = before.slice(0, start).match(/\r?\n$/)?.[0];
    if (separator) start -= separator.length;
  }
  return before.slice(0, start) + before.slice(end);
}

export function patchWindowsYaml(before: string, begin: string, end: string, block?: string) {
  let start = -1, offset = 0, rest = before;
  for (const line of before.split(/(?<=\n)/)) {
    const marker = withoutBom(line).trim();
    if (marker === begin) {
      if (start >= 0) throw new Error("Invalid Tacit YAML block");
      start = offset + (offset === 0 && line.startsWith("\uFEFF") ? 1 : 0);
    } else if (marker === end && start >= 0) {
      if (block) {
        const eol = configEol(before);
        const managed = block.trimEnd().replace(/\r?\n/g, eol);
        return before.slice(0, start) + managed + (line.endsWith("\n") ? eol : "") + before.slice(offset + line.length);
      }
      rest = removeBlock(before, start, offset + line.length);
      start = -1;
      break;
    }
    offset += line.length;
  }
  if (start >= 0) throw new Error("Invalid Tacit YAML block");
  return block ? appendBlock(rest, block) : rest;
}
