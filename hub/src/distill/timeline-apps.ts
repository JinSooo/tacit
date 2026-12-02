export interface TimelineApp { source: string; app: string | null; name?: string }

export function timelineApps(apps: TimelineApp[]) {
  const byIdentity = new Map<string, TimelineApp>();
  for (const { source, app, name } of apps) {
    const identifier = app && !/^unknown$/i.test(app) ? app.toLowerCase() : null;
    const identity = JSON.stringify([source, identifier, identifier ? null : name?.toLowerCase() ?? null]);
    if (name || !byIdentity.has(identity)) byIdentity.set(identity, { source, app, ...(name ? { name } : {}) });
  }
  return [...byIdentity.values()];
}
