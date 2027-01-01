import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../devices/envelope.ts";
import { AgentError, localImportTarget, readHub } from "./client.ts";
import type { AgentClientOptions } from "./identity.ts";
import { grantHint, openMediaFile, type FileSelection } from "./media-file.ts";

export type MediaInput = {
  files: string[];
  title?: string;
  body?: string;
  occurred_at?: string;
  project?: string;
  tags?: string[];
  attach_to?: string;
  sensitivity?: "normal" | "private";
  source_ref?: string;
};
type Receipt = {
  id: string;
  kind: "image" | "audio" | "video";
  state: "processing" | "ready" | "failed";
  duplicate?: boolean;
};
type Pending = {id:string;kind:Receipt["kind"];state:"saving";reason?:"rate_limited"|"import_busy";retry_after_s?:number};
type ImportItem = Receipt | Pending | { state: "rejected"; error: string };
type Target = ReturnType<typeof localImportTarget>;
type Job = Pick<Pending,"id"|"kind"|"state"> & { path:string; fingerprint:string; upload:string; retryAt:number };

const chunkSize = 1_048_576;
const backgroundSize = 16 * chunkSize;
const invalid = "Tacit returned an invalid upload receipt. Check the library before retrying.";
const inaccessible = "Cannot open this local file. Check its location and read permission.";
const interrupted = "Media transfer was interrupted. Check the library before retrying.";

function pending(ticket:unknown):Pending {
  const {id,kind,state,upload,chunk_size} = object(ticket) ?? {};
  if (typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) || state !== "saving" ||
      typeof upload !== "string" || !/^[a-f0-9]{64}$/.test(upload) || chunk_size !== chunkSize ||
      kind !== "image" && kind !== "audio" && kind !== "video") throw new AgentError(invalid);
  return {id,kind,state};
}

function waiting(ticket:unknown, value:Record<string,unknown>|null, reason:"import_busy"|"rate_limited"):Pending {
  const item = pending(ticket);
  const seconds = value?.retry_after_s;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 600 ||
      (reason === "import_busy" ? value?.error !== reason :
        value?.reason !== reason || value.id !== item.id || value.kind !== item.kind || value.state !== item.state))
    throw new AgentError(invalid);
  return {...item,reason,retry_after_s:seconds};
}

function receipt(value: Record<string, unknown> | null, upload: string): Receipt {
  const { id, kind, state, duplicate } = value ?? {};
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || id.includes(upload) ||
      kind !== "image" && kind !== "audio" && kind !== "video" ||
      state !== "processing" && state !== "ready" && state !== "failed" ||
      typeof duplicate !== "boolean" && value?.delivered !== true) {
    throw new AgentError(invalid);
  }
  return { id, kind, state, ...(typeof duplicate === "boolean" && value?.delivered !== true ? {duplicate} : {}) };
}

async function transfer(source: Awaited<ReturnType<typeof openMediaFile>>, target: ReturnType<typeof localImportTarget>,
                        ticket: unknown, signal?: AbortSignal): Promise<Receipt | Pending> {
  const { upload, chunk_size } = object(ticket) ?? {};
  if (typeof upload !== "string" || !/^[a-f0-9]{64}$/.test(upload) || chunk_size !== chunkSize) throw new AgentError(invalid);
  const buffer = Buffer.allocUnsafe(Math.min(source.size, chunkSize));
  let offset = 0;
  while (offset < source.size) {
    signal?.throwIfAborted();
    target.check();
    source.checkPath();
    const size = Math.min(source.size - offset, chunkSize);
    for (let n = 0; n < size;) {
      const { bytesRead } = await source.file.read(buffer, n, size - n, offset + n);
      if (!bytesRead) throw new AgentError(interrupted);
      n += bytesRead;
    }
    source.check();
    target.check();
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(`${target.origin}/v1/media/upload/${upload}?offset=${offset}`, {
      method: "PUT", body: buffer.subarray(0, size), headers: { "Content-Type": "application/octet-stream" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, proxy: false, redirect: "error",
    });
    if (response.status === 429 && offset === 0) {
      return waiting(ticket,object(await response.json()),"import_busy");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new AgentError(`Tacit refused the media upload (HTTP ${response.status}).`);
    }
    const value = object(await response.json());
    offset += size;
    if (offset === source.size && response.status === 200) return receipt(value, upload);
    if (offset === source.size && response.status === 202) return waiting(ticket,value,"rate_limited");
    if (value?.offset !== offset) throw new AgentError(invalid);
  }
  throw new AgentError(invalid);
}

async function cancel(target:Target, upload:string) {
  try {
    target.check();
    const r = await fetch(`${target.origin}/v1/media/upload/${upload}`,{
      method:"DELETE",signal:AbortSignal.timeout(3000),proxy:false,redirect:"error",
    });
    await r.body?.cancel();
  } catch { /* The hub also expires abandoned tickets. */ }
}

// Paths, file identity and the single-use upload grants travel only over a private
// pipe. Reopen the selection with the same checks, never a replacement at its path.
async function resume(job:Job,target:Target,selection:FileSelection,env:NodeJS.ProcessEnv) {
  const signal = selection.channel === "mcp" ? selection.signal : undefined;
  try {
    // The retry window starts when the hub replies. Time already spent behind
    // another file in the serial queue counts towards the same wait.
    let retryAt = job.retryAt;
    for (;;) {
      const wait = retryAt - Date.now();
      if (wait > 0) await delay(wait,undefined,{signal});
      signal?.throwIfAborted();
      target.check();
      const source = await openMediaFile(job.path,selection,env);
      try {
        if (source.fingerprint !== job.fingerprint) throw new AgentError(interrupted);
        const result = await transfer(source,target,{...job,chunk_size:chunkSize},signal);
        if (result.state !== "saving" || result.reason !== "import_busy") return;
        retryAt = Date.now() + result.retry_after_s! * 1000;
      } finally { await source.file.close().catch(() => {}); }
    }
  } catch { await cancel(target,job.upload); }
}

let queue = Promise.resolve();
function handOff(jobs:Job[], target:Target, env:NodeJS.ProcessEnv) {
  const runtime = {...env};
  delete runtime.BUN_OPTIONS;
  delete runtime.NODE_OPTIONS;
  return new Promise<void>((resolve,reject) => {
    const child = spawn(process.execPath,[process.platform === "win32" ? "--config=NUL" : "--config=/dev/null",
      "--no-env-file",import.meta.path],{
      cwd:import.meta.dir,env:runtime,detached:true,windowsHide:true,stdio:["pipe","ignore","ignore"],
    });
    child.once("error",reject);
    child.stdin.once("error",reject);
    child.stdin.end(JSON.stringify({jobs,origin:target.origin,generation:target.generation}),() => {
      child.unref();
      resolve();
    });
  });
}

if (import.meta.main) {
  try {
    const {jobs,origin,generation} = JSON.parse(await Bun.stdin.text());
    const target = localImportTarget();
    if (origin !== target.origin || generation !== target.generation || !Array.isArray(jobs)) throw new AgentError(interrupted);
    for (const job of jobs) {
      if (!/^[a-f0-9]{64}$/.test(job.upload)) continue;
      await resume(job,target,{channel:"cli",cwd:import.meta.dir},process.env);
    }
  } catch { process.exitCode = 1; }
}

/** Keep a single file in flight. Only the basename goes to the Hub, only a receipt comes back. */
export async function importMedia({ files, ...fields }: MediaInput, selection: FileSelection, tool: string,
                                  options: AgentClientOptions & { launchedTool: string }): Promise<ImportItem[]> {
  const items: ImportItem[] = [], group_id = randomUUID();
  // A transfer can finish after midnight. Date the whole selection when the user submits it.
  if (fields.occurred_at === undefined) fields.occurred_at = new Date().toISOString();
  const deferred:Job[] = [];
  const env = options.env ?? process.env;
  const signal = selection.channel === "mcp" ? selection.signal : undefined;
  let target;
  try { target = localImportTarget(env); }
  catch (error) {
    const message = error instanceof AgentError ? error.message : "Media import requires a local Tacit library.";
    return files.map(() => ({ state: "rejected", error: message }));
  }
  for (const input of files) {
    let source;
    let grant:string|undefined;
    try {
      target.check();
      signal?.throwIfAborted();
      source = await openMediaFile(input, selection, env);
      const timeout = AbortSignal.timeout(10_000);
      const ticket = await readHub("import", new URLSearchParams({ tool }), signal ? AbortSignal.any([signal, timeout]) : timeout, {
        ...fields, file_name: source.file_name, size: source.size, group_id, channel: selection.channel,
      }, { ...options, localImport: target });
      const upload = object(ticket)?.upload;
      if (typeof upload !== "string" || !/^[a-f0-9]{64}$/.test(upload)) throw new AgentError(invalid);
      grant = upload;
      const item = source.size >= backgroundSize ? pending(ticket) : await transfer(source,target,ticket,signal);
      if (item.state === "saving" && item.reason !== "rate_limited") {
        const job = {id:item.id,kind:item.kind,state:item.state,path:source.path,
          fingerprint:source.fingerprint,upload,retryAt:Date.now() + (item.retry_after_s ?? 0) * 1000};
        if (selection.channel === "cli") deferred.push(job);
        else {
          const destination = target;
          queue = queue.then(() => resume(job,destination,selection,env));
        }
      }
      items.push(item);
    } catch (error) {
      if (grant) await cancel(target,grant);
      items.push({ state: "rejected", error: signal?.aborted ? grantHint :
        error instanceof AgentError ? error.message : source ? interrupted : inaccessible });
    } finally {
      await source?.file.close().catch(() => {});
    }
  }
  if (deferred.length) {
    try { await handOff(deferred,target,env); }
    catch {
      for (const job of deferred) await cancel(target,job.upload);
      return items.map(item => item.state === "saving" && item.reason !== "rate_limited"
        ? {state:"rejected" as const,error:interrupted} : item);
    }
  }
  return items;
}
