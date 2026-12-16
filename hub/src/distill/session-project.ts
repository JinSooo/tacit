import { isAbsolute } from "node:path";
import type { HubDB } from "../db.ts";
import { projectForPath } from "../repo-identity.ts";
import { requestOnly } from "./session-purpose.ts";
import type { ProjectKeys } from "./store.ts";

/** A directory can corroborate a reply or rule out a weak automatic match.
 * Read only registered aliases: looking at the timeline must not run Git,
 * register a repository or cross a user rejection. Cache for one pass only. */
export function sessionProjectCheck(hub: HubDB) {
  type Row = { id: string; name: string; keys: string };
  const read = () => hub.db.prepare<[], Row>("SELECT id,name,keys FROM projects ORDER BY last_ms DESC,id DESC").all()
    .map(p => ({ ...p, keys: JSON.parse(p.keys) as ProjectKeys }));
  let projects: ReturnType<typeof read> | undefined;
  const owners = new Map<string, string | null>();
  const owner = (path?: string | null) => {
    if (!path || !isAbsolute(path)) return null;
    if (!owners.has(path)) owners.set(path, projectForPath(path, projects ??= read())?.id ?? null);
    return owners.get(path) ?? null;
  };
  const conflicts = (projectId: string | null | undefined, path: string | null | undefined, text: string, requestAlone: boolean) => {
    if (!projectId || !path || !isAbsolute(path)) return false;
    const actual = owner(path);
    if (actual === projectId) return false;
    const project = projects?.find(p => p.id === projectId);
    if (!project?.keys.repos.length || (project.name.length >= 2 && text.toLowerCase().includes(project.name.toLowerCase()))) return false;
    if (actual) return true;
    // An unregistered directory alone says nothing about a concrete task.
    // With only a back-reference, retain the session but don't guess its project.
    const request = text.replace(/^\[我\] /u, "").trim();
    return requestAlone && request.length <= 60 && (requestOnly(request) ||
      /其[他它]|剩下的|刚才|上面|之前的|前面的|照旧|按(?:你|原|刚|前)|\b(?:as before|the rest|your suggestion|previous plan)\b/iu.test(request));
  };
  return { conflicts, owner };
}
