import { toLocalIso } from "../../packages/record/identity.ts";

const pad = (n: number) => String(n).padStart(2, "0");

/** 本地日期 YYYY-MM-DD 的起点（毫秒）；格式或日期不合法返回 null。 */
export function localDayStart(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d.getTime() : null;
}

/** 本地自然月 YYYY-MM 的起止边界：[start, end) 毫秒及首尾日期 YYYY-MM-DD；格式或月份不合法返回 null。 */
export function localMonthBounds(month: string): {
  start: number; end: number; firstDate: string; lastDate: string;
} | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const year = Number(m[1]), monthNum = Number(m[2]);
  const firstDate = `${month}-01`;
  const start = localDayStart(firstDate);
  if (start === null) return null;
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return {
    start,
    end: new Date(year, monthNum, 1).getTime(),
    firstDate,
    lastDate: `${month}-${pad(daysInMonth)}`,
  };
}

export function localDateString(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getFullYear()).padStart(4, "0")}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 按实际存在的本地日移动。整日跳过时，直接减一天会被时区规则拨回原日。 */
export function localDayStartAt(ms: number, offset = 0): number {
  const date = new Date(ms);
  if (offset === 0 || offset === 1) return date.setHours(offset * 24, 0, 0, 0);
  if (!Number.isSafeInteger(offset)) return NaN;
  let start = date.setHours(0, 0, 0, 0);
  for (let i = 0; i < Math.abs(offset) && Number.isFinite(start); i++) {
    // 本日开始前一毫秒一定在上一天。零点跳时和夏令时都不能依赖固定的 24 小时长度。
    if (offset < 0) date.setTime(start - 1);
    start = date.setHours(offset < 0 ? 0 : 24, 0, 0, 0);
  }
  return start;
}

export interface DayBounds { day_start: string; day_end: string }

export function localDayBounds(start: number): DayBounds {
  return { day_start: toLocalIso(start), day_end: toLocalIso(localDayStartAt(start, 1)) };
}
