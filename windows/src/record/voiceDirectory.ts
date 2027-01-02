export const voiceSearchStartsAt = 7;

/** Source dates are already descending. Map keeps the first occurrence in
 * that order, and only the filter disregards case. Each id remains editable. */
export function voiceDirectory<T extends { name: string }>(rows: readonly T[], query: string) {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, T[]>();
  for (const item of rows) {
    if (needle && !item.name.toLowerCase().includes(needle)) continue;
    const previous = groups.get(item.name);
    if (previous) previous.push(item);
    else groups.set(item.name, [item]);
  }
  return Array.from(groups, ([name, samples]) => ({ name, samples }));
}
