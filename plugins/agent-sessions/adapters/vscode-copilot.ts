import fs from "node:fs";
import path from "node:path";
import { appendText, desktopData, messageTime, revision, snapshot, workspace, type Rows } from "./desktop.ts";
import { directoriesIn, directoryEntries, type DatabaseSessionAdapter } from "./types.ts";
import type { Json } from "../session-events.ts";

// VS Code persists a base session and mutations, not an event per message.
// Apply only the requests and session ID. Never walk inherited object properties.
function restore(data: string): Json {
  let state: Json | undefined;
  for (const line of data.split("\n")) {
    if (!line.trim()) continue;
    const { kind, k, v, i } = JSON.parse(line);
    if (kind === 0) { state = v; continue; }
    if (!state || !Array.isArray(k) || !k.length || k.length > 64) throw new SyntaxError();
    if (k[0] !== "requests" && k[0] !== "sessionId") continue;
    let parent = state;
    for (const [index, part] of k.entries()) {
      if (Array.isArray(parent) ? !Number.isSafeInteger(part) || part < 0 || part > parent.length
        : !parent || typeof parent !== "object" || typeof part !== "string" || ["__proto__", "prototype", "constructor"].includes(part)) {
        throw new SyntaxError();
      }
      if (index !== k.length - 1) {
        if (!Object.hasOwn(parent, part)) throw new SyntaxError();
        parent = parent[part];
      } else if (kind === 1) parent[part] = v;
      else if (kind === 3) delete parent[part];
      else if (kind === 2) {
        const arr = parent[part] ??= [];
        if (!Array.isArray(arr) || (v !== undefined && !Array.isArray(v))) throw new SyntaxError();
        if (i !== undefined) {
          if (!Number.isSafeInteger(i) || i < 0 || i > arr.length) throw new SyntaxError();
          arr.length = i;
        }
        for (const value of v ?? []) arr.push(value);
      } else throw new SyntaxError();
    }
  }
  if (!state) throw new SyntaxError();
  return state;
}

function fromCopilot(request: Json) {
  const agent = request.agent;
  const extension = agent?.extensionId?.value ?? agent?.extensionId;
  if (typeof extension === "string" && !/^github\.copilot(?:-chat)?$/i.test(extension)) return false;
  // Delegated CLI, cloud, and other extensions have their own histories.
  if (/copilot[-.]?cli|codingagent|cloud-agent/i.test(String(agent?.id))) return false;
  return !!extension || /^github\.copilot(?:[-.]|$)/i.test(agent?.id ?? "") || /^copilot\//i.test(request.modelId ?? "");
}

function finalAnswer(response: unknown) {
  if (typeof response === "string") return response;
  if (!Array.isArray(response)) return "";
  const parts: string[] = [];
  for (const part of response) {
    if (part?.kind === "toolInvocationSerialized" || part?.kind === "toolInvocation") {
      parts.length = 0;
      continue;
    }
    // Serialized Markdown is a plain { value } object. Other parts can carry
    // internal tool input, thinking, errors and file references under the same key.
    const value = typeof part === "string" ? part : part?.kind === "markdownContent" ? part.content?.value
      : !part?.kind ? part?.value : null;
    if (typeof value === "string") parts.push(value);
  }
  return parts.join("");
}

function* files(dir: string) {
  const entries = directoryEntries(dir);
  const names = new Set(entries.filter(e => e.isFile()).map(e => e.name));
  for (const name of names) {
    if (name.endsWith(".jsonl") || (name.endsWith(".json") && !names.has(name + "l"))) {
      yield { path: path.join(dir, name) };
    }
  }
}

export const vscodeCopilot: DatabaseSessionAdapter = {
  id: "vscode-copilot",
  *databases({ vscodeDir }) {
    const override = vscodeDir ?? process.env.RA_VSCODE_DIR;
    for (const root of override ? [override] : [desktopData(undefined, "Code"), desktopData(undefined, "Code - Insiders")]) {
      if (!root) continue;
      for (const dir of directoriesIn(path.join(root, "User", "workspaceStorage"))) yield* files(path.join(dir, "chatSessions"));
      yield* files(path.join(root, "User", "globalStorage", "emptyWindowChatSessions"));
    }
  },
  readDatabase({ path: file }, previous, floor, rescan) {
    return snapshot(previous, rescan, () => revision(file), () => {
      const stat = fs.statSync(file);
      if (stat.mtimeMs < floor) return { rows: [], visibility: "empty" };
      if (!stat.size || stat.size > 64 * 1024 * 1024) return null;
      const data = fs.readFileSync(file, "utf8");
      const chat = file.endsWith(".jsonl") ? restore(data) : JSON.parse(data);
      if (!Array.isArray(chat?.requests) || typeof chat.sessionId !== "string" || !chat.sessionId) return "format-changed";
      const cwd = workspace(path.dirname(path.dirname(file)));
      const rows: Rows = [];
      let found = false, readable = false;
      for (const r of chat.requests) {
        if (!r || r.hiddenFromTranscript || r.requestHiddenFromTranscript || r.isHidden || r.shouldBeRemovedOnSend
          || r.isSystemInitiated || r.systemInitiatedLabel || r.agentHostMetadata || r.isAutoGenerated || !fromCopilot(r)) continue;
        found = true;
        const prompt = typeof r.message === "string" ? r.message : r.message?.text;
        if (!messageTime(r.timestamp) || typeof prompt !== "string" || !prompt.trim()) continue;
        readable = true;
        appendText(rows, chat.sessionId, cwd, "user", r.timestamp, prompt, floor);
        if (r.isCanceled || r.result?.errorDetails || (r.modelState && r.modelState.value !== 1)) continue;
        const completed = messageTime(r.modelState?.completedAt) ?? messageTime(r.responseTimestamp);
        appendText(rows, chat.sessionId, cwd, "assistant", completed, finalAnswer(r.response), floor, true);
      }
      return { rows, visibility: readable ? undefined : found ? "no_transcript" : "empty" };
    });
  },
};
