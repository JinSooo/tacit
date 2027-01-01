import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { version } from "../../../package.json";
import type { AgentAction } from "../agent-operations.ts";
import { dataDirOf, resolvePort } from "../hub-json.ts";
import { localDateString, localDayStart } from "../local-date.ts";
import { AppUnreachable, WindowsAppNotRunning, appStatus, askApp, hasQuit, startWindowsApp, type AppAction } from "./app-command.ts";
import { AgentError, readHub, reason } from "./client.ts";
import { callerTool, disconnected, sessionID, type AgentClientOptions } from "./identity.ts";
export { callerTool, sessionID } from "./identity.ts";
import { gitOrigin } from "./context-cache.ts";
import { gitBashLauncher, powershellWord, shellWord, tacitCommand } from "./launcher.ts";
import { callTool, type AgentSession } from "./mcp.ts";
import { windowsEnvValue } from "../windows-env.ts";

const windows = process.platform === "win32";
const computer = windows ? "computer" : "Mac";
const captureIcon = windows ? "tray icon" : "menu bar icon";

const help = `tacit ${version}: look things up in Tacit, the user's activity history on this ${computer}, and act in it for them.

Look up (same privacy rules as the Tacit MCP tools)
  tacit project                        This directory's project: its ID, current tasks and open questions
  tacit tasks                          Every unfinished task in this project. --limit, --cursor
  tacit search [words]                 Records, tasks and projects. Every word must match
                                       --media image|audio|video filters imported media, even without words
  tacit timeline [YYYY-MM-DD]          Daily overviews and activity segments, including meetings and chats
  tacit get <id>                       One item. --level brief|detail|evidence, --version ID, --cursor C
  tacit status                         Is it recording? What is paused, missing or still waiting?

  search and timeline take --from and --to (YYYY-MM-DD or RFC 3339), --source, --device, --limit, --cursor.
  tasks, search and timeline stay inside this directory's project. --cwd DIR picks another project directory.
  Use --all only when the user asks across projects, or to locate a meeting or chat they ask you to open.

Change (only when the user asks)
  tacit task done|reopen|abandon <task-id>
  tacit rename <project-id> <new name>
  tacit summarize                      Summarize today now. Uses the user's model quota
  tacit add --title TEXT               Save one record. The body comes from standard input or --body TEXT.
                                       --ref ID, --url URL, --at TIME, --project NAME, --tag TAG, --private
  tacit import FILE...                 Save selected local images, audio or video in a local library.
                                       --title TEXT, --body TEXT, --at TIME, --project NAME, --tag TAG (repeatable),
                                       --to ID, --private, --ref ID. Relative paths use your starting directory.
                                       Results follow input order. "saving" is pending. Check with get <id>.
                                       If queued, retry_after_s estimates the next automatic attempt.
                                       Private imports return a status-only receipt valid for 24 hours.
  tacit pause [--until-tomorrow]       Stop recording for an hour, then start again by itself. Whatever happens
                                       in between is never recorded
  tacit resume                         End a pause made with tacit pause. A pause the user made is theirs to end

Show in the Tacit window
  tacit open [YYYY-MM-DD]              A day on the timeline, today by default
  tacit open <id>                      A task, project, record or activity segment
  tacit open forget                    The Delete recent records sheet. The user picks what goes and confirms

project, tasks and search give task and project IDs, which task and rename take. timeline and search give
activity and record IDs, which only get and open take.
A change prints "undo" with the command that takes it back, when there is one.
Private items cannot be read or changed. Deleting records, privacy, capture sources, settings and devices
are for the user to do in Tacit.
Results are printed as JSON, except project, which is text. Exit codes: 0 done, 1 refused or failed, 2 wrong usage.
`;

class UsageError extends Error {}
class HelpRequest extends Error {}

const text = { type: "string" } as const, flag = { type: "boolean" } as const;
const recordOptions = { title: text, body: text, ref: text, at: text, project: text, tag: { type: "string", multiple: true }, private: flag } as const;
const filters = { from: text, to: text, source: text, device: text, limit: text, cursor: text, cwd: text, all: flag };

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: T) {
  let parsed;
  try { parsed = parseArgs({ args, options: { ...options, help: { type: "boolean", short: "h" } }, allowPositionals: true }); }
  catch (error) { throw new UsageError((error as Error).message); }
  if ((parsed.values as { help?: boolean }).help) throw new HelpRequest();
  return parsed as ReturnType<typeof parseArgs<{ options: T; allowPositionals: true }>>;
}
function words(list: string[], min: number, max: number, usage: string) {
  if (list.length < min || list.length > max) throw new UsageError(`Usage: tacit ${usage}`);
  return list;
}
function day(value: string) {
  if (localDayStart(value) === null) throw new UsageError(`${value} is not a date. Use YYYY-MM-DD`);
  return value;
}
/** Only tasks and projects can be changed. An activity or record ID here means the wrong item was looked up. */
function changeable(id: string, kind: "task" | "project") {
  if (!/^[\w-]{1,128}$/.test(id)) throw new UsageError(`${id} is not a ${kind} ID. Activity and record IDs only work with get and open. Find the ${kind} with project, tasks or search`);
  return id;
}

/** The form of this command the caller can run again: the short name when the shell would find this very file. */
function commandName(env: NodeJS.ProcessEnv) {
  const file = tacitCommand(), found = file && Bun.which("tacit", { PATH: env.PATH });
  try { if (!file || found && realpathSync(found) === realpathSync(file)) return "tacit"; } catch { /* A dangling link falls through to the full path. */ }
  return windows ? windowsEnvValue(env, "MSYSTEM") ? gitBashLauncher(file!) : `& ${powershellWord(file!)}` : shellWord(file!);
}

const interrupted = new Set(["denied", "unsupported", "blocked", "unavailable", "stalled", "overloaded", "processing", "silent"]);
interface Recording {
  state: "recording" | "paused" | "not_running" | "unknown";
  paused_until?: string;
  paused_by?: "user" | "command";
  reason?: string;
  [detail: string]: unknown;
}
/**
 * Read from the app, so it still answers when the background service is down. `answered` is the status it just wrote on
 * request. Without one, the last status only shows how things were. Saying "not recording" then takes proof that the
 * app is gone, because someone told that nothing is recorded speaks freely (2026-12-17).
 */
export function recordingState(answered: Record<string, any> | null, last = answered, checkPid = true): Recording {
  const status = answered ?? last;
  if (!status || !Number.isFinite(Date.parse(status.time))) return { state: "unknown" };
  if (!answered && checkPid && hasQuit(status.pid)) return { state: "not_running", last_seen_at: status.time };
  const sources = Object.entries(status.sources ?? {});
  const audio = Object.entries({ microphone: status.audioCapture?.mic?.state, system_audio: status.audioCapture?.sys?.state })
    .filter(([, state]) => interrupted.has(state));
  const seen: Recording = {
    state: status.paused === true ? "paused" : "recording",
    ...(status.paused === true && status.pausedUntil ? { paused_until: status.pausedUntil, paused_by: status.pausedByCommand === true ? "command" : "user" } : {}),
    sources_on: sources.filter(([, on]) => on === true).map(([id]) => id),
    sources_off: sources.filter(([, on]) => on !== true).map(([id]) => id),
    missing_permissions: [...(status.axTrusted === false ? ["accessibility"] : []),
      ...(status.ocrEnabled === true && status.ocrGranted === false ? ["screen_recording"] : [])],
    ...(audio.length ? { audio_problems: Object.fromEntries(audio) } : {}),
  };
  return answered ? seen : { state: "unknown", last_known: { at: status.time, ...seen } };
}

/** The app sends the ranges its sheet offers, so the user is never told about one that is not there. */
export function deletionSteps(minutes: number[]) {
  const ranges = minutes.map(n => n % 60 ? `${n} minutes` : n === 60 ? "1 hour" : `${n / 60} hours`);
  return `The user picks the last ${ranges.slice(0, -1).join(", ")} or ${ranges.at(-1)} in Tacit, then confirms. No other range is offered. Nothing is deleted until then.`;
}

const unanswered = `Could not confirm whether Tacit is recording. Ask the user to check the Tacit ${captureIcon}. Nothing was changed.`;
const blocked = "The sandbox blocked this command from reaching Tacit, which may be running normally. Ask the user to approve running the same command outside the sandbox. Nothing was changed.";
/** Codex and similar tools run commands where this Mac's own services are out of reach. The system refuses that connection with EPERM, unlike a service that is down. */
async function sandboxed(env: NodeJS.ProcessEnv) {
  try {
    const { port } = resolvePort(env, dataDirOf(env));
    await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(500) });
    return false;
  } catch (error) { return (error as { code?: unknown }).code === "EPERM"; }
}

const refusals: Record<string, string> = {
  not_found: "Tacit has no such item. It may have been deleted. Look the ID up again with project, tasks or search.",
  private: "This item includes private records. Tacit does not let AI tools read or change it. The user can do this in Tacit.",
};
const appRefusals: Record<string, string> = {
  refused: `The user paused recording themselves, so only they can resume it, from the Tacit ${captureIcon}. Nothing was changed.`,
  not_ready: "Tacit is not set up yet. Ask the user to open it and finish the first step. Nothing was changed.",
  unavailable: `Tacit could not open it. Either this ${computer} is not allowed to delete records from the library it is connected to, or Tacit's background service is not running. Nothing was deleted.`,
};
const verbs: Record<string, string> = { active: "reopen", paused: "reopen", archived: "reopen", done: "done", abandoned: "abandon" };

/** The link for an item get returned. A segment opens its day at the record it starts with. */
export function itemLink(kind: string, item: { id: string; record_id?: string }): string | null {
  const segment = kind === "segment" && /^seg:(\d{4}-\d{2}-\d{2}):([0-9A-Z]{26})?/.exec(item.id);
  if (segment) return `tacit://timeline?date=${segment[1]}${segment[2] ? `&record=${segment[2]}` : ""}`;
  const id = kind === "record" ? item.record_id : item.id, page = { thread: "task", project: "project", record: "record" }[kind];
  return page && id && /^[\w-]{1,128}$/.test(id) ? `tacit://${page}?id=${id}` : null;
}

/** Where `tacit open` points the app. Links only show something; any web page can open one. Without a link it comes forward as it is. */
export function openArguments(link: string | null, command = tacitCommand()) {
  return [...(command ? ["-a", resolve(dirname(command), "../../..")] : []), ...(link ? [link] : [])];
}
async function open(link: string | null) {
  const target = openArguments(link);
  if (target.length) await new Promise<void>((done, fail) => execFile("/usr/bin/open", target, error =>
    error ? fail(new AgentError("Could not open the Tacit window. Ask the user to open Tacit.")) : done()));
}

class Commands {
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  readonly tool: string;
  private readonly session: AgentSession;
  constructor(private readonly options: AgentClientOptions) {
    this.env = options.env ?? process.env;
    // The launcher starts the bundled runtime from inside the app and passes the caller's directory along.
    this.cwd = this.env.TACIT_CWD || process.cwd();
    this.tool = callerTool(this.env);
    this.session = { id: sessionID(this.env), cwd: this.cwd, selectFiles: async () => ({ channel: "cli", cwd: this.cwd }) };
  }

  private async allowed() {
    const label = await disconnected(this.tool, this.env);
    if (label) throw new AgentError(`${label} is not connected to Tacit. Ask the user to connect it in Tacit under Settings → AI, then retry.`);
  }

  private async toolCall(name: string, args: Record<string, unknown>) {
    await this.allowed();
    const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
    const reply = await callTool({ name, arguments: given }, this.tool, this.session, "cli", `p${randomInt(100_000, 1_000_000)}`, this.options);
    if ("error" in reply) throw new UsageError(reply.error.message);
    return reply.result;
  }

  private async lookup(name: string, args: Record<string, unknown>) {
    const result = await this.toolCall(name, args);
    const output = result.content[0]!.text;
    if (result.isError) throw new AgentError(output);
    return output;
  }

  private filters({ limit, all, cwd, ...rest }: { limit?: string; all?: boolean; cwd?: string; from?: string; to?: string; cursor?: string }) {
    if (all && cwd !== undefined) throw new UsageError("Use either --all or --cwd");
    if (limit !== undefined && !/^([1-9]\d?|100)$/.test(limit)) throw new UsageError("--limit takes a number from 1 to 100");
    return { ...rest, limit: limit === undefined ? undefined : Number(limit), scope: all ? "all" : undefined,
      cwd: all ? undefined : resolve(this.cwd, cwd ?? ".") };
  }

  /** What MCP has no tool for. */
  private async hub(kind: AgentAction | "tasks" | "status", extra: Record<string, string> = {}, input?: object) {
    const params = new URLSearchParams({ tool: this.tool, session: this.session.id, cwd: this.cwd, ...extra });
    return await readHub(kind, params, AbortSignal.timeout(10_000), input, { ...this.options, launchedTool: "cli" }) as Record<string, any>;
  }

  private async change(kind: AgentAction, input: object) {
    await this.allowed();
    const value = await this.hub(kind, {}, input);
    if (value.result === "limited") {
      throw new AgentError(`AI tools can make 20 changes in 10 minutes, and that is used up. Nothing was changed. Try again in ${value.retry_after_s} seconds, or ask the user to do it in Tacit.`);
    }
    if (refusals[value.result]) throw new AgentError(`${refusals[value.result]} Nothing was changed.`);
    return value;
  }

  private shellArgument(value: string) {
    return windows && !windowsEnvValue(this.env, "MSYSTEM") ? powershellWord(value) : shellWord(value);
  }

  private undo(value: Record<string, unknown>, command: string | null) {
    return JSON.stringify(value.result === "changed" && command ? { ...value, undo: `${commandName(this.env)} ${command}` } : value);
  }

  async run(name: string, args: string[]): Promise<string | { output: string; failed: boolean }> {
    switch (name) {
      case "project": {
        const { values, positionals } = parse(args, { cwd: text });
        words(positionals, 0, 0, "project [--cwd DIR]. To rename a project, use tacit rename");
        return this.lookup("project", { cwd: resolve(this.cwd, values.cwd ?? ".") });
      }
      case "tasks": {
        const { values, positionals } = parse(args, { limit: text, cursor: text, cwd: text, all: flag });
        words(positionals, 0, 0, "tasks [--all] [--cwd DIR]");
        const { limit, cursor, cwd } = this.filters(values);
        await this.allowed();
        const remote = cwd && await gitOrigin(cwd, AbortSignal.timeout(800));
        return JSON.stringify(await this.hub("tasks", { ...(limit && { limit: String(limit) }), ...(cursor && { cursor }),
          ...(cwd && { cwd, scope: "project" }), ...(remote && { remote }) }));
      }
      case "search": {
        const { values, positionals } = parse(args, { ...filters, media: text });
        return this.lookup("search", { query: positionals.join(" ") || undefined, ...this.filters(values) });
      }
      case "timeline": {
        const { values, positionals } = parse(args, filters);
        const [date] = words(positionals, 0, 1, "timeline [YYYY-MM-DD]");
        if (date && (values.from || values.to)) throw new UsageError("Give either one date or --from and --to");
        return this.lookup("timeline", { ...this.filters(values), ...(date ? { from: day(date), to: date } : {}) });
      }
      case "get": {
        const { values, positionals } = parse(args, { level: text, version: text, cursor: text });
        const [id] = words(positionals, 1, 1, "get <id> [--level brief|detail|evidence]");
        return this.lookup("get", { id, level: values.level, version_id: values.version, cursor: values.cursor });
      }
      case "status": {
        words(parse(args, {}).positionals, 0, 0, "status");
        await this.allowed();
        return JSON.stringify({ recording: await this.recording(), background_service: await this.service() });
      }
      case "task": {
        const usage = "task done|reopen|abandon <task-id>";
        const [verb, id] = words(parse(args, {}).positionals, 2, 2, usage);
        const status = { done: "done", reopen: "active", abandon: "abandoned" }[verb!];
        if (!status) throw new UsageError(`Usage: tacit ${usage}`);
        const value = await this.change("task_status", { id: changeable(id!, "task"), status });
        const back = verbs[value.before];
        return this.undo(value, back && back !== verb ? `task ${back} ${value.task.id}` : null);
      }
      case "rename": {
        const [id, ...rest] = words(parse(args, {}).positionals, 2, Infinity, "rename <project-id> <new name>");
        const title = rest.join(" ").trim();
        if (!title || Array.from(title).length > 60 || /\p{Cc}/u.test(title)) throw new UsageError("A project name is 1 to 60 characters on one line");
        const value = await this.change("project_rename", { id: changeable(id!, "project"), name: title });
        return this.undo(value, `rename ${value.project.id} -- ${this.shellArgument(value.before)}`); // The old name may start with a dash.
      }
      case "summarize": {
        words(parse(args, {}).positionals, 0, 0, "summarize");
        return JSON.stringify(await this.change("summarize", {}));
      }
      case "add": {
        const { values, positionals } = parse(args, { ...recordOptions, url: text });
        words(positionals, 0, 0, "add --title TEXT [--body TEXT]");
        if (!values.title) throw new UsageError("Usage: tacit add --title TEXT [--body TEXT]");
        if (values.body === undefined && process.stdin.isTTY) throw new UsageError("Pass the text with --body or on standard input");
        const body = values.body ?? await new Response(Bun.stdin.stream()).text();
        if (!body.trim()) throw new UsageError("The body is empty. Pass the text with --body or on standard input");
        return this.lookup("history_append", { title: values.title, body, source_ref: values.ref, occurred_at: values.at, url: values.url,
          project: values.project, tags: values.tag, sensitivity: values.private ? "private" : undefined });
      }
      case "import": {
        const { values, positionals } = parse(args, { ...recordOptions, to: text });
        const files = words(positionals, 1, Infinity, "import FILE...");
        const result = await this.toolCall("history_import", { files, title: values.title, body: values.body,
          occurred_at: values.at, project: values.project, tags: values.tag, attach_to: values.to,
          sensitivity: values.private ? "private" : undefined, source_ref: values.ref });
        return { output: result.content[0]!.text, failed: !!result.isError };
      }
      case "pause": {
        const { values, positionals } = parse(args, { "until-tomorrow": flag });
        words(positionals, 0, 0, "pause [--until-tomorrow]");
        const until = values["until-tomorrow"] ? "tomorrow" : "hour";
        const before = await this.running(""); // Opening the app would start the recording the user wants stopped.
        await this.change("pause", { until });
        const status = await this.ask(until), mine = status.pausedByCommand === true;
        if (before.state === "recording" && mine) return JSON.stringify({ result: "paused", until: status.pausedUntil, undo: `${commandName(this.env)} resume` });
        // It was already paused. Ending that pause would start recording at once, which is not how things were, so there
        // is no undo. A pause the user made stays theirs to end, even when this one made it longer.
        const extended = before.paused_until !== status.pausedUntil;
        return JSON.stringify({ result: extended ? "extended" : "unchanged", ...(extended && { was_paused_until: before.paused_until }),
          until: status.pausedUntil, paused_by: mine ? "command" : "user" });
      }
      case "resume": {
        words(parse(args, {}).positionals, 0, 0, "resume");
        const { state, paused_by } = await this.running();
        if (state === "recording" && !windows) return JSON.stringify({ result: "unchanged", recording: state });
        if (paused_by === "user") throw new AgentError(appRefusals.refused!);
        // On Windows a previous resume may have started recording before saving failed.
        await this.change("resume", {});
        await this.ask("resume");
        return JSON.stringify(state === "recording" ? { result: "unchanged", recording: state } : { result: "resumed" });
      }
      case "open": {
        const [target] = words(parse(args, {}).positionals, 0, 1, "open [YYYY-MM-DD | <id> | forget]");
        if (target === "forget") {
          await this.running();
          const { lastCommand } = await this.ask("forget");
          if (!windows) await open(null); // A macOS notification cannot bring the app forward on its own.
          return JSON.stringify({ result: "opened", waiting_for: deletionSteps(lastCommand.minutes) });
        }
        if (!target || /^\d{4}-\d{2}-\d{2}$/.test(target)) {
          const date = day(target ?? localDateString(Date.now()));
          await this.show(`tacit://timeline?date=${date}`);
          return JSON.stringify({ result: "opened", date });
        }
        const { kind, item } = JSON.parse(await this.lookup("get", { id: target }));
        const link = itemLink(kind, item);
        if (!link) throw new AgentError("Tacit cannot show this item in its window.");
        await this.show(link);
        return JSON.stringify({ result: "opened", kind, id: item.id });
      }
      default: throw new UsageError(`Unknown command ${name}`);
    }
  }

  /** The user may have paused a second ago, and the app writes its status every 30, so it is asked for a new one. */
  private async recording(): Promise<Recording> {
    const last = appStatus(this.env);
    if (windows) {
      try { return recordingState(await askApp("report", this.env, 3_000), last, false); }
      catch (error) {
        if (error instanceof WindowsAppNotRunning) {
          return { state: "not_running", ...(last?.time && { last_seen_at: last.time }) };
        }
        const seen = recordingState(null, last, false);
        return error instanceof AppUnreachable ? { ...seen, reason: blocked } : seen;
      }
    }
    try { return recordingState(await askApp("report", this.env, hasQuit(last?.pid) ? 1_000 : 3_000), last); }
    catch {
      const seen = recordingState(null, last);
      return seen.state === "unknown" ? { ...seen, reason: blocked } : seen;
    }
  }

  /** Only an app that answers can be asked for something, and only its answer says whether it is recording. */
  private async running(hint = " Open it with tacit open, then retry.") {
    await this.allowed();
    const recording = await this.recording();
    if (recording.state === "unknown") throw new AgentError(recording.reason ?? unanswered);
    if (recording.state === "not_running") throw new AgentError(`Tacit is not open on this ${computer}, so it is not recording. Nothing was changed.` + hint);
    return recording;
  }

  private async ask(action: AppAction) {
    let status;
    try { status = await askApp(action, this.env, 10_000); }
    catch (error) {
      if (error instanceof WindowsAppNotRunning) throw new AgentError("Tacit is not open on this computer. Nothing was changed.");
      throw error;
    }
    if (!status) throw new AgentError("Tacit did not answer in time. Run tacit status to see whether it is recording.");
    if (windows && status.lastCommand.result === "unavailable" && (action === "hour" || action === "tomorrow" || action === "resume")) {
      throw new AgentError(action === "resume"
        ? "Recording resumed, but Tacit could not save that change. After restart, it may pause again or import activity from the pause. Retry the same command."
        : "Recording is paused, but Tacit could not save the pause. After restart, it may resume early or import activity from the pause. Retry the same command.");
    }
    const refusal = appRefusals[status.lastCommand.result];
    if (refusal) throw new AgentError(refusal);
    return status;
  }

  private async service() {
    try { return { state: "running", ...await this.hub("status") }; }
    catch (error) { return { state: "unavailable", reason: await this.explain(error) }; }
  }

  private async show(link: string) {
    await this.allowed();
    if (windows) {
      try { if (await startWindowsApp(`--agent-open=${link}`, this.env) === 0) return; }
      catch { /* Report startup failures the same way as a missing installation. */ }
      throw new AgentError("Could not open the Tacit window. Ask the user to open Tacit.");
    }
    const running = await askApp("report", this.env, 1_000);
    await open(link);
    if (running) return;
    // Nor may one that has just started. It answers once its window is up, and misses what was asked before that.
    for (let tries = 0; tries < 8; tries++) if (await askApp("report", this.env, 1_000)) return open(null);
  }

  async explain(error: unknown) {
    if (error instanceof AppUnreachable || await sandboxed(this.env)) return blocked;
    return error instanceof AgentError ? error.message : "The Tacit request failed.";
  }
}

/** Runs one tacit command and returns its exit code. Nothing but the result reaches standard output. */
export async function runCommand(argv: string[], options: AgentClientOptions = {}): Promise<number> {
  const [name, ...args] = argv;
  const printed = (output: string) => { process.stdout.write(output); return 0; };
  if (!name || name === "help" || name === "--help" || name === "-h") return printed(help);
  if (name === "--version") return printed(version + "\n");
  const commands = new Commands(options);
  try {
    const output = await commands.run(name, args);
    if (typeof output === "string") return printed(output + "\n");
    printed(output.output + "\n");
    return output.failed ? 1 : 0;
  } catch (error) {
    if (error instanceof HelpRequest) return printed(help);
    if (error instanceof UsageError) {
      const message = name === "import" ? "Usage: tacit import FILE... [options]" : error.message;
      process.stderr.write(`${message.replace(/[.\s]*$/, "")}. Run tacit --help for the full list.\n`);
      return 2;
    }
    process.stderr.write((name === "import" ? reason(error) : await commands.explain(error)) + "\n");
    return 1;
  }
}
