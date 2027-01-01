import type { DistillRequest } from "../backendTypes";
const isRunning = (request?: DistillRequest | null) => request?.status === "queued" || request?.status === "running";

export function isOrganizingNow(request?: DistillRequest | null) {
  return request?.kind === "organize_now" && isRunning(request);
}

export function coversDraft(request: DistillRequest | undefined, start: string, newest: boolean) {
  if (!request || !isRunning(request)) return false;
  if (request.kind !== "organize_now") return newest;
  const asked = Date.parse(request.created_at ?? ""),
    began = Date.parse(start);
  return Number.isFinite(asked) && Number.isFinite(began) ? began <= asked : newest;
}

export function coveringRequest(rows: DistillRequest[], days: string[], kind: "regen_days" | "organize_now") {
  return rows.find(
    (row) =>
      row.kind === kind && isRunning(row) && days.some((day) => row.from && row.from <= day && row.to && row.to >= day),
  );
}
