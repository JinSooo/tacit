import { expect, test } from "bun:test";
import progress from "../../../schema/fixtures/timeline-organize-now.json";
import type { DistillRequest } from "../backendTypes";
import { coversDraft, coveringRequest, isOrganizingNow } from "./organizeProgress";

test("only manual organization blocks a click and covers every draft begun by the click", () => {
  for (const sample of progress.cases) {
    const request = {
      id: "fixture",
      kind: sample.kind,
      status: sample.status,
      created_at: progress.createdAt,
    } as DistillRequest;
    expect(isOrganizingNow(request)).toBe(sample.busy);
    expect(
      progress.starts.map((start, index) => coversDraft(request, start, index === progress.starts.length - 1)),
    ).toEqual(sample.drafts);
  }
});
test("a different day's request stays out of view unless the local day spans that hub date", () => {
  const active: DistillRequest = {
    id: "run",
    kind: "organize_now",
    from: "2026-02-07",
    to: "2026-02-07",
    status: "running",
  };
  const requests: DistillRequest[] = [{ ...active, status: "done" }, active];
  expect(coveringRequest(requests, ["2026-02-08"], "organize_now")).toBeUndefined();
  expect(coveringRequest(requests, ["2026-02-07", "2026-02-08"], "organize_now")).toEqual(active);
});
