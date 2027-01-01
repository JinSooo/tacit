import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { object } from "../devices/envelope.ts";
import type { FileSelection } from "./media-file.ts";

/** A model-supplied search cwd can narrow a query, but cannot grant access to files. */
export function startupFiles(cwd: string): FileSelection {
  const project = isAbsolute(cwd) && resolve(cwd) !== parse(cwd).root && resolve(cwd) !== homedir();
  return { channel: "mcp", roots: project ? [cwd] : [] };
}

function localRoots(result: unknown): string[] {
  const entries = object(result)?.roots;
  if (!Array.isArray(entries)) return [];
  const paths: string[] = [];
  for (const entry of entries) {
    const uri = object(entry)?.uri;
    if (typeof uri !== "string" || !/^file:\/\/\//i.test(uri)) continue;
    try {
      const url = new URL(uri);
      if (url.hostname || url.search || url.hash) continue;
      const path = fileURLToPath(url);
      if (isAbsolute(path) && !/^[\\/]{2}/.test(path)) paths.push(path);
    } catch { /* An invalid URI grants nothing. */ }
  }
  return paths;
}

/** Ask the client anew on each import. Failure, timeout or revocation never restores cwd access. */
export class MediaRoots {
  private active = new AbortController();
  private pending?: { id: string; done: (roots: string[]) => void };
  private closed = false;

  constructor(private readonly send: (request: unknown) => void) {}

  async select(): Promise<FileSelection> {
    if (this.closed) return { channel: "mcp", roots: [] };
    const { signal } = this.active;
    const roots = await new Promise<string[]>(resolve => {
      const id = randomUUID();
      const timer = setTimeout(() => done([]), 5_000);
      const done = (roots: string[]) => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(roots);
      };
      this.pending = { id, done };
      this.send({ jsonrpc: "2.0", id, method: "roots/list" });
    });
    return { channel: "mcp", roots, signal };
  }

  receive(message: Record<string, unknown>): boolean {
    if (message.method === "notifications/roots/list_changed") {
      this.active.abort();
      this.active = new AbortController();
      this.pending?.done([]);
      return true;
    }
    if ("method" in message || !("result" in message || "error" in message)) return false;
    if (this.pending && this.pending.id === message.id) this.pending.done("error" in message ? [] : localRoots(message.result));
    return true;
  }

  close() {
    this.closed = true;
    this.pending?.done([]);
  }
}
