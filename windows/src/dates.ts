const pad = (value: number) => String(value).padStart(2, "0");

export function toDayKey(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localDay(key: string): Date {
  return new Date(`${key}T00:00:00`);
}

export function shiftDay(key: string, delta: number): string {
  const date = localDay(key);
  date.setDate(date.getDate() + delta);
  return toDayKey(date);
}

export function shiftMonth(key: string, delta: number): string {
  const date = localDay(`${key.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + delta);
  return toDayKey(date).slice(0, 7);
}
