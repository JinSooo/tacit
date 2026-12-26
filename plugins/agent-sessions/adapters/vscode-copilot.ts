import { createHash } from "node:crypto";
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
      const file = path.join(dir, name);
      yield { path: file, alternatePath: name.endsWith(".jsonl") ? file.slice(0, -1) : file + "l" };
    }
  }
}

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// Keep the first visible time and the response clock independently. If both
// were present on the first read, completion remains the display time.
function fallbackTimes(boundary: string[]) {
  const times = new Map<string, { key: string; first: number; response: number; token: string } | null>();
  for (const token of boundary) {
    // Older checkpoints only have key:first, for response-only snapshots.
    const [key, raw, other = raw, request] = token.split(":");
    const first = messageTime(raw), response = messageTime(other);
    if (!key || !first || !response) continue;
    const clock = { key, first, response, token };
    // The response can survive a format switch without its request ID.
    // A shared request time alone is never enough to identify an edit.
    for (const id of [key, request, key + ":" + first]) {
      if (id) times.set(id, times.has(id) ? null : clock);
    }
  }
  return times;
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
    let fallbacks = previous?.boundary ?? [];
    const scan = snapshot(previous, rescan, () => revision(file), () => {
      const stat = fs.statSync(file);
      if (stat.mtimeMs < floor) return { rows: [], visibility: "empty" };
      if (!stat.size || stat.size > 64 * 1024 * 1024) return null;
      const data = fs.readFileSync(file, "utf8");
      const chat = file.endsWith(".jsonl") ? restore(data) : JSON.parse(data);
      if (!Array.isArray(chat?.requests) || typeof chat.sessionId !== "string" || !chat.sessionId) return "format-changed";
      const cwd = workspace(path.dirname(path.dirname(file)));
      const rows: Rows = [];
      const known = fallbackTimes(fallbacks);
      fallbacks = [];
      const requests = new Map<number, number>(), replies = new Map<number, number>();
      const count = (map: Map<number, number>, time?: number) => {
        if (time) map.set(time, (map.get(time) ?? 0) + 1);
      };
      for (const r of chat.requests) {
        count(requests, messageTime(r?.timestamp));
        const responded = messageTime(r?.responseTimestamp), completed = messageTime(r?.modelState?.completedAt);
        count(replies, responded);
        if (completed !== responded) count(replies, completed);
      }
      let found = false, readable = false;
      for (const r of chat.requests) {
        if (!r || r.hiddenFromTranscript || r.requestHiddenFromTranscript || r.isHidden || r.shouldBeRemovedOnSend
          || r.isSystemInitiated || r.systemInitiatedLabel || r.agentHostMetadata || r.isAutoGenerated || !fromCopilot(r)) continue;
        found = true;
        const prompt = typeof r.message === "string" ? r.message : r.message?.text;
        const requested = messageTime(r.timestamp);
        if (!requested || typeof prompt !== "string" || !prompt.trim()) continue;
        readable = true;
        appendText(rows, chat.sessionId, cwd, "user", requested, prompt, floor);
        if (r.isCanceled || r.result?.errorDetails || (r.modelState && r.modelState.value !== 1)) continue;
        const completed = messageTime(r.modelState?.completedAt), responded = messageTime(r.responseTimestamp);
        let time = completed ?? responded, alternate = responded;
        if (!time) continue;
        const answer = finalAnswer(r.response).trim();
        if (!answer) continue;
        // VS Code may add completedAt after a visible answer was already read.
        // Keep that answer on the same side of pause and hour boundaries. A
        // changed answer or a new request must still use its own completion time.
        const key = digest([chat.sessionId, requested, prompt, answer]);
        const requestId = typeof r.requestId === "string" && r.requestId ? r.requestId : undefined;
        const request = digest(["request", chat.sessionId, requested, prompt, requestId]).slice(0, 32);
        const owner = known.get(request);
        const prior = known.get(key + ":" + completed) ?? (owner?.key === key ? owner : known.get(key));
        const uniqueRequest = requests.get(requested) === 1 || !!(requestId && owner);
        const uniqueResponse = responded !== undefined && replies.get(responded) === 1;
        const same = prior && (prior.first === completed
          || ((uniqueRequest || uniqueResponse) && (!responded || prior.response === responded)));
        const edited = !prior && owner && completed && uniqueRequest && (!responded || owner.response === responded);
        if (same) {
          time = prior.first;
          alternate = prior.response === time ? completed : prior.response;
          if (responded !== prior.response && completed !== prior.response) count(replies, prior.response);
          fallbacks.push(`${key}:${time}:${prior.response}:${request}`);
        } else if (edited) {
          // Only the same request can prove that an old response timestamp
          // belongs to a previous version of this answer.
          alternate = undefined;
          fallbacks.push(owner.token);
        } else if (responded && time >= floor) {
          fallbacks.push(`${key}:${time}:${responded}:${request}`);
        }
        const index = rows.length;
        appendText(rows, chat.sessionId, cwd, "assistant", time, answer, floor, true);
        const result = rows[index]?.result;
        if (!result) continue;
        result.reply = { digest: key, request: requestId ? request : undefined,
          times: edited ? [] : [completed, responded, alternate].filter((t): t is number => !!t && t !== time) };
        if (alternate && alternate !== time) result.alternateTime = alternate;
        if (requests.get(requested) === 1) result.requestKey = key.slice(0, 32);
        else if (requestId) result.requestKey = digest([key, requestId]).slice(0, 32);
      }
      // An old receipt cannot tell which of two requests sharing a timestamp
      // it belongs to. Never use that timestamp as a second identity.
      for (const { result } of rows) {
        if (result.alternateTime && replies.get(result.alternateTime) !== 1) delete result.alternateTime;
      }
      return { rows, visibility: readable ? undefined : found ? "no_transcript" : "empty" };
    });
    if (scan && scan !== "format-changed" && scan.progress !== previous) scan.progress.boundary = fallbacks;
    return scan;
  },
};
