export function normalizeProjectName(value: unknown): string | undefined {
  const name = typeof value === "string" ? value.trim() : "";
  return name && Array.from(name).length <= 60 && !/\p{Cc}/u.test(name) ? name : undefined;
}
