// Narrow, experimental subset. See README for evidence and rejected formats.
import { basename, isAbsolute } from "node:path";

const envelope = new Set([
  "type", "uuid", "parentUuid", "sessionId", "timestamp", "cwd", "gitBranch", "version",
  "message", "isSidechain", "isMeta", "isSynthetic", "permissionMode",
]);
const human = new Set([...envelope, "origin", "humanInput"]);
const assistant = new Set([...envelope, "requestTokenAnchor", "requestId"]);
const result = new Set([...envelope, "toolUseResult", "sourceToolUseID"]);
const answer = new Set(["id", "type", "role", "model", "content", "stop_reason", "stop_sequence", "usage"]);
const input = new Set(["role", "content"]);
const textBlock = new Set(["type", "text"]);
const humanOrigin = new Set(["kind"]);
const typedText = new Set(["text"]);
const workspace = new Set(["type", "sessionId", "directories"]);
const only = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => keys.has(key));
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function timestamp(value) {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d\d-\d\dT[0-2]\d:[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return NaN;
  const time = Date.parse(match[1] + "Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== match[1]) return NaN;
  return Date.parse(value);
}

// Drop the entire turn on injected markup or obvious credentials. The host still
// applies Tacit's current redaction policy before storage, including to the cwd.
const injected = /<\/?(?:system|developer|tool|think(?:ing)?|reasoning|private|command|local-command|task-notification|environment_context|instructions)(?:\b|_)|^This session is being continued from a previous conversation/i;
const credential = /-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:bearer|basic)\s+\S+|(?:password|passwd|pwd|token|api[-_]?key|secret|authorization|cookie|密码|口令)["']?\s*(?:[:：=]|是|为)|:\/\/[^/\s]*@/i;
const keyPrefix = /(?:sk-|gh[pors]_|github_pat_|glpat-|xox[a-z]-|AKIA|ASIA|AIza|hf_)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/i;
function safe(text) {
  return typeof text === "string" && text.trim() && text.length <= 90_000
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:^|[\r\n])\s*\[(?:我|AI)\]/u.test(text)
    && !injected.test(text) && !credential.test(text) && !keyPrefix.test(text);
}

function textPart(block) {
  return only(block, textBlock) && block.type === "text" && typeof block.text === "string";
}

function matchesProject(cwd, project) {
  if (!safe(cwd) || !isAbsolute(cwd) || /[\r\n]/.test(cwd)
    || cwd.split(/[\\/]/).some(part => part === ".." || part === ".")) return false;
  // Qoder has two Windows drive-colon encodings. Never resolve or visit cwd.
  return [cwd.replace(/:/g, "-"), cwd.replace(/:/g, "")]
    .some(path => path.replace(/[\\/]+/g, "-") === basename(project));
}

function prompt(row, project) {
  const { message, origin, humanInput, cwd } = row;
  if (!only(row, human) || !only(message, input) || message.role !== "user"
    || !only(origin, humanOrigin) || origin.kind !== "human" || !only(humanInput, typedText)
    || !Array.isArray(message.content) || message.content.length !== 1 || !textPart(message.content[0])
    || message.content[0].text !== humanInput.text || !safe(humanInput.text) || !matchesProject(cwd, project)) return;
  return { uuid: row.uuid, text: humanInput.text, cwd };
}

// Return complete, parent-linked turns only. Never persist unfinished text.
// Qoder can put the text, a tool call and the stop marker on separate rows.
export function turns(lines, session, project, from) {
  const completed = [];
  let turn, directory;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { turn = undefined; continue; }
    if (row?.type === "workspace-directories") {
      if (row.sessionId !== session || !only(row, workspace)
        || !Array.isArray(row.directories) || row.directories.length !== 1
        || !matchesProject(row.directories[0], project)
        || directory && directory !== row.directories[0]) return [];
      directory = row.directories[0];
      continue;
    }
    if (row?.type === "session_meta" || row?.type === "session") return [];
    if (row && row.type !== "assistant" && row.type !== "user"
      && (row.private || row.isPrivate || row.sensitivity || row.context || row.isSidechain
        || row.agentId || row.isSubagent || row.is_subagent || row.thread_source)) return [];
    if (["last-prompt", "active-leaf", "runtime-config"].includes(row?.type)) continue;

    const time = timestamp(row?.timestamp);
    if (row?.sessionId !== session || !identifier(row.uuid) || !Number.isFinite(time) || time < from
      || [row.isSidechain, row.isMeta, row.isSynthetic].some(flag => flag !== undefined && flag !== false)) {
      turn = undefined;
      continue;
    }
    const msg = row.message;
    const asker = row.type === "user" && prompt(row, project);
    if (asker) {
      if (directory && directory !== asker.cwd) return [];
      directory = asker.cwd;
      turn = { ...asker, start: time, last: time, previous: row.uuid };
      continue;
    }
    if (!turn || row.parentUuid !== turn.previous || row.cwd !== turn.cwd || time < turn.last
      || !Array.isArray(msg?.content)) {
      turn = undefined;
      continue;
    }
    turn.previous = row.uuid;
    turn.last = time;
    if (row.type === "user" && turn.waiting && only(row, result) && only(msg, input) && msg.role === "user"
      && msg.content.length && msg.content.every(block => block?.type === "tool_result")) {
      turn.waiting = false;
      continue;
    }
    if (row.type !== "assistant" || !only(row, assistant) || !only(msg, answer) || msg.role !== "assistant"
      || msg.type !== "message" || !identifier(msg.id) || turn.waiting || msg.stop_sequence != null
      || (turn.reply && turn.reply.id !== msg.id)) {
      turn = undefined;
      continue;
    }

    const reply = turn.reply ??= { id: msg.id, chunks: [], tool: false };
    for (const block of msg.content) {
      if (textPart(block)) reply.chunks.push(block.text);
      else if (block?.type === "tool_use") reply.tool = true;
      else if (block?.type !== "thinking") { turn = undefined; break; }
    }
    if (!turn || msg.stop_reason == null) continue;
    if (msg.stop_reason === "tool_use" && reply.tool) {
      turn.reply = undefined;
      turn.waiting = true;
      continue;
    }
    const text = reply.chunks.join("");
    if (msg.stop_reason === "end_turn" && !reply.tool && safe(text)) {
      completed.push({
        promptId: turn.uuid, replyId: reply.id, start: turn.start, end: time, cwd: turn.cwd,
        body: `[我] ${turn.text}\n\n[AI] ${text}`,
      });
    }
    turn = undefined;
  }
  return completed;
}
